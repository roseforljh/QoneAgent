import { createRequire } from "node:module";
import os from "node:os";
import type { LocalLlmSpec } from "@qone/protocol";

// Use the Idle Detection API's minimum quiet period, not a timeout after app launch.
export const quietMs = 60_000;

function windowsApi() {
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  try {
    // Both Electron's Node sidecar and Bun can load the same N-API binary.
    const ffi = createRequire(import.meta.url)("@koromix/koffi-win32-x64");
    const kernel = ffi.load("kernel32.dll");
    return {
      lastInput: ffi.load("user32.dll").func("int GetLastInputInfo(void *)"),
      ticks: kernel.func("uint32_t GetTickCount()"),
      power: kernel.func("int GetSystemPowerStatus(void *)"),
      open: kernel.func("void *OpenProcess(uint32_t, int, uint32_t)"),
      close: kernel.func("int CloseHandle(void *)"),
      setInfo: ffi.load("ntdll.dll").func("int NtSetInformationProcess(void *, int, void *, int)"),
    };
  } catch { return null; }
}
let native: ReturnType<typeof windowsApi> | undefined;
function api() {
  if (native === undefined) native = windowsApi();
  return native;
}

function cpuTimes() {
  let busy = 0, idle = 0;
  for (const { times } of os.cpus()) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { busy, idle };
}

/** Only speculate on AC power with enough room for weights AND loading buffers.
 * Require more CPU time idle than busy, matching the server's half-core budget. */
export function loadProbe(model: Pick<LocalLlmSpec, "bytes">) {
  let previous = cpuTimes();
  return () => {
    const start = previous;
    previous = cpuTimes();
    const win = api();
    if (!win) return false;
    const input = new Uint32Array(2);
    input[0] = input.byteLength; // LASTINPUTINFO.cbSize, dwTime
    const power = new Uint8Array(12); // SYSTEM_POWER_STATUS
    if (!win.power(power) || !win.lastInput(input)) return false;
    return canPrewarm(model.bytes, os.freemem(), previous.idle - start.idle, previous.busy - start.busy,
      (win.ticks() - input[1]) >>> 0, power[0] === 1 && !power[3]);
  };
}

export function canPrewarm(bytes: number, free: number, idle: number, busy: number, quietFor: number, onAc: boolean) {
  return onAc && quietFor >= quietMs && idle > busy && free >= bytes * 2;
}

/** Keep a handle to the child for I/O scheduling rather than reopening a PID on every poll. */
export function loadingPriority(pid: number | undefined) {
  const win = pid ? api() : null;
  const handle = win?.open(0x0200, 0, pid); // PROCESS_SET_INFORMATION
  let previous: number | undefined;
  function apply(cpu: number, io: number) {
    if (!pid || previous === io) return;
    previous = io;
    try { os.setPriority(pid, cpu); } catch { /* child already exited */ }
    // ProcessIoPriority (33) takes an IO_PRIORITY_HINT: VeryLow, Low, Normal.
    if (handle) win!.setInfo(handle, 33, new Uint32Array([io]), 4);
  }
  return {
    update(quiet: boolean) {
      apply(quiet ? os.constants.priority.PRIORITY_BELOW_NORMAL : os.constants.priority.PRIORITY_LOW, quiet ? 1 : 0);
    },
    finish(active: boolean) {
      apply(active ? os.constants.priority.PRIORITY_NORMAL : os.constants.priority.PRIORITY_BELOW_NORMAL, 2);
    },
    close() { if (handle) win!.close(handle); },
  };
}
