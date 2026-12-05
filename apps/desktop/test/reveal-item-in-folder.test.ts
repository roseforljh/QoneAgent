import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installElectronMock } from "./helpers/electron-mock";

installElectronMock();

const { revealPathInFolder } = await import("../electron/ipc-handlers");

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qone-reveal-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("existing file calls showItemInFolder with resolved path", async () => {
  const dir = makeTempDir();
  const file = path.join(dir, "report.csv");
  fs.writeFileSync(file, "a,b\n1,2\n");
  const shown: string[] = [];
  const opened: string[] = [];

  await revealPathInFolder(file, {
    showItemInFolder: (p) => shown.push(p),
    openPath: async (p) => { opened.push(p); return ""; },
  });

  expect(shown).toEqual([path.resolve(file)]);
  expect(opened).toEqual([]);
});

test("renamed or deleted file falls back to opening its containing directory", async () => {
  const dir = makeTempDir();
  const oldFile = path.join(dir, "old-name.csv");
  const newFile = path.join(dir, "new-name.csv");
  fs.writeFileSync(newFile, "a,b\n1,2\n");
  const shown: string[] = [];
  const opened: string[] = [];

  await revealPathInFolder(oldFile, {
    showItemInFolder: (p) => shown.push(p),
    openPath: async (p) => { opened.push(p); return ""; },
  });

  expect(shown).toEqual([]);
  expect(opened).toEqual([path.resolve(dir)]);
});

test("missing nested directory walks up to the nearest existing ancestor directory", async () => {
  const dir = makeTempDir();
  const missingFile = path.join(dir, "removed-sub", "nested", "old.csv");
  const opened: string[] = [];

  await revealPathInFolder(missingFile, {
    showItemInFolder: () => { throw new Error("should not call showItemInFolder"); },
    openPath: async (p) => { opened.push(p); return ""; },
  });

  expect(opened).toEqual([path.resolve(dir)]);
});

test("openPath failure is surfaced as an error", async () => {
  const dir = makeTempDir();
  const missingFile = path.join(dir, "renamed.csv");

  await expect(revealPathInFolder(missingFile, {
    showItemInFolder: () => {},
    openPath: async () => "Failed to open folder",
  })).rejects.toThrow("Failed to open folder");
});
