// Runs the browser tools against real Electron pages: `bun apps/desktop/test/browser-live.ts`.
// No window is shown; it uses a temporary profile and only opens a local test page.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");

if (!process.versions.electron) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "qone-browser-live-"));
  // Minified like the release build: code sent to pages must survive it.
  const built = await Bun.build({ entrypoints: [import.meta.path], outdir: directory, target: "node", format: "esm", minify: true, external: ["electron"], naming: "main.mjs", define: { "import.meta.dirname": JSON.stringify(import.meta.dirname) } });
  if (!built.success) throw new AggregateError(built.logs);
  const electron = path.join(root, "apps/desktop/node_modules/electron/dist", process.platform === "win32" ? "electron.exe" : "electron");
  let code = 0;
  for (const mode of (process.env.QONE_LIVE_MODES ?? "port,dock").split(",")) {
    const env: Record<string, string | undefined> = { ...process.env, QONE_LIVE_DIR: path.join(directory, mode), QONE_LIVE_MODE: mode };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = Bun.spawn([electron, path.join(directory, "main.mjs")], { cwd: root, env, stdout: "inherit", stderr: "inherit" });
    const timer = setTimeout(() => child.kill(), 150_000);
    code ||= await child.exited;
    clearTimeout(timer);
  }
  // Chromium may hold its cache for a moment.
  try { rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* ignore */ }
  process.exit(code);
}

const PAGE = `<!doctype html><title>Live page</title><style>html,body{margin:0;height:100%;overflow:hidden}#chat{height:300px;overflow-y:auto}#chat p{height:40px;margin:0}</style>
<form onsubmit="event.preventDefault();document.title='submitted:'+q.value"><input id="q"><button>Go</button></form>
<div id="chat" tabindex="0" aria-label="history"></div>
<button onclick="this.textContent=confirm('Delete it?')?'deleted':'kept'">Remove</button>
<select id="s"><option>one</option><option>two</option></select>
<a href="/file" id="dl">Download</a> <a href="/second" target="_blank">Second</a>
<div style="position:relative"><img id="pic" width="40" height="30" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='30'%3E%3Crect width='40' height='30' fill='red'/%3E%3C/svg%3E"></div>
<script>const chat=document.getElementById('chat');let n=0;const add=(k)=>{for(let i=0;i<k;i++){const p=document.createElement('p');p.textContent='message '+(++n);chat.append(p)}};add(30);
chat.addEventListener('scroll',()=>{if(n<60&&chat.scrollTop+chat.clientHeight>chat.scrollHeight-5)setTimeout(()=>add(30),100)});</script>`;

// Every row has its own colour, so a row lost, repeated or shifted at a seam shows up in the joined picture.
const ROWS = `<script>const row=(n)=>{const p=document.createElement('p');p.style.cssText='margin:0;height:40px;background:rgb('+n+','+(255-n)+',100)';return p}</script>`;
const CHAT = `<!doctype html><title>Chat</title><style>html,body{margin:0;height:100%;overflow:hidden}#list{position:absolute;inset:0;overflow-y:auto}header,footer{position:absolute;z-index:1;left:0;right:0;height:42px;background:#000}header{top:8px}footer{bottom:8px}.day{position:sticky;top:60px;height:0}.day b{display:block;margin-left:100px;width:100px;height:30px;background:#00f}</style><header></header><footer></footer><button style="position:absolute;z-index:1;left:45px;bottom:150px;width:30px;height:50px;border:0;background:#000"></button><div id="list"></div>${ROWS}
<script>const list=document.getElementById('list');for(let n=100;n<200;n++){if(n%25==0){const d=document.createElement('div');d.className='day';d.innerHTML='<b></b>';list.append(d)}list.append(row(n))}list.scrollTop=1e6;let loaded=false;
list.addEventListener('scroll',()=>{if(!loaded&&list.scrollTop<5){loaded=true;setTimeout(()=>{const h=list.scrollHeight;for(let n=99;n>=50;n--)list.prepend(row(n));list.scrollTop+=list.scrollHeight-h},100)}})</script>`;
const TALL = `<!doctype html><title>Tall</title><style>body{margin:0}.bar{position:fixed;background:#000}</style><div class="bar" style="top:0;left:0;right:0;height:40px"></div><div class="bar" style="bottom:20px;left:0;width:200px;height:40px"></div>${ROWS}<script>for(let n=0;n<250;n++)document.body.append(row(n))</script><img id="lazy" loading="lazy" src="/lazy.svg" width="40" height="40" style="display:block">`;

async function main() {
  const { app, dialog } = await import("electron");
  // Never put a message box on the desktop of whoever runs this; the checks below expect none.
  let messageBoxes = 0;
  dialog.showMessageBox = (async () => { messageBoxes++; return { response: 1, checkboxChecked: false }; }) as never;
  const dock = process.env.QONE_LIVE_MODE === "dock";
  app.setPath("userData", process.env.QONE_LIVE_DIR!);
  app.setPath("downloads", path.join(process.env.QONE_LIVE_DIR!, "downloads"));
  process.env.QONE_NODE_EXECUTABLE = process.execPath;
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  if (!dock) app.commandLine.appendSwitch("remote-debugging-port", String(port));
  app.on("window-all-closed", () => {});
  await app.whenReady();

  const { AppWindow } = await import("../electron/app-window");
  const { BrowserDockManager } = await import("../electron/browser-dock-manager");
  const { DockCdp } = await import("../electron/dock-cdp");
  const { BrowserSyncService } = await import("../../agent-runtime/src/browser-sync");
  const { AppOpenCliBridge, withBrowserSessionId } = await import("../../agent-runtime/src/app-opencli-bridge");
  const { decodePng } = await import("../../agent-runtime/src/png-strips");

  const server = http.createServer((request, response) => {
    if (request.url === "/file") return void response.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="report.csv"' }).end("a,b\n1,2\n");
    if (request.url === "/lazy.svg") return void response.writeHead(200, { "content-type": "image/svg+xml" }).end("<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='red'/></svg>");
    // Its load event never fires in time: one image hangs.
    if (request.url === "/slow.png") return;
    if (request.url === "/slow") return void response.writeHead(200, { "content-type": "text/html" }).end("<title>Slow</title><img src='/slow.png'>");
    response.writeHead(200, { "content-type": "text/html" }).end(request.url === "/chat" ? CHAT : request.url === "/tall" ? TALL : PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

  const window = new AppWindow({ show: false, width: 1280, height: 800 }, {});
  const manager = new BrowserDockManager(() => window, dock ? null : async () => port, dock ? new DockCdp() : undefined);
  const pages = new Map<string, string>();
  let repaints = 0;
  const bridge: InstanceType<typeof AppOpenCliBridge> = new AppOpenCliBridge((event) => {
    if (event.type !== "apps.opencli.request") return;
    void (async () => {
      const id = `page-${event.sessionId}`;
      if (!pages.has(id)) {
        pages.set(id, event.url!);
        void manager.open(id, "about:blank", -32000, -32000, 1280, 720);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (event.repaint) { repaints++; await manager.repaint(id); }
      bridge.handleResponse({ type: "apps.opencli.response", requestId: event.requestId, ok: true, endpoint: await manager.getCdpEndpoint(id), url: pages.get(id), downloads: manager.listDownloads(id) });
    })().catch((error) => bridge.handleResponse({ type: "apps.opencli.response", requestId: event.requestId, ok: false, message: String(error) }));
  });
  const service = new BrowserSyncService(() => {}, async () => {}, bridge);
  const run = (session: string, name: string, args: object = {}) => withBrowserSessionId(session, async () => {
    const output = await service.tools().find((tool) => tool.name === `qone_browser_${name}`)!.execute("live", args as never, undefined, undefined, {} as never) as { content: { text?: string }[]; structuredContent?: { data?: string } };
    return { text: output.content.map((part) => part.text ?? "").join("\n"), image: output.structuredContent?.data };
  });

  let failures = 0;
  // QONE_LIVE_ONLY runs only the checks whose name matches.
  const only = new RegExp(process.env.QONE_LIVE_ONLY ?? "");
  const check = async (name: string, work: () => Promise<unknown>) => {
    if (!only.test(name)) return;
    const started = Date.now();
    try {
      const outcome = await work();
      if (outcome !== true) { failures++; console.log(`FAIL [${process.env.QONE_LIVE_MODE}] ${name}: ${JSON.stringify(outcome)?.slice(0, 600)}`); }
      else console.log(`ok   [${process.env.QONE_LIVE_MODE}] ${name} (${Date.now() - started} ms)`);
    } catch (error) { failures++; console.log(`FAIL [${process.env.QONE_LIVE_MODE}] ${name}: ${String(error).slice(0, 600)}`); }
  };
  const expectText = async (output: Promise<{ text: string }>, ...parts: string[]) => { const { text } = await output; return parts.every((part) => text.includes(part)) || text; };

  await check("open returns the page state in one call", () => expectText(run("a", "open", { url, returnState: true }), "Live page", "message 1"));
  await check("scroll finds the inner chat", () => expectText(run("a", "scroll", { direction: "down" }), "history", '"moved": 255'));
  await check("scrolling to the end loads more", async () => {
    await run("a", "scroll", { direction: "bottom", target: "#chat p" });
    const { text } = await run("a", "scroll", { direction: "bottom" });
    return JSON.parse(text).before > 1_500 || text;
  });
  await check("scroll reports the start", async () => { await run("a", "scroll", { direction: "top" }); return expectText(run("a", "scroll", { direction: "up" }), '"moved": 0', '"before": 0'); });
  await check("PageDown scrolls the focused chat", async () => {
    await run("a", "eval", { script: "document.getElementById('chat').focus()" });
    await run("a", "keys", { key: "PageDown" });
    await run("a", "wait", { kind: "time", value: "1" });
    const { text } = await run("a", "eval", { script: "document.getElementById('chat').scrollTop" });
    return Number(text) > 0 || text;
  });
  await check("Enter submits a form, and text may start with a dash", async () => {
    await run("a", "fill", { target: "#q", text: "-5" });
    await run("a", "keys", { key: "Enter" });
    return expectText(run("a", "get", { property: "title" }), "submitted:-5");
  });
  await check("Control+a and typing replace the value", async () => {
    await run("a", "click", { target: "#q" });
    await run("a", "keys", { key: "Control+a" });
    await run("a", "keys", { key: "x" });
    return expectText(run("a", "eval", { script: "document.getElementById('q').value === 'x'" }), "true");
  });
  await check("confirm() is dismissed and reported", async () => await expectText(run("a", "click", { text: "Remove" }), "[dialog] confirm dismissed", "Delete it?") === true && expectText(run("a", "eval", { script: "document.body.innerText" }), "kept"));
  await check("confirm() is accepted on request", async () => { await run("a", "click", { text: "kept", dialog: "accept" }); return expectText(run("a", "eval", { script: "document.body.innerText" }), "deleted"); });
  await check("find returns refs that click accepts", async () => {
    const { text } = await run("a", "find", { css: "#q" });
    return expectText(run("a", "click", { target: String(JSON.parse(text).entries[0].ref) }), '"clicked": true');
  });
  await check("select chooses an option", async () => { await run("a", "select", { target: "#s", option: "two" }); return expectText(run("a", "eval", { script: "document.getElementById('s').value" }), "two"); });
  await check("a missing element names Qone's tool", () => run("a", "click", { target: "9999" }).then(() => "clicked", (error) => String(error).includes("qone_browser_state") || String(error)));
  await check("extract returns Markdown, not escaped JSON", async () => { const { text } = await run("a", "extract"); return (text.startsWith("URL: ") && text.includes("message 1\n")) || text; });
  await check("one element can be captured", async () => {
    const { image } = await run("a", "screenshot", { target: "#pic" });
    const png = Buffer.from(image ?? "", "base64");
    return png.readUInt32BE(16) / png.readUInt32BE(20) === 4 / 3 || `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
  });
  await check("a picture on a scrolling page can be captured", async () => {
    await run("b", "open", { url: `${url}tall` });
    const png = Buffer.from((await run("b", "screenshot", { target: "#lazy" })).image ?? "", "base64");
    return png.length > 0 && png.readUInt32BE(16) === png.readUInt32BE(20);
  });
  await check("an annotated screenshot works", async () => ((await run("a", "screenshot", { annotate: true })).image?.length ?? 0) > 1_000);
  await check("a download is saved and awaited", async () => { await run("a", "click", { target: "#dl" }); return expectText(run("a", "wait", { kind: "download", value: "report" }), '"completed"', "report.csv"); });
  await check("two conversations on one address keep separate pages", async () => {
    await run("b", "open", { url });
    await run("b", "eval", { script: "document.title = 'page b'" });
    return await expectText(run("b", "get", { property: "title" }), "page b") === true && (await run("a", "get", { property: "title" })).text !== "page b";
  });
  await check("a waiting conversation does not hold up another", async () => {
    const waiting = run("a", "wait", { kind: "text", value: "never", timeout: 6 }).catch(() => undefined);
    const started = Date.now();
    await run("b", "get", { property: "title" });
    const elapsed = Date.now() - started;
    await waiting;
    return elapsed < 3_000 || elapsed;
  });
  await check("a new-tab link stays with the agent", async () => { await run("a", "click", { text: "Second", role: "link", returnState: true }); return expectText(run("a", "get", { property: "url" }), "/second"); });
  await check("back returns", async () => { await run("a", "back"); const { text } = await run("a", "get", { property: "url" }); return text === url || text; });

  /** Red value of each 40 px row down the picture, whatever the display scaling. `start` is the first row's middle. */
  const rowsOf = async (file: string, start: number) => {
    const scale = Number((await run("a", "eval", { script: "devicePixelRatio" })).text);
    const { width, height, rgb } = decodePng(readFileSync(file));
    const at = (x: number, y: number, channel: number) => rgb[(Math.floor(y * scale) * width + Math.floor(x * scale)) * 3 + channel]!;
    const rows: number[] = [];
    for (let y = start; y < height / scale; y += 40) rows.push(at(60, y, 0));
    // Blue date labels: 30 px each where they belong, more when they stuck to a screen.
    let labels = 0;
    for (let y = 0; y < height / scale; y++) if (at(150, y, 2) > 250) labels++;
    return { height: height / scale, rows, labels, red: at(20, height / scale - 20, 0), green: at(20, height / scale - 20, 1) };
  };
  const savedPath = (text: string) => /saved to (.+\.png)\./.exec(text)?.[1] ?? text;
  const consecutive = (rows: number[]) => rows.every((value, index) => !index || value === rows[index - 1]! + 1);
  await check("a long page is captured whole, with its lazy image", async () => {
    await run("a", "open", { url: `${url}tall` });
    const { height, rows, red, green } = await rowsOf(savedPath((await run("a", "screenshot", { long: true })).text), 20);
    return (Math.abs(height - 10_040) < 2 && consecutive(rows.slice(0, 250)) && red > 240 && green < 20) || { height, red, green, rows: rows.slice(0, 5) };
  });
  await check("a chat at its newest message is joined upwards past loaded history", async () => {
    await run("a", "open", { url: `${url}chat` });
    const { height, rows, labels } = await rowsOf(savedPath((await run("a", "screenshot", { long: true, screens: 20 })).text), 10);
    // 150 rows, less the strip the floating header covers.
    return (height > 5_850 && height < 5_960 && consecutive(rows) && labels >= 115 && labels <= 125) || { height, labels, rows };
  });
  await check("a chat is joined downwards from its current position", async () => {
    await run("a", "scroll", { direction: "top" });
    const { height, rows, labels } = await rowsOf(savedPath((await run("a", "screenshot", { long: true, screens: 3 })).text), 10);
    return (height > 1_700 && height < 1_960 && consecutive(rows) && labels <= 62) || { height, labels, rows };
  });
  const quick = async (limit: number, work: () => Promise<unknown>) => { const started = Date.now(); await work(); const elapsed = Date.now() - started; return elapsed < limit || elapsed; };
  await check("changing only the #fragment does not wait for a load", () => quick(3_000, () => run("a", "open", { url: `${url}chat#x` })));
  await check("a page whose image hangs opens anyway", () => quick(7_000, () => run("a", "open", { url: `${url}slow` })));
  await check("an address that cannot be reached fails at once", () => quick(5_000, () => run("a", "open", { url: "http://127.0.0.1:1/" }).then(() => { throw new Error("opened"); }, (error) => { if (!String(error).includes("ERR_")) throw error; })));
  await check("a warm command is fast", async () => {
    await run("a", "open", { url });
    const started = Date.now();
    for (let i = 0; i < 20; i++) await run("a", "get", { property: "title" });
    const each = (Date.now() - started) / 20;
    console.log(`     ${each.toFixed(1)} ms per command`);
    return each < 80 || each;
  });
  await check("a usage error leaves the command process usable", async () => { await run("a", "find", {}).catch(() => undefined); return expectText(run("a", "get", { property: "title" }), "Live page"); });

  await check("a page that is not being painted is brought back and captured", async () => {
    const { parkingWindow } = manager as unknown as { parkingWindow: Electron.BaseWindow };
    // What "Show desktop" does to the window that holds the agent's pages.
    parkingWindow.hide();
    await run("a", "open", { url: `${url}tall` });
    const before = repaints;
    const { image } = await run("a", "screenshot");
    return (repaints > before && (image?.length ?? 0) > 1_000) || { repaints: repaints - before, image: image?.length };
  });
  await check("no system message box opened", async () => { await new Promise((resolve) => setTimeout(resolve, 1_000)); return messageBoxes === 0 || messageBoxes; });

  manager.closeAll();
  server.close();
  console.log(failures ? `${failures} failed` : "all passed");
  app.exit(failures ? 1 : 0);
}

void main();
