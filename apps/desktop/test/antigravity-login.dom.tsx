import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { AntigravityStatusInfo, RuntimeCommand } from "@qone/protocol";

const dom = new JSDOM("<body><main></main></body>", { url: "https://qone.local", pretendToBeVisual: true });
const win = dom.window;
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "CustomEvent", "MutationObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : win[key] });
}
let copied = "";
Object.defineProperty(navigator, "clipboard", { value: { writeText: async (value: string) => { copied = value; } } });
const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { AntigravitySection } = await import("../src/components/settings/AntigravitySection");
const { dispatchAntigravityProgress, dispatchAntigravityQuota, dispatchAntigravityStatus } = await import("../src/lib/antigravity");
const { getConfirmationRequest, resolveConfirmation } = await import("../src/lib/confirm-action");
const { translateCurrent: t } = await import("../src/localization");
const status: AntigravityStatusInfo = { installed: true, authenticated: true, updateAvailable: false, authMethods: [], models: [], config: { enabled: true, sandbox: false }, lastCheckedAt: 1 };
const buckets = ["Gemini Models", "Claude and GPT models"].flatMap((label) =>
  ["5h", "weekly"].map((windowLabel) => ({ id: `${label}-${windowLabel}`, label, windowLabel, remainingFraction: 0.5 })));
status.email = "active@example.com";
status.accounts = ["other@example.com", status.email].map((email) => ({ email, addedAt: 1, quota: { buckets, fetchedAt: 1000 } }));
const sent: RuntimeCommand[] = [];
useStore.setState({ send: async (command) => {
  sent.push(command);
  if (command.type === "antigravity.status" || command.type === "antigravity.login.cancel") dispatchAntigravityStatus({ requestId: command.requestId, status });
  return true;
} });
const root = createRoot(document.querySelector("main")!);
const click = (label: string) => act(async () => [...document.querySelectorAll("button")].find((item) => item.textContent === label)!.click());
try {
  await act(async () => root.render(<AntigravitySection />));
  await act(async () => document.querySelector<HTMLElement>(".settings-provider-card")!.click());
  const cards = document.querySelectorAll(".antigravity-account-item");
  assert.equal(cards.length, 2);
  assert.equal(cards[0].getAttribute("aria-label"), status.email);
  assert.ok(cards[0].classList.contains("is-active"));
  for (const card of cards) {
    assert.equal(card.querySelectorAll("tbody tr").length, 2);
    assert.equal(card.querySelectorAll('[role="progressbar"]').length, 4);
    assert.ok(card.querySelector("time"));
  }
  await click(t("antigravity.quotaRefresh"));
  const refresh = sent.at(-1)!;
  assert.equal(refresh.type, "antigravity.quota");
  assert.equal(refresh.force, true);
  assert.ok(document.querySelector(".antigravity-toolbar [aria-busy=true]:disabled"));
  const fresh = { available: true, email: status.email, buckets: buckets.map((item) => ({ ...item, remainingFraction: 0.72 })), fetchedAt: 2000 };
  await act(async () => dispatchAntigravityQuota({ requestId: refresh.requestId, quota: fresh }));
  assert.equal(cards[0].querySelectorAll('[aria-valuenow="72"]').length, 4);
  assert.equal(cards[1].querySelectorAll('[aria-valuenow="50"]').length, 4);
  assert.equal(cards[0].querySelector("time")?.dateTime, new Date(2000).toISOString());
  await click(t("antigravity.quotaRefresh"));
  await act(async () => dispatchAntigravityQuota({ requestId: sent.at(-1)!.requestId, quota: { ...fresh, available: false, buckets: [], error: "offline" } }));
  assert.equal(document.querySelector('[role="alert"]')?.textContent, "offline");
  assert.equal(cards[0].querySelectorAll('[aria-valuenow="72"]').length, 4);
  // Real agy /usage errors contain a complete verification URL, independently of OAuth sign-in.
  const accountUrl = `https://accounts.google.com/v3/signin/continue?plt=${"sample".repeat(75)}%2B1&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&authuser`;
  const eligibilityError = `Eligibility check failed: Verify your account to continue. Please verify your account in your browser to continue: ${accountUrl}`;
  const rejected = { ...fresh, available: false, buckets: [], error: eligibilityError };
  await click(t("antigravity.quotaRefresh"));
  await act(async () => dispatchAntigravityQuota({ requestId: sent.at(-1)!.requestId, quota: rejected }));
  assert.equal(document.querySelector('[role="alert"]'), null);
  await click(t("native.copyLink"));
  assert.equal(new URL(copied).searchParams.get("plt"), new URL(accountUrl).searchParams.get("plt"));
  assert.equal(new URL(copied).searchParams.get("authuser"), status.email);
  assert.ok(!JSON.stringify(win.localStorage).includes("signin/continue"));
  const count = sent.length;
  await click(t("common.cancel"));
  assert.equal(sent.length, count);
  assert.equal(document.querySelector(".nested-dialog"), null);
  await click(t("antigravity.verifyTitle"));
  await click(t("antigravity.verifyRefresh"));
  assert.equal(sent.at(-1)?.type, "antigravity.quota");
  assert.equal(sent.at(-1)?.force, true);
  const replacement = accountUrl.replace("sample", "updated");
  await act(async () => dispatchAntigravityQuota({ requestId: sent.at(-1)!.requestId, quota: { ...rejected, error: undefined, verificationUrl: replacement } }));
  assert.equal(document.querySelector<HTMLInputElement>(".nested-dialog input")?.value, replacement);
  assert.equal(cards[0].querySelectorAll('[aria-valuenow="72"]').length, 4);
  await click(t("antigravity.verifyRefresh"));
  await act(async () => dispatchAntigravityQuota({ requestId: sent.at(-1)!.requestId, quota: fresh }));
  assert.equal(document.querySelector(".nested-dialog"), null);
  assert.ok(!sent.some((cmd) => cmd.type === "antigravity.login"));
  await act(async () => dispatchAntigravityQuota({ quota: { ...rejected, email: "other@example.com" } }));
  assert.equal(document.querySelector(".nested-dialog"), null);
  await act(async () => dispatchAntigravityStatus({ status: { ...status, authenticated: false, authError: eligibilityError } }));
  assert.ok(!JSON.stringify(win.localStorage).includes("signin/continue"));
  await click(t("antigravity.verifyRefresh"));
  assert.equal(sent.at(-2)?.type, "antigravity.status");
  assert.equal(sent.at(-1)?.type, "antigravity.quota");
  await act(async () => dispatchAntigravityQuota({ requestId: sent.at(-1)!.requestId, quota: fresh }));
  assert.equal(document.querySelector(".nested-dialog"), null);
  assert.equal(cards[0].querySelector(".antigravity-account-remove"), null);
  await act(async () => cards[1].querySelector<HTMLButtonElement>(".antigravity-account-remove")!.click());
  assert.ok(getConfirmationRequest()?.message.includes("other@example.com"));
  await act(async () => resolveConfirmation(false));
  assert.ok(!sent.some((command) => command.type === "antigravity.account.switch" || command.type === "antigravity.account.remove"));
  await act(async () => dispatchAntigravityStatus({ status: { ...status, authenticated: false } }));
  await click(t("antigravity.refreshStatus"));
  const probe = sent.at(-2)!;
  assert.equal(probe.type, "antigravity.status");
  assert.equal(probe.force, true);
  assert.equal(sent.at(-1)?.type, "antigravity.quota");
  await act(async () => dispatchAntigravityQuota({ requestId: sent.at(-1)!.requestId, quota: fresh }));
  await click(t("antigravity.addAccount"));
  const requestId = sent.at(-1)!.requestId;
  assert.equal(sent.at(-1)?.type, "antigravity.login");
  const redirect = "https://antigravity.google/oauth-callback";
  const loginUrl = `https://accounts.google.com/o/oauth2/auth?state=mock&scope=a%20b&redirect_uri=${encodeURIComponent(redirect)}`;
  await act(async () => dispatchAntigravityProgress({ requestId, stage: "authenticating", loginUrl }));
  await click(t("native.copyLink"));
  assert.equal(copied, loginUrl);
  const input = document.querySelector<HTMLInputElement>('#antigravity-login input')!;
  const pasteAndSubmit = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await click(t("antigravity.finishLogin"));
  };
  for (const wrong of [redirect, loginUrl, `${redirect}?code=test&state=old`]) {
    await pasteAndSubmit(wrong);
    assert.equal(sent.at(-1)?.type, "antigravity.login");
    assert.ok(document.querySelector(".nested-dialog [role=alert]"));
    assert.equal(input.value, "");
  }
  await pasteAndSubmit("4%2Fmock-code");
  assert.deepEqual(sent.at(-1), { type: "antigravity.login.code", requestId, code: "4/mock-code" });
  const verificationUrl = "https://accounts.google.com/signin/continue?test=abc%2B1&step=2";
  await act(async () => {
    dispatchAntigravityProgress({ requestId, stage: "authenticating", verificationUrl });
    dispatchAntigravityStatus({ requestId, status });
  });
  assert.equal(document.querySelector("#antigravity-login"), null);
  assert.equal(document.querySelector<HTMLInputElement>(".nested-dialog input")?.value, verificationUrl);
  await click(t("native.copyLink"));
  assert.equal(copied, verificationUrl);
  assert.ok(!JSON.stringify(win.localStorage).includes("signin/continue"));
  await click(t("antigravity.verifyContinue"));
  const continued = sent.at(-1)!.requestId;
  assert.equal(sent.at(-1)?.type, "antigravity.login");
  assert.notEqual(continued, requestId);
  await act(async () => {
    dispatchAntigravityProgress({ requestId, stage: "authenticating", verificationUrl });
    dispatchAntigravityProgress({ requestId: continued, stage: "authenticating", loginUrl: loginUrl.replace("mock", "fresh") });
  });
  assert.equal(document.querySelector<HTMLInputElement>("#antigravity-login input")?.value, "");
  await click(t("native.copyLink"));
  assert.equal(copied, loginUrl.replace("mock", "fresh"));
  await act(async () => dispatchAntigravityProgress({ requestId: continued, stage: "authenticating", plans: ["1. Personal", "2. Team"] }));
  assert.equal(document.querySelectorAll(".nested-dialog input:checked").length, 0);
  assert.ok(document.querySelector(".nested-dialog button[type=submit]:disabled"));
  await act(async () => document.querySelectorAll<HTMLInputElement>(".nested-dialog input[type=radio]")[1]!.click());
  await click(t("antigravity.finishLogin"));
  assert.deepEqual(sent.at(-1), { type: "antigravity.login.plan", requestId: continued, index: 2 });
  await click(t("antigravity.cancelLogin"));
  assert.deepEqual(sent.at(-1), { type: "antigravity.login.cancel", requestId: continued });
  assert.equal(document.querySelector(".nested-dialog"), null);
  await click(t("antigravity.addAccount"));
  const retry = sent.at(-1)!.requestId;
  assert.notEqual(retry, requestId);
  await act(async () => document.querySelector<HTMLButtonElement>(".nested-dialog-close")!.click());
  assert.deepEqual(sent.at(-1), { type: "antigravity.login.cancel", requestId: retry });
  await click(t("antigravity.addAccount"));
  const interrupted = sent.at(-1)!.requestId;
  await act(async () => {
    dispatchAntigravityProgress({ requestId: interrupted, stage: "authenticating", verificationUrl });
    dispatchAntigravityStatus({ requestId: interrupted, status });
  });
  const beforeClose = sent.length;
  await click(t("antigravity.cancelLogin"));
  assert.equal(sent.length, beforeClose); // The CLI already exited before handing off verification.
  assert.equal(document.querySelector(".nested-dialog"), null);
  await act(async () => dispatchAntigravityProgress({ requestId: interrupted, stage: "authenticating", verificationUrl }));
  assert.equal(document.querySelector(".nested-dialog"), null);
  await click(t("antigravity.addAccount"));
  const pending = sent.at(-1)!.requestId;
  const challenge = { requestId: pending, stage: "authenticating" as const, verificationUrl, canRecheck: true };
  await act(async () => dispatchAntigravityProgress(challenge));
  await click(t("native.copyLink"));
  assert.equal(copied, verificationUrl);
  await click(t("antigravity.verifyContinue"));
  assert.deepEqual(sent.at(-1), { type: "antigravity.login.confirm", requestId: pending });
  await act(async () => dispatchAntigravityProgress(challenge));
  await click(t("antigravity.cancelLogin"));
  assert.deepEqual(sent.at(-1), { type: "antigravity.login.cancel", requestId: pending });
  assert.equal(document.querySelector(".nested-dialog"), null);
} finally {
  await act(async () => root.unmount());
  dom.window.close();
}
