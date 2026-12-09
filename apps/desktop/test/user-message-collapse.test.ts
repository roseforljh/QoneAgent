import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { USER_MESSAGE_COLLAPSED_LINES, userMessageNeedsCollapse } from "../src/components/assistant-ui/user-message";

test("only text taller than the Codex line budget collapses", () => {
  const line = 21;
  expect(userMessageNeedsCollapse(line * USER_MESSAGE_COLLAPSED_LINES, line)).toBe(false);
  expect(userMessageNeedsCollapse(line * USER_MESSAGE_COLLAPSED_LINES + 1, line)).toBe(false);
  expect(userMessageNeedsCollapse(line * (USER_MESSAGE_COLLAPSED_LINES + 1), line)).toBe(true);
  // A hidden/unmeasured box reports no usable line height and must stay open.
  expect(userMessageNeedsCollapse(5000, 0)).toBe(false);
  expect(userMessageNeedsCollapse(5000, 21, 3)).toBe(true);
});

test("折叠态气泡消除底部内边距并将切换按钮居中叠放在渐隐区域", () => {
  const css = readFileSync(new URL("../src/desktop-overrides.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.q-user-message-bubble-collapsed\s*\{[^}]*padding-bottom:\s*0;/);
  expect(css).toMatch(/\.q-user-message-toggle-bar\s*\{[^}]*justify-content:\s*center;/);
  expect(css).toMatch(/\.q-user-message-toggle-bar-collapsed\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*0;/);
});