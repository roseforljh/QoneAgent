import { expect, test } from "bun:test";
import { createDefaultVoiceConfig, type RuntimeEvent } from "@qone/protocol";
import { qwen3AsrHotwords } from "../src/voice/local-sherpa";
import { sanitizeWhisperCliPrompt } from "../src/voice/local-whisper";
import { dictationContext, dictationModelReady, dictationRefineTimeoutMs, formatModelSizes, homophoneHints, isSameUtterance, parseRefinedText, refineDictation, stripFillers } from "../src/voice/refine";
import { closeDb, MessageRepo, openDb, SessionRepo, WorkspaceRepo } from "@qone/database";
import { normalizeVoiceConfig, VoiceService, type VoiceServiceDeps } from "../src/voice/service";
import { transcribeWithCloudProvider } from "../src/voice/providers";
import type { VoiceProviderProfile } from "@qone/protocol";

const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(200)]);

test("Qwen3-ASR receives Chinese hotwords as sentence context within its prompt budget; only the CLI drops them", () => {
  expect(qwen3AsrHotwords("会话，侧边栏、QoneAgent\nTypeScript ")).toBe("可能出现的词：会话、侧边栏、QoneAgent、TypeScript");
  expect(qwen3AsrHotwords("QoneAgent, TypeScript")).toBe("Terms that may appear: QoneAgent; TypeScript");
  // Sentences stay intact; sherpa would turn ASCII commas into spaces.
  expect(qwen3AsrHotwords("在讨论聊天软件里的会话, 侧边栏和后台模型。")).toBe("在讨论聊天软件里的会话，侧边栏和后台模型。");
  expect(qwen3AsrHotwords("会话, QoneAgent")!.includes(",")).toBe(false);
  expect(sanitizeWhisperCliPrompt("会话, QoneAgent, TypeScript", "win32")).toBe("QoneAgent, TypeScript");
  expect(qwen3AsrHotwords(" ，、 ")).toBeUndefined();
  expect([...qwen3AsrHotwords(Array.from({ length: 80 }, (_, i) => `术语${i}`).join(","))!].length).toBe(160);
});

test("proofreading never waits for a cold local model and gets a bounded budget", () => {
  expect(dictationModelReady("oc/gpt-6")).toBe(true);
  expect(dictationModelReady("qone.local/qwen3.5-4b")).toBe(false);
  expect(dictationRefineTimeoutMs("短句")).toBe(4_080);
  expect(dictationRefineTimeoutMs("字".repeat(237))).toBe(13_480);
  expect(dictationRefineTimeoutMs("字".repeat(5_000))).toBe(15_000);
});

test("fillers are dropped and same-sounding user terms are only suggested on the user's topic", async () => {
  expect(stripFillers("嗯帮我把侧边栏里的绘画定位一下")).toBe("帮我把侧边栏里的绘画定位一下");
  expect(stripFillers("嗯，好的。呃我想想")).toBe("好的。我想想");
  const notes = "在讨论 QoneAgent 聊天软件里的会话、侧边栏、项目和后台模型";
  expect(homophoneHints("帮我把左侧边栏里最近的那个绘画定位一下", notes, "")).toEqual([["绘画", "会话"]]);
  expect(homophoneHints("我周末想去美术馆看一场绘画展览", notes, "")).toEqual([]);
  expect(homophoneHints("这个数据苦的锁影要重建", "", "用户：数据库索引太慢了")).toEqual([["数据苦", "数据库"], ["锁影", "索引"]]);
  expect(homophoneHints("这段话到底较真了什么", "", "用户：校正效果不好")).toEqual([["较真", "校正"]]);
  expect(homophoneHints("去美术馆看绘画展览", notes, "项目：艺术；会话标题：周末看展\n用户：美术馆几点开门")).toEqual([]);
  expect(stripFillers("额度用完了，额外收费吗？")).toBe("额度用完了，额外收费吗？");
  let prompt = "";
  const kept = await refineDictation("嗯帮我把侧边栏里的绘画定位一下", notes, async (_system, user) => { prompt = user; return { text: "not json" }; });
  expect(prompt).toContain("“绘画”可能是“会话”");
  expect(prompt.endsWith("【待校对原文】\n帮我把侧边栏里的绘画定位一下")).toBe(true);
  // An unusable model answer still keeps the deterministic filler cleanup.
  expect(kept).toBe("帮我把侧边栏里的绘画定位一下");
});

test("proofreading accepts homophone and punctuation fixes but never answers, summaries or rewrites", async () => {
  expect(isSameUtterance("把左侧边栏里的绘画定位一下", "把左侧边栏里的“会话”定位一下。")).toBe(true);
  expect(isSameUtterance("今天天气怎么样", "今天北京晴，气温二十度，适合出门散步。")).toBe(false);
  expect(isSameUtterance("帮我把这段很长的话总结一下然后发给他看看好不好", "帮我总结")).toBe(false);
  expect(parseRefinedText("```json\n{\"text\":\"好的。\"}\n```")).toBe("好的。");
  expect(parseRefinedText("not json")).toBeUndefined();
  let seen = "";
  const fixed = await refineDictation("他说绘画列表太长了", "会话, 侧边栏", async (_system, prompt) => {
    seen = prompt;
    return { text: JSON.stringify({ text: "他说“会话”列表太长了。" }) };
  });
  expect(fixed).toBe("他说“会话”列表太长了。");
  expect(seen).toContain("会话, 侧边栏");
  expect(seen).toContain("他说绘画列表太长了");
  expect(await refineDictation("你是谁", "", async () => ({ text: "{\"text\":\"我是一个人工智能助手，可以帮你回答问题。\"}" }))).toBeUndefined();
  expect(await refineDictation("  ", "", async () => { throw new Error("must not be called"); })).toBeUndefined();
  // Casing of English terms is a fix, not a rewrite.
  expect(isSameUtterance("这个API的RESPONSE太慢了我们需要加一个CASH", "这个 API 的 response 太慢了，我们需要加一个 cache。")).toBe(true);
  // Dropping fillers, stutters and a self-corrected half phrase is cleanup; dropping the point is not.
  const stutter = "嗯因为因为这个这个这个三个三个一个的这个这个这个这个下发节点的逻辑我不一定要用但是另外一个优化我肯定要用";
  expect(isSameUtterance(stutter, "因为这三个下发节点的逻辑，我不一定要用，但是另外一个优化我肯定要用。")).toBe(true);
  expect(isSameUtterance(stutter, "另一个优化要用。")).toBe(false);
  // Conversation context comes first and is labelled as reference only; the transcript stays last.
  await refineDictation("这个绘画很长", "会话", async (_system, prompt) => { seen = prompt; return { text: "{}" }; }, "用户：侧边栏里的会话太多");
  expect(seen.indexOf("【对话上下文】")).toBe(0);
  expect(seen.indexOf("【常用词与说明】")).toBeGreaterThan(seen.indexOf("用户：侧边栏里的会话太多"));
  expect(seen.endsWith("【待校对原文】\n这个绘画很长")).toBe(true);
});

test("Chinese grammar repairs can move a phrase but must preserve the speaker's constraints", async () => {
  const cases = [
    ["这个功能你帮我关一下先", "你先帮我把这个功能关一下。"],
    ["我刚刚我的那个程序卡了好几次是不是刚刚你在测试那个本地模型的时候", "刚刚你在测试本地模型的时候，我的程序是不是卡了好几次？"],
    ["你看上面那段话他说的那较真较真了啥呀这个结构都不合理都不符合中文了都", "你看上面那段话，到底校正了什么？这个结构不合理，都不符合中文语法了。"],
    ["这个功能你帮我关一下先不要把其他两个也关了", "这个功能先帮我关了，其他两个别关了。"],
    ["把它分成三个不对两个分支", "把它分成两个分支。"],
    ["下发三个节点，不对，两个节点", "下发两个节点。"],
    ["先设成 15，不对，12 秒", "先设成 12 秒。"],
  ] as const;
  for (const [source, expected] of cases) {
    const actual = await refineDictation(source, "", async () => ({ text: JSON.stringify({ text: expected }) }));
    expect(actual).toBe(expected);
  }
  expect(isSameUtterance("这个功能你帮我关一下先不要把其他两个也关了", "这个功能你帮我关掉一下，先把其他两个也关掉。")).toBe(false);
  expect(isSameUtterance("因为这三个下发节点的逻辑我不一定要用", "因为这个下发节点的逻辑，我不一定要用。")).toBe(false);
  expect(isSameUtterance("不能超过 1000 毫秒", "不能超过 10 毫秒。")).toBe(false);
  expect(isSameUtterance("设置为 1.5 秒", "设置为 15 秒")).toBe(false);
  expect(isSameUtterance("保留 4B，不要下载 9B", "保留 9B，不要下载 4B")).toBe(false);
  expect(isSameUtterance("不要打开 4B，打开 9B", "打开 4B，别打开 9B")).toBe(false);
  expect(isSameUtterance("好吗", "好的")).toBe(false);
});

test("dictation context reads only recent display text of the target conversation", () => {
  const db = openDb(":memory:");
  try {
    const workspaces = new WorkspaceRepo(db), sessions = new SessionRepo(db), messages = new MessageRepo(db);
    const workspace = workspaces.upsert("QoneAgent", process.cwd());
    const session = sessions.create("侧边栏会话定位", workspace.id);
    const other = sessions.create("other", workspace.id);
    messages.add(other.id, "user", "不相关的会话内容");
    messages.add(session.id, "user", "最近里面的会话怎么定位");
    messages.addAssistant(session.id, "已改好：\n```ts\nsecret code\n```\n详见 [文档](https://example.com)");
    for (let i = 0; i < 12; i++) messages.add(session.id, "tool", "tool output must stay out");
    const context = dictationContext(session.id, { sessions, workspaces, messages });
    expect(context.split("\n")).toEqual(["项目：QoneAgent；会话标题：侧边栏会话定位", "用户：最近里面的会话怎么定位", "助手：已改好： 详见 文档"]);
    expect(dictationContext(undefined, { sessions, workspaces, messages })).toBe("");
    expect(dictationContext("missing", { sessions, workspaces, messages })).toBe("");
    for (let i = 0; i < 20; i++) messages.add(session.id, "user", "很长的一句话".repeat(60));
    expect(dictationContext(session.id, { sessions, workspaces, messages }).length).toBeLessThan(1700);
  } finally { closeDb(db); }
});

test("Doubao speech accepts a new-console API key alone, keeps old App ID auth, sends hotwords and explains unopened services", async () => {
  const calls: { headers: Record<string, string>; body: { request: { corpus?: { context: string } } } }[] = [];
  let status = 200, code = "20000000", message = "OK";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return Response.json({ result: { text: "会话列表" } }, { status, headers: { "x-api-status-code": code, "x-api-message": message } });
  }) as typeof fetch;
  const profile: VoiceProviderProfile = { id: "volcengine", presetId: "volcengine", name: "豆包", protocol: "volcengine-flash", baseUrl: "", model: "bigmodel" };
  const run = (extra: Partial<Parameters<typeof transcribeWithCloudProvider>[0]>) =>
    transcribeWithCloudProvider({ profile, audioBuffer: wav, mimeType: "audio/wav", apiKey: "new-key", fetchImpl, ...extra });
  expect(await run({ prompt: "会话, 侧边栏" })).toBe("会话列表");
  expect(calls[0]!.headers["X-Api-Key"]).toBe("new-key");
  expect(calls[0]!.headers["X-Api-App-Key"]).toBeUndefined();
  expect(JSON.parse(calls[0]!.body.request.corpus!.context)).toEqual({ hotwords: [{ word: "会话" }, { word: "侧边栏" }] });
  await run({ appKey: "6152473705", apiKey: "token", prompt: "在讨论聊天软件里的会话。" });
  expect(calls[1]!.headers).toMatchObject({ "X-Api-App-Key": "6152473705", "X-Api-Access-Key": "token" });
  expect(calls[1]!.headers["X-Api-Key"]).toBeUndefined();
  expect(JSON.parse(calls[1]!.body.request.corpus!.context)).toEqual({ context_type: "dialog_ctx", context_data: [{ text: "在讨论聊天软件里的会话。" }] });
  await run({});
  expect(calls[2]!.body.request.corpus).toBeUndefined();
  status = 403; code = "45000030"; message = "requested resource not granted";
  await expect(run({})).rejects.toThrow("录音文件识别大模型-极速版");
  expect(createDefaultVoiceConfig().profiles.find(p => p.id === "volcengine")).toBeDefined();
});

test("retired provider model IDs migrate to their replacements, while custom profiles keep their own", () => {
  const config = normalizeVoiceConfig({ profiles: [
    { id: "gemini", presetId: "gemini", name: "Gemini", protocol: "gemini-audio", baseUrl: "", model: "gemini-2.5-flash" },
    { id: "openai", presetId: "openai", name: "OpenAI", protocol: "openai-whisper", baseUrl: "", model: "gpt-4o-mini-transcribe" },
    { id: "elevenlabs", presetId: "elevenlabs", name: "ElevenLabs", protocol: "elevenlabs", baseUrl: "", model: "scribe_v1" },
    { id: "mistral", presetId: "mistral", name: "Mistral", protocol: "openai-whisper", baseUrl: "", model: "my-pinned-model" },
    { id: "custom-1", presetId: "custom-openai", name: "Mine", protocol: "openai-whisper", baseUrl: "http://x", model: "gemini-2.5-flash", custom: true },
  ] });
  const model = (id: string) => config.profiles.find(p => p.id === id)!.model;
  expect([model("gemini"), model("openai"), model("elevenlabs"), model("mistral"), model("custom-1")])
    .toEqual(["gemini-transcribe-1", "gpt-transcribe", "scribe_v3", "my-pinned-model", "gemini-2.5-flash"]);
  expect(createDefaultVoiceConfig().profiles.find(p => p.id === "gemini")!.model).toBe("gemini-transcribe-1");
});

test("gpt-transcribe gets languages[] and keywords[], Gemini Transcribe gets a transcription config with a one-time fallback", async () => {
  const forms: FormData[] = [];
  const openai = (async (_url: string, init: RequestInit) => { forms.push(init.body as FormData); return Response.json({ text: "ok" }); }) as typeof fetch;
  const profile: VoiceProviderProfile = { id: "openai", presetId: "openai", name: "OpenAI", protocol: "openai-whisper", baseUrl: "https://api.openai.com/v1", model: "gpt-transcribe", params: { responseFormat: "verbose_json" } };
  await transcribeWithCloudProvider({ profile, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", language: "zh", prompt: "会话, QoneAgent", fetchImpl: openai });
  expect(forms[0]!.getAll("languages[]")).toEqual(["zh"]);
  expect(forms[0]!.get("language")).toBeNull();
  expect(forms[0]!.getAll("keywords[]")).toEqual(["会话", "QoneAgent"]);
  expect(forms[0]!.get("response_format")).toBeNull();
  await transcribeWithCloudProvider({ profile: { ...profile, model: "gpt-4o-transcribe" }, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", language: "zh", fetchImpl: openai });
  expect(forms[1]!.get("language")).toBe("zh");
  expect(forms[1]!.get("response_format")).toBe("json");

  const bodies: { generationConfig: Record<string, unknown>; contents: { parts: unknown[] }[] }[] = [];
  let reject = true;
  const gemini = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    if (reject) { reject = false; return Response.json({ error: { message: "Unknown field" } }, { status: 400 }); }
    return Response.json({ candidates: [{ content: { parts: [{ text: "你好" }] } }] });
  }) as typeof fetch;
  const geminiProfile: VoiceProviderProfile = { id: "gemini", presetId: "gemini", name: "Gemini", protocol: "gemini-audio", baseUrl: "", model: "gemini-transcribe-1" };
  expect(await transcribeWithCloudProvider({ profile: geminiProfile, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", prompt: "会话, QoneAgent", fetchImpl: gemini })).toBe("你好");
  expect(bodies[0]!.generationConfig).toEqual({ audioTranscriptionConfig: { mode: "SMART", customVocabulary: ["会话", "QoneAgent"] } });
  expect(bodies[0]!.contents[0]!.parts).toHaveLength(1);
  expect(bodies[1]!.contents[0]!.parts).toHaveLength(2);
  await transcribeWithCloudProvider({ profile: { ...geminiProfile, model: "gemini-3.8-flash" }, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", fetchImpl: gemini });
  expect(bodies).toHaveLength(3);
  expect(bodies[2]!.contents[0]!.parts).toHaveLength(2);
});

function service(complete: VoiceServiceDeps["complete"], configure?: (config: ReturnType<typeof createDefaultVoiceConfig>) => void, transcript = "绘画列表太长了", context?: VoiceServiceDeps["context"]) {
  const store = new Map<string, unknown>();
  const config = createDefaultVoiceConfig();
  config.activeProfileId = "groq";
  config.prompt = "会话, 侧边栏";
  config.refine = true;
  configure?.(config);
  store.set("voice.config", config);
  if (complete) store.set("memory.model", "test/pinned");
  const events: RuntimeEvent[] = [];
  const stages: string[] = [];
  const voice = new VoiceService({
    prepareRefinement: () => { stages.push("yield"); },
    prefs: { get: (key: string) => store.get(key), set: (key: string, value: unknown) => { store.set(key, value); } } as never,
    runtimeSecrets: new Map(), requestStoredSecrets: async (keys) => Object.fromEntries(keys.map((key) => [key, "gsk-test"])), send: (event) => events.push(event),
    fetchImpl: (async () => { stages.push("recognize"); return Response.json({ text: transcript }); }) as typeof fetch, complete, context,
  });
  const transcribe = (requestId = "tr") => voice.handle({ type: "voice.transcribe", requestId, audioBase64: wav.toString("base64"), mimeType: "audio/wav", useLocal: false, profileId: "groq", sessionId: "session-1" });
  const text = () => { const last = events.at(-1); return last?.type === "voice.transcribed" ? last.text : undefined; };
  return { voice, transcribe, text, events, stages };
}

test("spoken model sizes use the same notation in the numeric guard and the final transcript", async () => {
  const heard = "你有想过四 B 和九 B 的差距有多大吗？";
  const written = "你有想过 4B 和 9B 的差距有多大吗？";
  expect(formatModelSizes(heard)).toBe(written);
  expect(formatModelSizes("四B和9 b、十四 B、三十二B、零点八 B、1.2 B")).toBe("4B 和 9B、14B、32B、0.8B、1.2B");
  expect(formatModelSizes("星期四 B 组看四部电影，周四 B 班用四 GB 和四 Bit")).toBe("星期四 B 组看四部电影，周四 B 班用四 GB 和四 Bit");
  expect(formatModelSizes("一百二十 B，星期四 B 超，四 B 组")).toBe("一百二十 B，星期四 B 超，四 B 组");
  expect(isSameUtterance(heard, written)).toBe(true);
  expect(isSameUtterance("用四 B，不对，九 B", "用 9B")).toBe(true);
  expect(isSameUtterance(heard, "你有想过 9B 和 4B 的差距有多大吗？")).toBe(false);
  expect(isSameUtterance(heard, "你有想过 4GB 和 9GB 的差距有多大吗？")).toBe(false);
  for (const reply of [undefined, "{}", JSON.stringify({ text: heard }), JSON.stringify({ text: "请下载另外一个模型" })]) {
    const voice = service(reply ? async () => ({ text: reply }) : undefined, undefined, heard);
    await voice.transcribe();
    expect(voice.text()).toBe(written);
  }
  const off = service(undefined, config => { config.refine = false; }, heard);
  await off.transcribe();
  expect(off.text()).toBe(heard);
});

test("spoken memory capacity keeps its decimal and GB unit even when proofreading is unavailable", async () => {
  const heard = "四B和九B的内存都占了一点六个 G左右";
  const written = "4B 和 9B 的内存都占了 1.6 GB 左右";
  expect(formatModelSizes(heard)).toBe(written);
  expect(formatModelSizes("占了1.6个g", "助手：显存占用")).toBe("占了 1.6 GB");
  expect(formatModelSizes("显存八个G，内存十六GB，硬盘用掉1.6G")).toBe("显存 8 GB，内存 16 GB，硬盘用掉 1.6 GB");
  const other = "4G和5G网络，1.6GHz，重1.6g，五个G开头的单词";
  expect(formatModelSizes(other)).toBe(other);
  expect(formatModelSizes("从4G切到5G，内存有八个G")).toBe("从4G切到5G，内存有 8 GB");
  expect(formatModelSizes("四个G和四臂机器人", "内存容量")).toBe("4 GB 和四臂机器人");
  expect(isSameUtterance(heard, written)).toBe(true);
  for (const wrong of ["16 GB", "1.6 MB", "1.6", "1.6B"]) expect(isSameUtterance(written, written.replace("1.6 GB", wrong))).toBe(false);
  for (const complete of [undefined, async () => { throw new Error("timeout"); }, async () => ({ text: JSON.stringify({ text: heard }) })]) {
    const voice = service(complete, undefined, heard);
    await voice.transcribe();
    expect(voice.text()).toBe(written);
  }
});

test("model-size homophones use recent or same-utterance evidence before the LLM, including fallback", async () => {
  const phrase = "我现在已经把四臂换成九臂了";
  const history = "助手：Qwen3.5 4B 与 9B 的差距";
  const fixed = "我现在已经把 4B 换成 9B 了";
  expect(formatModelSizes(phrase)).toBe(phrase);
  expect(formatModelSizes("四臂观音和九臂机器人，手臂的臂", history)).toBe("四臂观音和九臂机器人，手臂的臂");
  expect(formatModelSizes(phrase + "，这个九b比四b快")).toBe(fixed + "，这个 9B 比 4B 快");
  const seen: string[] = [];
  const voice = service(async (_model, _sys, prompt) => { seen.push(prompt); throw new Error("offline"); }, undefined, phrase, () => history);
  await voice.transcribe();
  expect(seen[0]).toEndWith(fixed);
  expect(voice.text()).toBe(fixed);
  expect(isSameUtterance("这个四b比，哎，不是这个九b比四b还菜啊", "这个 9B 比 4B 还菜啊！")).toBe(true);
  expect(isSameUtterance("这个四b比，哎，不是这个九b比四b还菜啊", "这个 4B 比 9B 还菜啊！")).toBe(false);
  const spoken = phrase + "，让我看一下这个效果如何。虽然有点卡，但是我怎么感觉这个九b的速度比四b快了很多？而且这个四b比，哎，不是这个九b比四b的这个还菜啊！它把那个b翻译成手臂的b了，它也没有根据上下文来。也可能是其他问题，你看一下能不能优化一下。";
  const expected = fixed + "，让我看看效果如何。虽然有点卡，但我怎么感觉 9B 比 4B 快了很多？而且 9B 比 4B 还菜啊！它把 B 识别成了手臂的“臂”，它也没根据上下文来。也可能是其他问题，你看能不能优化一下。";
  const cleaned = service(async () => ({ text: JSON.stringify({ text: expected }) }), undefined, spoken);
  await cleaned.transcribe();
  expect(cleaned.text()).toBe(expected);
  expect(isSameUtterance("别关闭语音识别", "关闭语音识别")).toBe(false);
});

test("dictation uses the proofread text with the hotword notes, and keeps recognition when proofreading is off or fails", async () => {
  const calls: string[] = [];
  const on = service(async (modelId, _system, prompt) => {
    calls.push(modelId, prompt);
    return { text: JSON.stringify({ text: "“会话”列表太长了。" }) };
  }, undefined, undefined, id => `项目：${id}`);
  await on.transcribe();
  expect(on.text()).toBe("“会话”列表太长了。");
  expect(on.stages).toEqual(["yield", "recognize"]);
  expect(calls[0]).toBe("test/pinned");
  expect(calls[1]).toContain("项目：session-1");
  expect(calls[1]).toContain("会话, 侧边栏");
  expect(calls[1]).toEndWith("绘画列表太长了");
  // The composer switches from recognizing to proofreading on this event, before the final text.
  expect(on.events.slice(-2).map((event) => event.type)).toEqual(["voice.transcribe.stage", "voice.transcribed"]);
  expect(on.events.at(-2)).toEqual({ type: "voice.transcribe.stage", requestId: "tr", stage: "refining" });

  // Without a pinned background model the proofreader never starts, so no stage is announced.
  const unpinned = service(undefined);
  await unpinned.transcribe();
  expect(unpinned.events.some((event) => event.type === "voice.transcribe.stage")).toBe(false);

  const off = service(async () => { throw new Error("must not be called"); }, (config) => { config.refine = false; });
  await off.transcribe();
  expect(off.text()).toBe("绘画列表太长了");
  expect(off.stages).toEqual(["recognize"]);

  const failing = service(async () => { throw new Error("model offline"); });
  await failing.transcribe();
  expect(failing.text()).toBe("绘画列表太长了");
});

test("cancelling during proofreading cancels the dictation instead of inserting unreviewed text", async () => {
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const pending = service((_model, _system, _prompt, signal) => new Promise((_resolve, reject) => {
    started();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const run = pending.transcribe("slow");
  await waiting;
  await pending.voice.handle({ type: "voice.transcribe.cancel", requestId: "cancel", targetRequestId: "slow" });
  await run;
  expect(pending.events.map(event => event.type)).toEqual(["voice.transcribe.stage", "pong"]);
});

test("cancelling before recognition completes never starts proofreading or returns a late result", async () => {
  const pending = service(async () => { throw new Error("unexpected completion"); });
  const run = pending.transcribe("recognizing");
  await pending.voice.handle({ type: "voice.transcribe.cancel", requestId: "cancel", targetRequestId: "recognizing", reason: "unmount" });
  await run;
  expect(pending.events).toEqual([{ type: "pong", requestId: "cancel" }]);
});
