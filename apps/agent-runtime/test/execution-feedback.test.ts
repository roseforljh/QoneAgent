import { expect, test } from "bun:test";
import { FailureFeedback } from "../src/execution-feedback";
import { failureReason, toolLabel } from "../src/execution-recorder";

const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });

test("edit target mismatches are classified for Pi and agy edit tools", () => {
  expect(failureReason(fail("Could not find edits[1] in src/a.ts. The oldText must match exactly"))).toBe("edit-mismatch");
  expect(failureReason(fail("target content not found in the file; the Target must exactly match existing file text"))).toBe("edit-mismatch");
  expect(failureReason(fail("src/fault-probes.ts hunk #1: target text not found."))).toBe("edit-mismatch");
  expect(failureReason({ ...fail("Command aborted"), details: { cancelled: true } })).toBeUndefined();
  expect(toolLabel("mcp_agy-fast_fast_apply_edits")).toBe("edit");
  expect(toolLabel("mcp_agy-fast_fast_batch_search")).toBe("other-tool");
});

test("match the cause and deliver once, even on repeated failure", () => {
  const feedback = new FailureFeedback();
  const advice = (tool: string, reason: string) => tool === "edit" && reason === "edit-mismatch" ? "Re-read first." : undefined;
  const first = feedback.failed("edit", {}, fail("target content not found in the file"), advice);
  expect(first).toBe("Execution tip: Re-read first.");
  const second = feedback.failed("edit", {}, fail("target content not found in the file"), advice);
  expect(second).toBeUndefined();
  expect(feedback.failed("edit", {}, fail("target text not found"), advice)).toBeUndefined();
  // Another tool or another kind of error starts its own count.
  expect(feedback.failed("server_exec", {}, fail("{\"exit_code\":2}"))).toBeUndefined();
  expect(feedback.failed("edit", {}, fail("permission denied"))).toBeUndefined();
});

test("SSH failures use decoded stderr, and repeated guesses get one import hint", () => {
  const remote = (stderr: string) => fail(JSON.stringify({ exit_code: 1, stdout: "", stderr, timed_out: false }));
  const missing = remote("Traceback (most recent call last):\nAttributeError: module 'example' has no attribute 'Client'\n");
  const wrongImport = remote("ImportError: cannot import name 'Client' from 'example'\n");
  for (const result of [missing, wrongImport, remote("ModuleNotFoundError: No module named 'example'"),
    remote("error: Cannot find module './example'"), remote("SyntaxError: Export named 'Client' not found in module './example'")]) {
    expect(failureReason(result)).toBe("script-import");
  }
  expect(failureReason(remote("File \"<stdin>\", line 4\nSyntaxError: unexpected character\n"))).toBe("script-syntax");
  expect(failureReason(remote("AttributeError: 'NoneType' object has no attribute 'name'"))).toBe("nonzero-exit");
  const feedback = new FailureFeedback();
  expect(feedback.failed("server_exec", {}, missing)).toBeUndefined();
  expect(feedback.failed("server_exec", {}, wrongImport)).toContain("exports");
  expect(feedback.failed("server_exec", {}, missing)).toBeUndefined();
});

test("specific local fallback, no generic warnings for repeated tests or unknowns", () => {
  const f = new FailureFeedback();
  const ambiguous = fail("Found 2 occurrences of edits[1] in file");
  expect(failureReason(ambiguous)).toBe("edit-ambiguous");
  expect(failureReason(fail("edits[0] and edits[1] overlap"))).toBe("edit-overlap");
  expect(failureReason(fail('ERROR:  column "name" does not exist'))).toBe("db-column");
  const noop = fail("No changes made to src/a.ts. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.");
  expect(failureReason(noop)).toBe("edit-noop");
  expect(failureReason(fail("No changes made to src/a.ts. The replacements produced identical content."))).toBe("edit-noop");
  expect(f.failed("edit", {}, noop)).toBeUndefined();
  expect(f.failed("edit", {}, noop)).toContain("newText equals");
  expect(f.failed("edit", {}, ambiguous)).toBeUndefined();
  expect(f.failed("edit", {}, ambiguous)).toContain("unique");
  expect(f.failed("edit", {}, ambiguous)).toBeUndefined();
  for (let n = 0; n < 4; n++) {
    expect(f.failed("powershell", {}, fail('{"exit_code":1}'), () => "noisy")).toBeUndefined();
    expect(f.failed("codemode", {}, fail("unknown"), () => "noisy")).toBeUndefined();
  }
});
