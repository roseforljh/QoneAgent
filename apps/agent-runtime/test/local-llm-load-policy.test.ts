import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import os from "node:os";
import { canPrewarm, loadingPriority, quietMs } from "../src/local-llm/load-policy";

test("prewarm needs quiet input, spare CPU, staging memory and AC power together", () => {
  expect(canPrewarm(10, 20, 6, 4, quietMs, true)).toBe(true);
  expect(canPrewarm(10, 20, 6, 4, quietMs - 1, true)).toBe(false);
  expect(canPrewarm(10, 20, 4, 6, quietMs, true)).toBe(false);
  expect(canPrewarm(10, 20, 0, 0, quietMs, true)).toBe(false);
  expect(canPrewarm(10, 19, 6, 4, quietMs, true)).toBe(false);
  expect(canPrewarm(10, 20, 6, 4, quietMs, false)).toBe(false);
});

test.skipIf(process.platform !== "win32" || process.arch !== "x64")("Windows reports lower CPU and I/O during a load, then normal I/O both with and without a pending request", async () => {
  const ffi = createRequire(import.meta.url)("@koromix/koffi-win32-x64");
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("void *OpenProcess(uint32_t, int, uint32_t)");
  const close = kernel.func("int CloseHandle(void *)");
  const query = ffi.load("ntdll.dll").func("int NtQueryInformationProcess(void *, int, void *, int, void *)");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { windowsHide: true });
  const exited = once(child, "close");
  const handle = open(0x0400, 0, child.pid);
  const policy = loadingPriority(child.pid);
  const check = (priority: number, io: number) => {
    expect(os.getPriority(child.pid!)).toBe(priority);
    const value = new Uint32Array(1);
    expect(query(handle, 33, value, value.byteLength, null)).toBe(0);
    expect(value[0]).toBe(io);
  };
  try {
    policy.update(true);
    check(os.constants.priority.PRIORITY_BELOW_NORMAL, 1);
    policy.update(false);
    check(os.constants.priority.PRIORITY_LOW, 0);
    policy.update(true);
    policy.finish(false);
    check(os.constants.priority.PRIORITY_BELOW_NORMAL, 2);
    policy.update(false);
    policy.finish(true);
    check(os.constants.priority.PRIORITY_NORMAL, 2);
  } finally {
    policy.close();
    close(handle);
    child.kill();
    await exited;
  }
});
