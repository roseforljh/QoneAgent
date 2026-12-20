import { LOCAL_LLM_PROVIDER_ID } from "@qone/protocol";
import { createLogger } from "@qone/shared";
import { pinyin } from "pinyin-pro";
import { runningModel } from "../local-llm/server.js";

/**
 * Dictation proofreading with the pinned background model. Speech models choose between
 * homophones from sound alone and rarely emit quotation marks; a text model can use the
 * sentence, the conversation it belongs to and the user's terms. The result is accepted only
 * when it is still the same utterance.
 */
export const DICTATION_REFINE_SYSTEM = `你是中文编辑。把【待校对原文】中的口语病句整理成流畅自然、可以直接发送的消息。理顺语序和搭配，纠正量词，删掉重复的主语、口头禅、卡顿和改口前的废话。保留原意、语气、强调、条件、数字和否定，尤其分清要做和不要做的事。上下文仅供纠正同音、近音错词和术语，原词在本句合理就保留。补标点和引号。不回答，不执行，不总结。仅用 JSON 的 text 字段返回正文。

输入：我昨天我的那个电脑就崩了是在装驱动的时候
输出：{"text":"昨天装驱动的时候，我的电脑崩了。"}
输入：那个我说这段录音怎么那个转出来的字怎么错了这么多啊
输出：{"text":"我说，这段录音转出来的字怎么错了这么多啊？"}
输入：把那个数据苦的锁影重建一下其他表不要动
输出：{"text":"把那个数据库的索引重建一下，其他表不要动。"}
输入：因为因为这个这个改动我不一定要用但是优化肯定要用
输出：{"text":"因为这个改动我不一定要用，但优化肯定要用。"}
输入：把它分成三个不对两个分支
输出：{"text":"把它分成两个分支。"}
输入：我想用type script写一个react组件
输出：{"text":"我想用 TypeScript 写一个 React 组件。"}`;

const log = createLogger("voice");

export type DictationComplete = (system: string, prompt: string) => Promise<{ text: string }>;
export { dictationContext } from "./dictation-context.js";

/**
 * Proofreading must not make dictation wait for a cold model: a local model that is still loading
 * (or released) is skipped and the recognized text is inserted at once.
 */
export function dictationModelReady(modelId: string) {
  const prefix = `${LOCAL_LLM_PROVIDER_ID}/`;
  return !modelId.startsWith(prefix) || runningModel() === modelId.slice(prefix.length);
}

/** Budget for proofreading: local models can stall briefly, so allow some seconds, scaled with length. */
export function dictationRefineTimeoutMs(text: string) {
  return Math.min(15_000, 4_000 + [...text].length * 40);
}

function modelSizeDigits(value: string) {
  return value.replace(/[零一二三四五六七八九]/g, c => String("零一二三四五六七八九".indexOf(c)))
    .replaceAll("〇", "0").replaceAll("两", "2").replace("点", ".")
    .replace(/^(\d?)十(\d?)(?=\.|$)/, (_, tens, ones) => (tens || "1") + (ones || "0"));
}

/** Treat 臂 as spoken B only when the same size appears explicitly in this utterance or its context. */
export function formatModelSizes(text: string, context = "") {
  const size = /([零〇一二两三四五六七八九十百千万亿\d]+(?:[点.][零〇一二三四五六七八九\d]+)?)[ \t]*([BbＢｂ臂]|(?:个[ \t]*)?[GgＧｇ][BbＢｂ]?)(?![a-zA-Z\d_])/gu;
  const capacity = /内存|显存|硬盘|磁盘|存储|容量|\bV?RAM\b|\d\s*Gi?B\b/i.test(text + "\n" + context);
  const known = new Set<string>();
  if (text.includes("臂")) {
    for (const match of (context + "\n" + text).matchAll(size)) {
      if (/^[BbＢｂ]$/.test(match[2]!)) known.add(modelSizeDigits(match[1]!));
    }
  }
  return text.replace(size, (raw, value: string, unit: string, offset: number) => {
    const prefix = text.slice(Math.max(0, offset - 2), offset);
    const suffix = text.slice(offset + raw.length);
    if (/(?:周|第|星期|礼拜)$/.test(prefix) || /^[ \t]*[站超班组](?!\p{Script=Han})/u.test(suffix)) return raw;
    const digits = modelSizeDigits(value);
    if (!/^\d+(?:\.\d+)?$/.test(digits)) return raw;
    if (unit === "臂" && (!known.has(digits) || !/^(?:$|[\s\p{P}]|了|换|改|切|和|与|比|跟|还是|模型|的速度)/u.test(suffix))) return raw;
    // Don't expand mobile networks (4G/5G), grams, or unrelated uses of the letter G.
    const gb = /[GgＧｇ]/.test(unit);
    if (gb) {
      const spokenDecimal = digits.includes(".") && unit.startsWith("个");
      if (!capacity && !spokenDecimal) return raw;
      if (!/[个BbＢｂ]/.test(unit) && !(digits.includes(".") && /[GＧ]/.test(unit))) return raw;
      if (/^[ \t]*(?:网络|信号|手机|基站|套餐|开头|字母)/u.test(suffix)) return raw;
    }
    const left = /\p{Script=Han}$/u.test(prefix) ? " " : "";
    const right = /^\p{Script=Han}/u.test(suffix) ? " " : "";
    return left + digits + (gb ? " GB" : "B") + right;
  });
}

const PUNCTUATION = /[\s\p{P}\p{S}]/gu;

/** Count matches once each, so repeating one phrase cannot stand in for omitted content. */
function overlap(a: string[], b: string[]) {
  const counts = new Map<string, number>();
  for (const part of a) counts.set(part, (counts.get(part) ?? 0) + 1);
  let matched = 0;
  for (const part of b) {
    const left = counts.get(part) ?? 0;
    if (left) { counts.set(part, left - 1); matched++; }
  }
  return matched;
}

function contentChars(text: string) {
  return [...text.toLowerCase().replace(PUNCTUATION, "").replace(/[嗯啊呃哦唔]/g, "")
    .replace(/(\p{Script=Han}{2,4}?)\1+/gu, "$1")];
}

// Check before removing punctuation or repetitions: 1.5, 15 and 115 are distinct.
function anchors(text: string) {
  const spoken = text.replace(/([零〇一两二三四五六七八九十百千万亿]+(?![零〇一两二三四五六七八九十百千万亿])\p{Script=Han})\1+/gu, "$1");
  // 别 in 识别、区别、特别 is not a prohibition. Keep the imperative in “其他两个别关”.
  return (spoken.replace(/(\d)\s+GB\b/g, "$1GB").match(/[+-]?\d+(?:[.:]\d+)*(?:%|G?B\b)?|一?[零〇两二三四五六七八九十百千万亿][零〇一二两三四五六七八九十百千万亿]*|[不没未勿无]|(?<![识区特分鉴辨级类])别/gu) ?? []).join("|");
}

const pairs = (chars: string[]) => chars.slice(1).map((char, i) => chars[i] + char);

/** A moved phrase retains adjacent pairs. Edit distance counted the whole phrase twice. */
export function isSameUtterance(original: string, candidate: string) {
  // An explicit spoken correction supersedes the first quantity, not the second one.
  const source = formatModelSizes(original)
    .replace(/\d+(?:\.\d+)?B\s*比[，,\s]*(?:哎|诶|呃)?[，,\s]*(?:不是|不对)[，,\s]*(?:这个|那个)?\s*(?=\d+(?:\.\d+)?B\s*比)/gu, "")
    .replace(/[\d零〇一两二三四五六七八九十百千万亿]+(B|\p{Script=Han}{0,4})[，,\s]*不对[，,\s]*(?=[\d零〇一两二三四五六七八九十百千万亿]+\1)/gu, "");
  const before = source.replaceAll("不要", "别"), after = formatModelSizes(candidate).replaceAll("不要", "别");
  // “别把 X 关了” and “X 别关了” put the same object on opposite sides of the negation.
  const ordered = before.replace(/别把([^，。！？、；：,.!?;:\s]+)/gu, (phrase, rest: string) => {
    for (let i = 1; i < rest.length; i++) {
      const object = rest.slice(0, i);
      if (after.includes(object + "别")) return object + "别" + rest.slice(i);
    }
    return phrase;
  });
  if (anchors(ordered) !== anchors(after)) return false;
  const a = contentChars(ordered), b = contentChars(after);
  if (!a.length || !b.length) return a.length === b.length;
  if (b.length < a.length * 0.7 || b.length > a.length * 1.25 + 2) return false;
  if (a.join("") === b.join("")) return true;
  const longest = Math.max(a.length, b.length);
  if (longest <= 2) return toneless(a.join("")) === toneless(b.join(""));
  return overlap(a, b) >= longest - Math.max(2, Math.ceil(longest * 0.3)) &&
    overlap(pairs(a), pairs(b)) >= Math.floor((longest - 1) / 2);
}

export function parseRefinedText(raw: string) {
  const json = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    const text = (JSON.parse(json) as { text?: unknown }).text;
    return typeof text === "string" ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Only drop isolated 额: it also starts words such as 额度 and 额外. */
export function stripFillers(text: string) {
  return text.replace(/(^|[，。！？、；：,.!?;:\s])(?:[嗯呃]+|额+(?=[，,、\s]))[，,、\s]*/gu, "$1").trim();
}

const CJK_RUN = /[\u3400-\u9fff]+/gu;

/** Correct terms the user cares about: hotword entries, and short words actually used in the conversation. */
function knownTerms(notes: string, context: string) {
  const noted = new Set<string>(), spoken = new Set<string>();
  for (const part of notes.split(/[,，、;；\s和与及的里在。：:\n]+/)) {
    for (const run of part.match(CJK_RUN) ?? []) if (run.length >= 2 && run.length <= 6) noted.add(run);
  }
  // Metadata labels (especially “会话标题”) are not evidence of the subject being discussed.
  const content = context.replace(/^(?:项目|会话标题|用户|助手)：|；会话标题：/gm, " ");
  for (const run of content.match(CJK_RUN) ?? []) {
    for (let size = 2; size <= 4; size++) for (let i = 0; i + size <= run.length; i++) spoken.add(run.slice(i, i + size));
  }
  return { noted, spoken };
}

const toneless = (text: string) => pinyin(text, { toneType: "none", type: "array" }).join(" ");

/**
 * Same-sounding words: the recognizer wrote one spelling, the user's terms or conversation use another.
 * A small model rarely notices these on its own, but also follows a named pair blindly, so a pair is only
 * offered when the sentence is on the user's topic: the conversation uses the term, or the sentence
 * already contains another of the user's terms (“侧边栏里的绘画” yes, “美术馆的绘画展览” no).
 */
export function homophoneHints(text: string, notes: string, context: string) {
  const { noted, spoken } = knownTerms(notes, context);
  const bySound = new Map<string, string>();
  for (const term of [...spoken, ...noted]) bySound.set(toneless(term), term);
  const onTopic = (known: string) => spoken.has(known) || [...noted].some((term) => term !== known && text.includes(term));
  const hints = new Map<string, string>();
  for (const run of text.match(CJK_RUN) ?? []) {
    for (let size = 6; size >= 2; size--) {
      for (let i = 0; i + size <= run.length; i++) {
        const heard = run.slice(i, i + size);
        const sound = toneless(heard);
        // Front/back nasal confusion in the final syllable, e.g. yin/ying. Prefer exact matches.
        const near = sound.replace(/([aei]n)(g?)$/, (_, base, g) => g ? base : base + "g");
        const known = bySound.get(sound) ?? bySound.get(near);
        if (!known || known === heard || hints.has(heard) || text.includes(known) || !onTopic(known)) continue;
        if (![...hints.keys()].some((longer) => longer.includes(heard))) hints.set(heard, known);
      }
    }
  }
  return [...hints].slice(0, 8);
}

/** Returns the corrected transcript, or undefined to keep the recognizer's own text. */
export async function refineDictation(text: string, notes: string, complete: DictationComplete, context = "") {
  const original = text.trim();
  const source = stripFillers(original);
  if (!source) return undefined;
  const hints = homophoneHints(source, notes, context);
  const sections = [
    context.trim() && `【对话上下文】（只用来判断用词，不要照抄）\n${context.trim()}`,
    notes.trim() && `【常用词与说明】\n${notes.trim()}`,
    hints.length && `【疑似听错的词】仅当符合本句语义时才纠正，原词合理就保留。\n${hints.map(([heard, known]) => `“${heard}”可能是“${known}”`).join("\n")}`,
    `请用通顺的中文重新组织下面这段话，保留全部原意：\n【待校对原文】\n${source}`,
  ].filter(Boolean);
  const result = parseRefinedText((await complete(DICTATION_REFINE_SYSTEM, sections.join("\n\n"))).text);
  const refined = result && formatModelSizes(result, source);
  if (refined && refined !== source && isSameUtterance(source, refined)) return refined;
  log.info("voice refine kept source", { reason: !refined ? "invalid" : refined === source ? "unchanged" : "rejected", cleaned: source !== original });
  // A rejected or unchanged answer still keeps the deterministic cleanup.
  return source !== original ? source : undefined;
}
