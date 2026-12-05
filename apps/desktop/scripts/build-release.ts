import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const desktopRoot = path.resolve(fileURLToPath(import.meta.url), "../..");

/** Windows 普通 PowerShell 不会自动注入系统代理，构建子进程需回退读取注册表代理以防直连 GitHub 超时。 */
export function resolveBuildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (process.platform !== "win32") return env;
  const hasProxy = Boolean(
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy,
  );
  if (hasProxy) return env;
  try {
    const stdout = execFileSync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { encoding: "utf8", windowsHide: true, timeout: 2_000 },
    );
    const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im.exec(stdout);
    const enabled = enableMatch ? Number.parseInt(enableMatch[1]!, enableMatch[1]!.startsWith("0x") ? 16 : 10) : 0;
    if (enabled !== 1) return env;
    const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(stdout);
    const raw = serverMatch?.[1]?.trim();
    if (!raw) return env;
    const toUrl = (host: string, scheme = "http") => (/^[a-z][a-z0-9+.-]*:\/\//i.test(host) ? host : `${scheme}://${host}`);
    for (const segment of raw.split(";").map((item) => item.trim()).filter(Boolean)) {
      const eq = segment.indexOf("=");
      if (eq < 0) {
        const url = toUrl(segment);
        env.HTTP_PROXY ??= url;
        env.HTTPS_PROXY ??= url;
      } else {
        const key = segment.slice(0, eq).trim().toLowerCase();
        const host = segment.slice(eq + 1).trim();
        if (key === "http") env.HTTP_PROXY = toUrl(host);
        else if (key === "https") env.HTTPS_PROXY = toUrl(host);
        else if (key === "socks" || key === "socks5") env.ALL_PROXY = toUrl(host, "socks5");
      }
    }
    if (env.HTTP_PROXY) env.http_proxy ??= env.HTTP_PROXY;
    if (env.HTTPS_PROXY) env.https_proxy ??= env.HTTPS_PROXY;
    if (env.ALL_PROXY) env.all_proxy ??= env.ALL_PROXY;
  } catch {
    // 读取失败时按无代理继续
  }
  return env;
}

/** 复用本地已安装的 Electron 分发目录，避免 electron-builder 每次在线拉取 GitHub SHASUMS256 并在锁文件处卡死。 */
export function resolveLocalElectronDist(): string | undefined {
  const binaryName = process.platform === "win32"
    ? "electron.exe"
    : process.platform === "darwin"
      ? "Electron.app"
      : "electron";
  const candidates = [
    path.join(desktopRoot, "node_modules", "electron"),
    path.resolve(desktopRoot, "../..", "node_modules", "electron"),
  ];
  for (const pkgDir of candidates) {
    const pkgPath = path.join(pkgDir, "package.json");
    const distDir = path.join(pkgDir, "dist");
    const versionFile = path.join(distDir, "version");
    if (!fs.existsSync(pkgPath) || !fs.existsSync(path.join(distDir, binaryName))) continue;
    try {
      const pkgVersion = String((JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string }).version ?? "").trim();
      const distVersion = fs.existsSync(versionFile)
        ? fs.readFileSync(versionFile, "utf8").trim().replace(/^v/i, "")
        : "";
      if (pkgVersion && distVersion && pkgVersion !== distVersion) continue;
      return distDir;
    } catch {
      continue;
    }
  }
  return undefined;
}

const buildEnv = resolveBuildEnv();

function runCommand(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    console.log(`\n> [${path.basename(cwd)}] ${command} ${args.join(" ")}`);
    const proc = spawn(command, args, {
      cwd,
      stdio: "inherit",
      shell: process.platform === "win32",
      env: buildEnv,
    });
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed with exit code ${code}`));
    });
    proc.on("error", reject);
  });
}

function cleanIntermediates() {
  console.log("\n[清理] 自动清理编译中间缓存与临时解压目录...");
  const releaseDir = path.join(desktopRoot, "release");
  if (fs.existsSync(releaseDir)) {
    const unpackedDir = path.join(releaseDir, "win-unpacked");
    if (fs.existsSync(unpackedDir)) {
      try {
        fs.rmSync(unpackedDir, { recursive: true, force: true });
        console.log("已清理临时解包目录: win-unpacked");
      } catch (e) {
        console.warn("清理 win-unpacked 失败:", e);
      }
    }
    try {
      for (const item of fs.readdirSync(releaseDir)) {
        if (item.endsWith(".yaml") || item.endsWith(".yml") || item.endsWith(".blockmap")) {
          fs.rmSync(path.join(releaseDir, item), { force: true });
        }
      }
    } catch {
      // 忽略
    }
  }
}

async function buildRelease() {
  console.log("=== 开始编译 QoneAgent Release 版本 ===");

  // 1. 确保 binaries 目录存在并预先清理旧的解包垃圾
  const binariesDir = path.join(desktopRoot, "binaries");
  fs.mkdirSync(binariesDir, { recursive: true });
  cleanIntermediates();

  // 2. 打包 agent-runtime：运行在 Electron 自带的 Node 上，不再附带独立的 Bun 运行时
  console.log("\n[1/5] 打包 agent-runtime 与外部工具...");
  fs.rmSync(path.join(binariesDir, "qone-runtime.exe"), { force: true });
  await runCommand("bun", ["run", "scripts/build-runtime.ts"], desktopRoot);
  // 各脚本按固定版本与 SHA-256 缓存，已就绪时立即跳过
  for (const script of ["prepare-opencli.ts", "prepare-reach-tools.ts", "prepare-ffmpeg.ts", "prepare-bilibili-cli.ts"]) {
    await runCommand("bun", ["run", `scripts/${script}`], desktopRoot);
  }

  // 3. 生成 boot locale
  console.log("\n[2/5] 生成初始国际化语言包...");
  await runCommand("bun", ["run", "scripts/generate-boot-locale.ts"], desktopRoot);

  // 4. 类型检查与前端 Vite 构建
  console.log("\n[3/5] 执行前端 TypeScript 校验与 Vite 生产构建...");
  await runCommand("bun", ["run", "tsc", "--noEmit"], desktopRoot);
  await runCommand("bun", ["run", "vite", "build"], desktopRoot);

  // 5. 编译 Electron 主进程与预加载脚本
  console.log("\n[4/5] 编译 Electron 主进程...");
  await runCommand("bun", ["run", "scripts/build-electron.ts"], desktopRoot);

  // 6. 执行 Electron Builder 打包 Windows exe
  console.log("\n[5/5] 执行 Electron Builder 打包 Windows 独立 exe...");
  const localElectronDist = resolveLocalElectronDist();
  const builderArgs = ["x", "electron-builder", "--config", "electron-builder.json", "--publish", "never"];
  if (localElectronDist) {
    const relDist = path.relative(desktopRoot, localElectronDist);
    const distArg = !relDist.startsWith("..") && !/\s/.test(relDist) ? relDist : `"${localElectronDist}"`;
    builderArgs.push(`-c.electronDist=${distArg}`);
    console.log(`复用本地 Electron 分发目录: ${localElectronDist}`);
  }
  await runCommand("bun", builderArgs, desktopRoot);

  // 7. 编译完成后自动清理中间产物垃圾
  cleanIntermediates();

  console.log("\n=== 编译成功！===");
  const releaseDir = path.join(desktopRoot, "release");
  console.log(`产物位于: ${releaseDir}`);
  if (fs.existsSync(releaseDir)) {
    const exes = fs.readdirSync(releaseDir).filter((f) => f.endsWith(".exe"));
    console.log("生成的可执行程序:");
    exes.forEach((exe) => console.log(` - ${exe}`));
  }
}

if (import.meta.main) {
  buildRelease().catch((err) => {
    console.error("\n❌ Release 编译失败:", err);
    process.exit(1);
  });
}
