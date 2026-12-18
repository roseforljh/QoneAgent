import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AntigravityAccountInfo, AntigravityQuotaInfo } from "@qone/protocol";

/** agy's keyring entry (go-keyring service `gemini`, user `antigravity`) and its file mirror. */
const AGY_TARGET = "gemini:antigravity";
const AGY_USER = "antigravity";
const ACCOUNTS_PREF_KEY = "antigravity.accounts";
const cliTokenFile = (home: string) => path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function idTokenEmail(idToken: unknown): string {
  if (typeof idToken !== "string") return "";
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : "";
  } catch {
    return "";
  }
}

/**
 * Identifies the Google account a newly started agy would sign in with. agy loads its credential
 * once per process, so switching accounts outside Qone (Cockpit Tools, agy-auth rewrite the keyring
 * and its file mirrors) leaves running ACP processes on the old account. Only the email claims of
 * agy's file mirrors are read; tokens are never used or stored.
 */
export async function readAntigravityAccountKey(home: string = os.homedir()): Promise<string> {
  const [cli, desktop] = await Promise.all([
    readJson(cliTokenFile(home)),
    readJson(path.join(home, ".gemini", "jetski-standalone-oauth-token")),
  ]);
  const cliEmail = typeof cli?.id_token_email === "string" ? cli.id_token_email : "";
  return `${cliEmail}|${idTokenEmail(desktop?.id_token)}`;
}

/** Email inside an agy credential document (`{"token":{...},"id_token_email":"..."}`). */
export function credentialEmail(blob: string | undefined): string | undefined {
  if (!blob) return undefined;
  try {
    const email = (JSON.parse(blob) as { id_token_email?: unknown }).id_token_email;
    return typeof email === "string" && email.includes("@") ? email : undefined;
  } catch {
    return undefined;
  }
}

type CredentialOp =
  | { op: "read"; target: string }
  | { op: "write"; target: string; user: string; blob: string }
  | { op: "delete"; target: string };

// Windows Credential Manager through advapi32; secrets travel over stdin, never on the command line.
const CREDENTIAL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class QoneCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string target) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) return null;
    try { var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); var b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length); return Convert.ToBase64String(b); }
    finally { CredFree(p); }
  }
  public static void Write(string target, string user, string b64) {
    var b = Convert.FromBase64String(b64); var c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2; c.CredentialBlobSize = b.Length; c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try { Marshal.Copy(b, 0, c.CredentialBlob, b.Length); if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static void Delete(string target) { if (!CredDeleteW(target, 1, 0) && Marshal.GetLastWin32Error() != 1168) throw new System.ComponentModel.Win32Exception(); }
}
"@
$results = @()
$ops = [Console]::In.ReadToEnd() | ConvertFrom-Json
foreach ($item in $ops) {
  if ($item.op -eq 'read') { $results += ,([QoneCred]::Read($item.target)) }
  elseif ($item.op -eq 'write') { [QoneCred]::Write($item.target, $item.user, $item.blob); $results += ,$null }
  else { [QoneCred]::Delete($item.target); $results += ,$null }
}
ConvertTo-Json -InputObject @($results) -Compress
`;

export async function runCredentialOps(ops: CredentialOp[]): Promise<Array<string | undefined>> {
  if (process.platform !== "win32") throw new Error("Saving multiple Antigravity accounts is only supported on Windows");
  const payload = JSON.stringify(ops.map((item) => item.op === "write" ? { ...item, blob: Buffer.from(item.blob, "utf8").toString("base64") } : item));
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-EncodedCommand", Buffer.from(CREDENTIAL_SCRIPT, "utf16le").toString("base64"),
    ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(out) : reject(new Error(`Windows Credential Manager failed: ${err.trim() || `exit ${code}`}`)));
    child.stdin.end(payload);
  });
  const values = JSON.parse(stdout.trim() || "[]") as Array<string | null>;
  return values.map((value) => value ? Buffer.from(value, "base64").toString("utf8") : undefined);
}

interface AccountsPrefs {
  get<T>(key: string): T | null | undefined;
  set(key: string, value: unknown): void;
}

/**
 * Saved Google accounts for manual one-click switching. Each account's agy credential is kept in
 * Windows Credential Manager and handed back only to agy's own keyring entry and file mirror; Qone
 * only uses the new access token to check verification with Google. No credentials go into preferences.
 */
export class AntigravityAccounts {
  constructor(
    private readonly prefs: AccountsPrefs,
    private readonly home: string = os.homedir(),
    private readonly targets: { agy: string; savedPrefix: string } = { agy: AGY_TARGET, savedPrefix: "qone-antigravity:" },
  ) {}

  private savedTarget(email: string): string {
    return `${this.targets.savedPrefix}${email}`;
  }

  list(): AntigravityAccountInfo[] {
    const saved = this.prefs.get<AntigravityAccountInfo[]>(ACCOUNTS_PREF_KEY);
    return Array.isArray(saved) ? saved.filter((item) => item && typeof item.email === "string") : [];
  }

  private saveList(accounts: AntigravityAccountInfo[]): void {
    this.prefs.set(ACCOUNTS_PREF_KEY, accounts);
  }

  private upsert(email: string, patch: Partial<AntigravityAccountInfo>): void {
    const accounts = this.list();
    const index = accounts.findIndex((item) => item.email === email);
    if (index >= 0) accounts[index] = { ...accounts[index]!, ...patch, email };
    else accounts.push({ addedAt: Date.now(), ...patch, email });
    this.saveList(accounts);
  }

  /** Keep an existing unified session on its own official login flow. */
  usesConsumerSlot(): boolean {
    return process.platform === "win32" && !existsSync(path.join(this.home, ".gemini", "antigravity-unified-session"));
  }

  /** The credential agy signs in with now, or undefined when signed out. */
  async readActive(): Promise<string | undefined> {
    const [blob] = await runCredentialOps([{ op: "read", target: this.targets.agy }]);
    return blob;
  }

  /** File fallback is only relevant immediately after a new login, never to revive a logged-out account. */
  async readLoginMirror(): Promise<string | undefined> {
    const mirror = await readJson(cliTokenFile(this.home));
    return mirror?.token ? JSON.stringify(mirror) : undefined;
  }

  /** Saves the given active credential under its email so it can be switched back to. Returns that email. */
  async remember(blob: string | undefined, planTier?: string): Promise<string | undefined> {
    const email = credentialEmail(blob);
    if (!blob || !email) return undefined;
    await runCredentialOps([{ op: "write", target: this.savedTarget(email), user: email, blob }]);
    await this.writeCliMirror(blob);
    this.upsert(email, planTier ? { planTier } : {});
    return email;
  }

  /** Clears agy's local sign-in without revoking it, so saved accounts stay valid. */
  async clearActive(): Promise<void> {
    await runCredentialOps([{ op: "delete", target: this.targets.agy }]);
    await rm(cliTokenFile(this.home), { force: true });
  }

  /** Restores a credential captured by readActive, e.g. after a cancelled sign-in. */
  async restoreActive(blob: string): Promise<void> {
    await runCredentialOps([{ op: "write", target: this.targets.agy, user: AGY_USER, blob }]);
    await this.writeCliMirror(blob);
  }

  /** Makes a saved account agy's active sign-in, first refreshing the outgoing account's saved credential. */
  async activate(email: string): Promise<void> {
    const [target, current] = await runCredentialOps([
      { op: "read", target: this.savedTarget(email) },
      { op: "read", target: this.targets.agy },
    ]);
    if (!target) {
      this.saveList(this.list().filter((item) => item.email !== email));
      throw new Error(`No saved sign-in for ${email}; add the account again`);
    }
    const currentEmail = credentialEmail(current);
    await runCredentialOps([
      ...(current && currentEmail && currentEmail !== email ? [{ op: "write" as const, target: this.savedTarget(currentEmail), user: currentEmail, blob: current }] : []),
      { op: "write", target: this.targets.agy, user: AGY_USER, blob: target },
    ]);
    await this.writeCliMirror(target);
    if (current && currentEmail && currentEmail !== email) this.upsert(currentEmail, {});
  }

  async remove(email: string): Promise<void> {
    await runCredentialOps([{ op: "delete", target: this.savedTarget(email) }]);
    this.saveList(this.list().filter((item) => item.email !== email));
  }

  recordQuota(email: string, quota: AntigravityQuotaInfo): boolean {
    if (!quota.buckets.length || !this.list().some((item) => item.email === email)) return false;
    this.upsert(email, { quota: { buckets: quota.buckets, fetchedAt: quota.fetchedAt } });
    return true;
  }

  recordPlanTier(email: string, planTier: string): void {
    if (this.list().some((item) => item.email === email && item.planTier !== planTier)) this.upsert(email, { planTier });
  }

  private async writeCliMirror(blob: string): Promise<void> {
    const file = cliTokenFile(this.home);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, blob, { encoding: "utf8", mode: 0o600 });
  }
}
