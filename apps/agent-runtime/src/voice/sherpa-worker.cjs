// One recognizer per process. stdin EOF also releases the model if the desktop exits unexpectedly.
const os = require("node:os");
const { createInterface } = require("node:readline");
const { writeSync } = require("node:fs");
const addon = require(process.argv[2]);
let recognizer;
// Emit replies on the diagnostic pipe, after any native truncation warnings for this chunk.
function reply(value) {
  writeSync(2, `\nqone-asr:${JSON.stringify(value)}\n`);
}
createInterface({ input: process.stdin }).on("line", line => {
  if (!recognizer) {
    const { version, modelConfig } = JSON.parse(line);
    if (addon.version !== version) throw new Error("Sherpa engine version mismatch");
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    recognizer = addon.createOfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig });
    if (!recognizer) throw new Error("Sherpa recognizer unavailable");
    try { os.setPriority(os.constants.priority.PRIORITY_NORMAL); } catch {}
    reply({ ready: true });
    return;
  }
  const stream = addon.createOfflineStream(recognizer);
  addon.acceptWaveformOffline(stream, addon.readWaveFromBinary(Buffer.from(line, "base64"), false));
  addon.decodeOfflineStream(recognizer, stream);
  const { text } = JSON.parse(addon.getOfflineStreamResultAsJson(stream));
  reply({ text });
});
