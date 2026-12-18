import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SettingsRepo } from "@qone/database";
import { MemoryStore } from "../src/memory/memory-store";
import { buildExperienceInput, contrastPairs, parseExperience, reflectExperience, type ExperienceEntry, type TrajectoryCall } from "../src/memory/memory-experience";

const temp = mkdtempSync(path.join(os.tmpdir(), "qone-experience-evidence-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const NOW = 100 * 24 * 60 * 60_000;
const result = (text: string, exitCode?: number) => JSON.stringify({ content: [{ type: "text", text }], ...(exitCode !== undefined && { structuredContent: { exit_code: exitCode } }) });
const command = (tool: string, status: string, cmd: string, output = "ok", exitCode?: number): TrajectoryCall =>
  ({ tool, status, args: JSON.stringify({ command: cmd }), result: result(output, exitCode) });

const SHOP = "Failed to restart shop.service: Unit shop.service not found.";
const MISSING = "ls: cannot access '/opt/shop/conf': No such file or directory";
const trajectory: TrajectoryCall[] = [
  command("powershell", "failed", "systemctl restart shop", SHOP, 5),
  command("powershell", "success", "systemctl restart shop-web"),
  command("powershell", "failed", "ls /opt/shop/conf", MISSING, 2),
  command("powershell", "success", "ls /etc/shop"),
];
const ITEM = { id: "s1", title: "Shop", workspaceName: "Shop" };
const OLD_SKILL = "In this workspace the systemd unit is `shop-web`, not `shop`: run `systemctl restart shop-web`. Configuration lives in /etc/shop, not /opt/shop/conf.";
const oldEntry: ExperienceEntry = {
  slug: "shop-service-ops", workspaceId: "w1", description: "When restarting the shop service in this workspace",
  skill: OLD_SKILL, lesson: "The unit and config paths differ from the product name.",
  evidence: ["Unit shop.service not found", "systemctl restart shop-web"], confidence: "high",
  sourceIds: ["s0"], createdAt: NOW - 10, updatedAt: NOW - 10,
};
const entry = (overrides: Partial<ExperienceEntry> & { slug: string }): ExperienceEntry => ({
  workspaceId: "w1", description: `When doing ${overrides.slug}`, skill: `Steps for ${overrides.slug}, verified once in this workspace.`,
  lesson: "A lesson.", evidence: [`evidence for ${overrides.slug}`], sourceIds: ["s0"], createdAt: NOW, updatedAt: NOW, ...overrides,
});
const reply = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  action: "add", slug: "shop-service-ops", description: "When restarting the shop service in this workspace",
  skill: OLD_SKILL, lesson: "The unit and config paths differ from the product name.",
  evidence: ["Unit shop.service not found", "systemctl restart shop-web"], confidence: "high", ...overrides,
});

function repo() {
  const values = new Map<string, unknown>();
  return { get: (key: string) => structuredClone(values.get(key)), set: (key: string, value: unknown) => values.set(key, value),
    transaction: <T>(write: () => T) => write() } as unknown as SettingsRepo;
}

describe("contrast evidence: one object, one correction", () => {
  test("an unrelated success of the same tool is not a correction", () => {
    expect(contrastPairs([
      command("powershell", "failed", "ls /opt/shop/conf", MISSING, 2),
      command("powershell", "success", "git status"),
    ])).toEqual([]);
    // Two different commands that happen to share a word are not a correction either.
    expect(contrastPairs([
      command("powershell", "failed", "ls /opt/shop/conf", MISSING, 2),
      command("powershell", "success", "systemctl restart shop-web"),
    ])).toEqual([]);
    // Sharing only the binary says nothing about the object: `git commit` then `git status` is not a fix.
    expect(contrastPairs([
      command("powershell", "failed", "git commit -m wip", "nothing to commit", 1),
      command("powershell", "success", "git status"),
    ])).toEqual([]);
  });

  test("an operation from a new turn or an unrelated test target does not rescue an earlier failure", () => {
    expect(contrastPairs([{ ...trajectory[0]!, runId: "a" }, { ...trajectory[1]!, runId: "b" }])).toEqual([]);
    expect(contrastPairs([command("powershell", "failed", "bun test billing.ts", "failed", 1),
      command("powershell", "success", "bun test composer.ts")])).toEqual([]);
  });

  test("a related success later in the tool's sequence still pairs", () => {
    const [pair, ...rest] = contrastPairs([
      command("powershell", "failed", "ls /opt/shop/conf", MISSING, 2),
      command("powershell", "success", "git status"),
      command("powershell", "success", "ls /etc/shop"),
    ]);
    expect(rest).toEqual([]);
    expect(pair).toMatchObject({ tool: "powershell", reason: "missing-path", succeeded: "command: ls /etc/shop" });
  });

  test("several failures fixed by one success count once and keep the closest attempt", () => {
    const pairs = contrastPairs([
      command("powershell", "failed", 'psql -c "SELECT country"', 'ERROR:  column "country" does not exist', 1),
      command("powershell", "failed", 'psql -c "SELECT country_name"', 'ERROR:  column "country_name" does not exist', 1),
      command("powershell", "success", 'psql -c "SELECT p.country"'),
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.reason).toBe("db-column");
    expect(pairs[0]!.failed).toContain("country_name");
    expect(pairs[0]!.succeeded).toContain("p.country");
  });

  test("legacySkip skips pairs at the older matcher's positions, for cursor migration", () => {
    expect(contrastPairs(trajectory).map((pair) => pair.succeeded)).toEqual(["command: systemctl restart shop-web", "command: ls /etc/shop"]);
    expect(contrastPairs(trajectory, 1).map((pair) => pair.succeeded)).toEqual(["command: ls /etc/shop"]);
    expect(contrastPairs(trajectory, 2)).toEqual([]);
    // A legacy pair the stricter matcher drops still holds its position, so a stored cursor does not shift.
    const dropped = [
      command("powershell", "failed", "ls /opt/shop/conf", MISSING, 2),
      command("powershell", "success", "git status"),
      command("powershell", "failed", "systemctl restart shop", SHOP, 5),
      command("powershell", "success", "systemctl restart shop-web"),
    ];
    expect(contrastPairs(dropped)).toHaveLength(1);
    expect(contrastPairs(dropped, 1)).toEqual(contrastPairs(dropped));
  });
});

describe("reflection input: full body only for entries the conversation matches", () => {
  const pairs = contrastPairs(trajectory);
  const lines = [{ role: "user", content: "restart the shop service and show me its config" }];
  const request = buildExperienceInput(pairs, 0, ITEM, lines, "Restarted the shop service.", [
    oldEntry,
    entry({ slug: "desktop-row-limit", description: "When editing large desktop files", skill: "Split desktop components before they pass 1000 lines." }),
  ])!;

  test("matched entries carry body and evidence; the rest are catalog only", () => {
    expect(request.input).toContain("### Entries you may refine");
    expect(request.input).toContain(`#### shop-service-ops`);
    expect(request.input).toContain(OLD_SKILL);
    expect(request.input).toContain("- Unit shop.service not found");
    expect(request.input).toContain("### Catalog only");
    expect(request.input).toContain("- desktop-row-limit: When editing large desktop files");
    expect(request.input).not.toContain("Split desktop components before they pass 1000 lines.");
    // Quotes are grounded against the material, which holds only this conversation.
    expect(request.material).toContain("## Contrasts");
    expect(request.material).not.toContain(OLD_SKILL);
    expect(request.material).not.toContain("- desktop-row-limit");
  });

  test("both lists are bounded so an archived library cannot grow the request", () => {
    const archive = Array.from({ length: 24 }, (_, index) => entry({
      slug: `archived-lesson-${index}`, description: `Old note number ${index}`, skill: `Unrelated guidance ${index}.`,
      evidence: [`saw this ${index} times`], updatedAt: NOW - index,
    }));
    const relevant = Array.from({ length: 5 }, (_, index) => entry({
      slug: `shop-restart-${index}`, description: `When restarting the shop service, variant ${index}`, skill: `Restart the shop service with systemctl variant ${index}.`,
      evidence: [`unit shop variant ${index}`], updatedAt: NOW - index,
    }));
    const input = buildExperienceInput(pairs, 0, ITEM, lines, "Restarted the shop service.", [...relevant, ...archive])!.input;
    expect(input.match(/^#### /gmu)).toHaveLength(3);
    const catalog = input.split("\n").filter((line) => /^- [a-z0-9-]+: /u.test(line));
    expect(catalog).toHaveLength(8);
    expect(input).toContain(`${relevant.length + archive.length - 3 - catalog.length} more entries in this workspace are not listed`);
  });

  test("too few new contrasts means no request at all", () => {
    expect(buildExperienceInput(pairs, 0, ITEM, lines, "Summary.", [])).toBeDefined();
    expect(buildExperienceInput(pairs, 1, ITEM, lines, "Summary.", [])).toBeUndefined();
  });
});

describe("reflection validation: real evidence, merged refine", () => {
  const pairs = contrastPairs(trajectory);
  const material = buildExperienceInput(pairs, 0, ITEM, [{ role: "user", content: "restart the shop service and show me its config" }], "Restarted the shop service.", [])!.material;

  test("a quote the user typed is not evidence of a failed-then-fixed attempt", () => {
    expect(() => parseExperience(reply({ evidence: ["restart the shop service"] }), material, [])).toThrow("not evidence on their own");
    expect(() => parseExperience(reply({ evidence: ["systemctl restart shop-web"] }), material, [])).toThrow("failed attempt");
    expect(parseExperience(reply(), material, [])).toMatchObject({ action: "add", slug: "shop-service-ops" });
  });

  test("a failure and unrelated success cannot be spliced, and catalog-only entries cannot be overwritten", () => {
    expect(() => parseExperience(reply({ evidence: ["Unit shop.service not found", "ls /etc/shop"] }), pairs, [])).toThrow("failed attempt");
    expect(() => parseExperience(reply({ action: "refine" }), pairs, [oldEntry], new Set())).toThrow("not supplied");
  });

  test("refine must merge the old body instead of replacing it", () => {
    const rewrite = reply({
      action: "refine", slug: "shop-service-ops",
      skill: "Always use qone-ctl restart after editing /srv/conf files, then verify the port with ss -ltnp and curl the health endpoint.",
    });
    expect(() => parseExperience(rewrite, material, [oldEntry])).toThrow("merge what it already establishes");
    const merged = reply({
      action: "refine", slug: "shop-service-ops",
      skill: "In this workspace the systemd unit is `shop-web`, not `shop`: run `systemctl restart shop-web`; `systemctl restart shop` fails with \"Unit shop.service not found\". Configuration lives in /etc/shop, not /opt/shop/conf: `ls /opt/shop/conf` reports no such file or directory.",
    });
    expect(parseExperience(merged, material, [oldEntry])).toMatchObject({ action: "refine", slug: "shop-service-ops" });
    // Callers that pass slugs only have no body to merge; the slug check alone still applies.
    expect(parseExperience(rewrite, material, ["shop-service-ops"])).toMatchObject({ action: "refine", slug: "shop-service-ops" });
  });

  test("reflectExperience hands the full entries to the validator and retries a rewrite once", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    store.setExperiences([oldEntry]);
    const requests: string[] = [];
    const replies = [
      reply({
        action: "refine", slug: "shop-service-ops",
        skill: "Always use qone-ctl restart after editing /srv/conf files, then verify the port with ss -ltnp and curl the health endpoint.",
      }),
      '{"action":"keep","reason":"nothing new"}',
    ];
    const call = async (_system: string, user: string) => { requests.push(user); return replies.shift()!; };
    const outcome = await reflectExperience(call, store, { root: path.join(temp, "reflect"), trajectory: () => trajectory }, store.settings().version,
      { id: "s1", title: "Shop", workspaceId: "w1" }, [{ role: "user", content: "restart the shop service" }], "Restarted the shop service.", NOW);
    expect(outcome).toBe("kept");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain(OLD_SKILL);
    expect(requests[1]).toContain("# YOUR PREVIOUS REPLY WAS REJECTED");
    expect(store.experiences()).toEqual([oldEntry]);
    expect(store.experienceCursor()).toEqual({ s1: { legacy: 0, reviewed: 2 } });
  });
});
