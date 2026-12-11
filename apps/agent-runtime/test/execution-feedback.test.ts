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

test("feedback appears only on failures: advice once, then a warning on the same repeated failure", () => {
  const feedback = new FailureFeedback();
  const advice = (tool: string) => tool === "edit" ? "Re-read first." : undefined;
  const first = feedback.failed("edit", {}, fail("target content not found in the file"), advice);
  expect(first).toBe("Execution tip: Re-read first.");
  const second = feedback.failed("edit", {}, fail("target content not found in the file"), advice);
  expect(second).toContain("Repeated failure: edit failed 2 times");
  expect(second).toContain("Read the current file content");
  expect(second).not.toContain("Execution tip");
  // Another tool or another kind of error starts its own count.
  expect(feedback.failed("server_exec", {}, fail("{\"exit_code\":2}"))).toBeUndefined();
  expect(feedback.failed("edit", {}, fail("permission denied"))).toBeUndefined();
});
