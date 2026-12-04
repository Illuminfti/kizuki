import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { accept } from "@kizuki/core";
import { HISTORY_TREE_SCHEMA, openLedger } from "@kizuki/core/internal";
import { UsageError } from "../src/args";
import { historyCommand } from "../src/commands/history";
import type { CliIo } from "../src/commands/index";
import { createHelpers } from "./helpers";

setDefaultTimeout(60_000);

const { cleanup, tempVault } = createHelpers();
afterEach(cleanup);

function captureIo(
  env: Record<string, string | undefined>,
  vaultPath: string,
): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    env,
    vaultOverride: vaultPath,
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stderrIsTTY: false,
    out(line) {
      stdout.push(line);
    },
    err(line) {
      stderr.push(line);
    },
    async prompt() {
      return "";
    },
  };
  return { io, stdout, stderr };
}

function seedVaultEvents(vaultPath: string): { ids: string[]; tailMarker: string } {
  const db = openLedger(join(vaultPath, ".kizuki", "kizuki.db"));
  const ids: string[] = [];
  const tailMarker = "CLI-DRILLDOWN-MARKER-7741";
  try {
    for (let index = 0; index < 6; index += 1) {
      const hour = String(10 + index).padStart(2, "0");
      const text =
        index === 5
          ? `Final design note ${"y".repeat(200)} ${tailMarker}`
          : `Step ${index} local ledger event for Ada and Project Atlas.`;
      const res = accept(db, {
        schema: "kizuki.event/v1",
        connector_id: "cli-fixture",
        source_record_id: `cli-hist-${index}`,
        kind: "message",
        occurred_at: `2026-03-05T${hour}:00:00Z`,
        observed_at: "2026-03-06T00:00:00Z",
        text,
        subjects: [{ subject_id: index % 2 === 0 ? "person:ada" : "project:atlas", role: "about" }],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [],
        metadata: {},
      });
      if (res.status !== "stored") {
        throw new Error(`failed to store event ${index}: ${res.status}`);
      }
      ids.push(res.event.event_id);
    }
  } finally {
    db.close();
  }
  return { ids, tailMarker };
}

describe("kizuki history CLI command", () => {
  test("browses root tree, zooms via --node to leaf, and expands full evidence with --expand + --integrity", async () => {
    const { env, vault } = tempVault();
    const { ids, tailMarker } = seedVaultEvents(vault);

    // 1. Human text root read
    const textRun = captureIo(env, vault);
    expect(await historyCommand.run(textRun.io, ["--budget-bytes", "768"])).toBe(0);
    const rendered = textRun.stdout.join("\n");
    expect(rendered).toContain("HISTORY TREE v1");
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(768);
    expect(textRun.stderr.join("\n")).toContain("root=ht1:");

    // 2. JSON root read and binary navigation to newest leaf
    const jsonRun = captureIo(env, vault);
    expect(await historyCommand.run(jsonRun.io, ["--budget-bytes", "1024", "--json"])).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout.join("\n")) as {
      schema: string;
      status: string;
      data: {
        data: {
          schema: string;
          used_bytes: number;
          budget_bytes: number;
          node: {
            kind: string;
            count: number;
            right: { handle: string } | null;
            leaf: { event_id: string; integrity: string } | null;
          };
        };
      };
    };
    expect(parsed.schema).toBe("kizuki.cli.history/v1");
    expect(parsed.status).toBe("ok");
    expect(parsed.data.data.schema).toBe(HISTORY_TREE_SCHEMA);
    expect(parsed.data.data.node.count).toBe(6);

    let current = parsed.data.data.node;
    while (current.kind === "internal" && current.right !== null) {
      const stepRun = captureIo(env, vault);
      expect(
        await historyCommand.run(stepRun.io, ["--node", current.right.handle, "--json"]),
      ).toBe(0);
      const stepJson = JSON.parse(stepRun.stdout.join("\n")) as typeof parsed;
      current = stepJson.data.data.node;
    }

    expect(current.kind).toBe("leaf");
    expect(current.leaf?.event_id).toBe(ids[ids.length - 1]);

    // 3. Expand leaf original text with integrity verification
    const expandRun = captureIo(env, vault);
    expect(
      await historyCommand.run(expandRun.io, [
        "--expand",
        current.leaf!.event_id,
        "--integrity",
        current.leaf!.integrity,
        "--offset",
        "0",
        "--span",
        "500",
      ]),
    ).toBe(0);
    const expandedOut = expandRun.stdout.join("\n");
    expect(expandedOut).toContain(`event=${ids[ids.length - 1]}`);
    expect(expandedOut).toContain(tailMarker);

    // 4. Integrity mismatch withholds captured text and exits 1
    const mismatchRun = captureIo(env, vault);
    expect(
      await historyCommand.run(mismatchRun.io, [
        "--expand",
        current.leaf!.event_id,
        "--integrity",
        "0".repeat(64),
      ]),
    ).toBe(1);
    expect(mismatchRun.stdout.join("\n")).not.toContain(tailMarker);
    expect(mismatchRun.stderr.join("\n")).toContain("evidence unavailable or integrity mismatch");
  });

  test("filters by --subject and --since/--until and rejects invalid combinations or stale handles", async () => {
    const { env, vault } = tempVault();
    seedVaultEvents(vault);

    const subjectRun = captureIo(env, vault);
    expect(
      await historyCommand.run(subjectRun.io, [
        "--subject",
        "person:ada",
        "--since",
        "2026-03-05T09:00:00Z",
        "--until",
        "2026-03-05T16:00:00Z",
        "--json",
      ]),
    ).toBe(0);
    const subjectJson = JSON.parse(subjectRun.stdout.join("\n")) as {
      data: { data: { root: string; node: { count: number } } };
    };
    expect(subjectJson.data.data.node.count).toBe(3);

    // Replaying a subject-filtered handle without --subject fails closed (exit 1).
    const mismatchFilter = captureIo(env, vault);
    expect(
      await historyCommand.run(mismatchFilter.io, [
        "--node",
        subjectJson.data.data.root,
        "--json",
      ]),
    ).toBe(1);
    const errorJson = JSON.parse(mismatchFilter.stdout.join("\n")) as {
      status: string;
      error: { code: string };
    };
    expect(errorJson.status).toBe("error");
    expect(errorJson.error.code).toBe("not_found");

    // Usage errors for bad arguments and conflicting flags
    const badBudget = captureIo(env, vault);
    await expect(
      historyCommand.run(badBudget.io, ["--budget-bytes", "64"]),
    ).rejects.toBeInstanceOf(UsageError);

    const conflict = captureIo(env, vault);
    await expect(
      historyCommand.run(conflict.io, ["--expand", "ev-1", "--node", subjectJson.data.data.root]),
    ).rejects.toBeInstanceOf(UsageError);

    const orphanOffset = captureIo(env, vault);
    await expect(
      historyCommand.run(orphanOffset.io, ["--offset", "10"]),
    ).rejects.toBeInstanceOf(UsageError);
  });
});
