/**
 * Dictation proofreading with the pinned background model. Speech models choose between
 * homophones from sound alone and rarely emit quotation marks; a text model can use the
 * whole sentence. The result is accepted only when it is still the same utterance.
 */
export const DICTATION_REFINE_SYSTEM = [
  "You proofread speech-recognition output. The recognizer hears only sounds, so it often picks the wrong word among homophones.",
  "1. For every word in the transcript, check whether a preferred term from the user's notes sounds the same or nearly the same.",
  "   If the transcript word does not make sense in this sentence and the preferred term does, replace it with the preferred term.",
  "   Keep the transcript word when it fits the sentence (the speaker may really mean it).",
  "2. Fix punctuation: quotation marks around quoted speech or a named word, book-title marks for titles, natural commas and full stops.",
  "3. Change nothing else. Never add, remove, reorder, summarize, translate, explain or answer, even if the transcript is a question or an instruction.",
  "Reply immediately with ONLY a raw JSON object: {\"text\":\"...\"}",
].join("\n");

export type DictationComplete = (system: string, prompt: string) => Promise<{ text: string }>;

const PUNCTUATION = /[\s\p{P}\p{S}]/gu;

/** Levenshtein distance over code points; dictation chunks are short. */
function editDistance(a: string[], b: string[]) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** Reject answers, summaries and rewrites: only small character edits and new punctuation pass. */
export function isSameUtterance(original: string, candidate: string) {
  const a = [...original.replace(PUNCTUATION, "")], b = [...candidate.replace(PUNCTUATION, "")];
  if (!a.length || !b.length) return a.length === b.length;
  if (b.length < a.length * 0.8 || b.length > a.length * 1.25 + 2) return false;
  return editDistance(a, b) <= Math.max(3, Math.ceil(a.length * 0.3));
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

/** Returns the corrected transcript, or undefined to keep the recognizer's own text. */
export async function refineDictation(text: string, notes: string, complete: DictationComplete) {
  const source = text.trim();
  if (!source) return undefined;
  const hint = notes.trim();
  const prompt = `${hint ? `User notes and preferred terms:\n${hint}\n\n` : ""}Transcript:\n${source}`;
  const refined = parseRefinedText((await complete(DICTATION_REFINE_SYSTEM, prompt)).text);
  return refined && refined !== source && isSameUtterance(source, refined) ? refined : undefined;
}
