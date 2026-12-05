import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openLedger } from "@kizuki/core/testing";
import { recordedPage } from "../../core/test/helpers/recorded-page";
import { createHelpers } from "./helpers";

setDefaultTimeout(30_000);
const h = createHelpers();
afterEach(h.cleanup);

describe("kizuki history CLI", () => {
  test("help and usage validation cover all subcommands without touching a vault", () => {
    const env = h.isolatedEnv();
    const help = h.runCli(env, "history", "--help", "--json");
    expect(help.exitCode, help.stderr).toBe(0);
    const body = JSON.parse(help.stdout) as {
      schema: string;
      data: { name: string; options: string[]; flags: string[] };
    };
    expect(body.schema).toBe("kizuki.cli.help/v1");
    expect(body.data.name).toBe("history");
    expect(body.data.options).toEqual(["--limit", "--branch", "--since", "--until", "--name", "--message"]);
    expect(body.data.flags).toEqual(["--json", "--dry-run", "--apply"]);

    for (const sub of ["log", "snapshot", "diff", "revert"] as const) {
      const subHelp = h.runCli(env, "help", "history", sub);
      expect(subHelp.exitCode, subHelp.stderr).toBe(0);
      expect(subHelp.stdout).toContain(`usage: kizuki history`);
    }

    for (const bad of [
      ["history", "unknown-action"],
      ["history", "log", "--limit", "0"],
      ["history", "log", "--since", "not-a-date"],
      ["history", "diff", "only-one-ref"],
      ["history", "revert"],
      ["history", "revert", "v1", "--dry-run", "--apply"],
      ["history", "snapshot", "--limit", "5"],
    ]) {
      const res = h.runCli(env, ...bad);
      expect(res.exitCode, bad.join(" ")).toBe(2);
      expect(res.stdout).toBe("");
    }
  });

  test("snapshot, log, diff, dry-run revert, and --apply revert work end-to-end", async () => {
    const f = h.tempVault();
    const dbPath = join(f.vault, ".kizuki", "kizuki.db");

    // 1. Create initial snapshot on empty vault
    const s1 = h.runCli(f.env, "history", "snapshot", "--name", "v1", "--message", "baseline", "--json");
    expect(s1.exitCode, s1.stderr).toBe(0);
    const snap1 = JSON.parse(s1.stdout) as {
      schema: string;
      status: string;
      data: { action: string; snapshot: { snapshot_id: string; name: string; branch: string; page_count: number } };
    };
    expect(snap1.schema).toBe("kizuki.cli.history/v1");
    expect(snap1.status).toBe("ok");
    expect(snap1.data.action).toBe("snapshot");
    expect(snap1.data.snapshot.name).toBe("v1");
    expect(snap1.data.snapshot.branch).toBe("main");
    expect(snap1.data.snapshot.page_count).toBe(0);

    // Duplicate snapshot name fails cleanly with exit 1
    const dup = h.runCli(f.env, "history", "snapshot", "--name", "v1");
    expect(dup.exitCode).toBe(1);
    expect(dup.stderr).toContain("already exists");

    // 2. Write two receipted canon pages after v1
    const db = openLedger(dbPath);
    let receiptA: string;
    let receiptB: string;
    try {
      const a = await recordedPage(
        db,
        f.vault,
        "facts/kettle.md",
        { id: "fact:kettle", title: "Kettle", type: "fact", status: "active", sensitivity: "public", taint: "clean" },
        "The kettle boils at 100C.",
      );
      const b = await recordedPage(
        db,
        f.vault,
        "facts/orchard.md",
        { id: "fact:orchard", title: "Orchard", type: "fact", status: "active", sensitivity: "public", taint: "clean" },
        "The orchard opens at sunrise.",
      );
      receiptA = a.receipt.receipt_id;
      receiptB = b.receipt.receipt_id;
    } finally {
      db.close();
    }

    // 3. Create second snapshot and check log
    const s2 = h.runCli(f.env, "history", "snapshot", "--name", "v2", "--message", "after two notes");
    expect(s2.exitCode, s2.stderr).toBe(0);
    expect(s2.stdout).toContain("name=v2");
    expect(s2.stdout).toContain("pages=2");

    const logJson = h.runCli(f.env, "history", "log", "--limit", "10", "--branch", "main", "--json");
    expect(logJson.exitCode, logJson.stderr).toBe(0);
    const logged = JSON.parse(logJson.stdout) as {
      data: { action: string; entries: { kind: string; id: string; name?: string | null }[] };
    };
    expect(logged.data.action).toBe("log");
    expect(logged.data.entries.some((e) => e.kind === "snapshot" && e.name === "v1")).toBe(true);
    expect(logged.data.entries.some((e) => e.kind === "snapshot" && e.name === "v2")).toBe(true);
    expect(logged.data.entries.some((e) => e.kind === "receipt" && e.id === receiptA)).toBe(true);
    expect(logged.data.entries.some((e) => e.kind === "receipt" && e.id === receiptB)).toBe(true);

    // Default verb `kizuki history` (without explicit `log`) prints human log
    const logText = h.runCli(f.env, "history", "--limit", "10");
    expect(logText.exitCode, logText.stderr).toBe(0);
    expect(logText.stdout).toContain("snapshot ");
    expect(logText.stdout).toContain("receipt ");
    expect(logText.stdout).toContain("facts/kettle.md");

    // 4. Diff v1 -> v2 (JSON + text)
    const diffJson = h.runCli(f.env, "history", "diff", "v1", "v2", "--json");
    expect(diffJson.exitCode, diffJson.stderr).toBe(0);
    const diffData = JSON.parse(diffJson.stdout) as {
      data: { diff: { direction: string; added_pages: { page_path: string }[]; summary: string } };
    };
    expect(diffData.data.diff.direction).toBe("forward");
    expect(diffData.data.diff.added_pages.map((p) => p.page_path).sort()).toEqual([
      "facts/kettle.md",
      "facts/orchard.md",
    ]);

    const diffText = h.runCli(f.env, "history", "diff", "v1", "HEAD");
    expect(diffText.exitCode, diffText.stderr).toBe(0);
    expect(diffText.stdout).toContain("+ page facts/kettle.md");
    expect(diffText.stdout).toContain("+ page facts/orchard.md");

    // 5. Revert defaults to dry-run and does NOT mutate disk
    const dry = h.runCli(f.env, "history", "revert", "v1", "--json");
    expect(dry.exitCode, dry.stderr).toBe(0);
    const dryBody = JSON.parse(dry.stdout) as {
      data: { dry_run: boolean; count: number; planned: { receipt_id: string }[] };
    };
    expect(dryBody.data.dry_run).toBe(true);
    expect(dryBody.data.count).toBe(2);
    expect(dryBody.data.planned.map((p) => p.receipt_id)).toEqual([receiptB, receiptA]);
    expect(existsSync(join(f.vault, "facts/kettle.md"))).toBe(true);
    expect(existsSync(join(f.vault, "facts/orchard.md"))).toBe(true);

    // 6. Explicit --apply executes atomic batch revert and removes both created pages
    const applied = h.runCli(f.env, "history", "revert", "v1", "--apply", "--json");
    expect(applied.exitCode, applied.stderr).toBe(0);
    const appliedBody = JSON.parse(applied.stdout) as {
      status: string;
      data: { dry_run: boolean; count: number; reverted: { reverts: string }[] };
    };
    expect(appliedBody.status).toBe("ok");
    expect(appliedBody.data.dry_run).toBe(false);
    expect(appliedBody.data.count).toBe(2);
    expect(appliedBody.data.reverted.map((r) => r.reverts)).toEqual([receiptB, receiptA]);
    expect(existsSync(join(f.vault, "facts/kettle.md"))).toBe(false);
    expect(existsSync(join(f.vault, "facts/orchard.md"))).toBe(false);

    // 7. Re-reverting an already-reverted receipt ID refuses cleanly with exit 1
    const again = h.runCli(f.env, "history", "revert", receiptA, "--apply");
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain("already reverted");

    // 8. Unknown ref fails cleanly with exit 1
    const missing = h.runCli(f.env, "history", "diff", "nonexistent-ref", "HEAD");
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("not found");

    // 9. Modifying an existing page and reverting by explicit receipt ID restores prior bytes
    const db2 = openLedger(dbPath);
    let r1: string;
    let r2: string;
    try {
      r1 = (await recordedPage(
        db2,
        f.vault,
        "facts/tea.md",
        { id: "fact:tea", title: "Tea", type: "fact", status: "active", sensitivity: "public", taint: "clean" },
        "Version one body.",
      )).receipt.receipt_id;
      r2 = (await recordedPage(
        db2,
        f.vault,
        "facts/tea.md",
        { id: "fact:tea", title: "Tea", type: "fact", status: "active", sensitivity: "public", taint: "clean" },
        "Version two body.",
      )).receipt.receipt_id;
    } finally {
      db2.close();
    }
    expect(readFileSync(join(f.vault, "facts/tea.md"), "utf8")).toContain("Version two body.");
    const revSingle = h.runCli(f.env, "history", "revert", r2, "--apply");
    expect(revSingle.exitCode, revSingle.stderr).toBe(0);
    expect(revSingle.stdout).toContain(`reverts=${r2}`);
    expect(readFileSync(join(f.vault, "facts/tea.md"), "utf8")).toContain("Version one body.");
    expect(r1).toBeTruthy();
  });
});
