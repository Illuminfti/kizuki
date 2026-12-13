import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { unlinkSync, chmodSync, statSync, renameSync, readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultMemtRegistryPath, loadMemtConfig, ExperienceBank, MemtEngine,
  MEMT_PROTOCOL_VERSION,
  MEMT_SNAPSHOT_FORMAT,
  buildMinimalSafetensorsBuffer,
  parseMemTRid,
} from "@kizuki/memt";
import { accept } from "@kizuki/core";
import { openLedger } from "@kizuki/core/testing";
import { memtCommand } from "../src/commands/memt-entry";
import { createHelpers, fixtureConsent } from "./helpers";

setDefaultTimeout(60_000);

const { cleanup, isolatedEnv, runCli, runCliAsync, tempVault } = createHelpers();
afterEach(cleanup);

let serverRoot = "";
let mockServer: ReturnType<typeof Bun.serve>;
let mockUrl = "";
let requests = 0;
let onSave: (() => void) | undefined;
const serverSnapshots = new Map<string, string>();

beforeAll(() => {
  serverRoot = mkdtempSync(join(tmpdir(), "kizuki-cli-memt-srv-"));
  let txSeq = 1;
  let committedTokens = 0;

  mockServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests++;
      const url = new URL(req.url);
      const reply = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });

      if (req.method === "GET" && url.pathname === "/memt/identity") {
        return reply({
          model: "memt-nano",
          config_sha256: "b".repeat(64),
          checkpoint_id: "MemTensor/MemT-1.0-Nano@cli-test",
          sglang_version: "0.4.6-memt",
          memt_runtime: { enabled: true, num_layers: 2, num_heads: 2, key_dim: 4, value_dim: 4 },
        });
      }
      if (req.method === "GET" && url.pathname === "/memt/capabilities") {
        return reply({
          protocol: MEMT_PROTOCOL_VERSION,
          snapshot_format: MEMT_SNAPSHOT_FORMAT,
          epoch: "cli-epoch-1",
          chunk_tokens: 64,
          max_prefill_tokens: 8192,
          commit_chunk_policy: "atomic",
          max_commit_tokens: 256,
          streaming: false,
          retain_kv: true,
        });
      }
      if (req.method === "POST" && url.pathname === "/memt/control") {
        const body = (await req.json()) as Record<string, unknown>;
        const action = String(body["action"] ?? "");
        const session = typeof body["session"] === "string" ? body["session"] : "cli-sess-1";
        if (action === "create") {
          return reply({
            ok: true,
            action: "create",
            session,
            epoch: "cli-epoch-1",
            lease: "lease-cli-1",
            lease_expires_at: new Date(Date.now() + 300_000).toISOString(),
            memory_read: true,
            retain_kv: false,
          });
        }
        if (action === "begin") {
          return reply({
            ok: true,
            action: "begin",
            session,
            epoch: "cli-epoch-1",
            transaction: `tx-${txSeq++}`,
          });
        }
        if (action === "publish") {
          const tx = String(body["transaction"] ?? "tx-1");
          return reply({
            ok: true,
            action: "publish",
            session,
            epoch: "cli-epoch-1",
            transaction: tx,
            committed_tokens: committedTokens,
            receipt: {
              transaction: tx,
              state: "published",
              committed_tokens: committedTokens,
              committed_chunks: 1,
              updated_at: new Date().toISOString(),
            },
          });
        }
        if (action === "export") {
          const name = String(body["name"] ?? "export.safetensors");
          const outPath =
            typeof body["path"] === "string" ? body["path"] : join(serverRoot, name);
          mkdirSync(join(outPath, ".."), { recursive: true, mode: 0o700 });
          const bytes = buildMinimalSafetensorsBuffer({ identity: "b".repeat(64) });
          writeFileSync(outPath, bytes);
          serverSnapshots.set(name, outPath);
          onSave?.();
          return reply({
            ok: true,
            action: "export",
            session,
            epoch: "cli-epoch-1",
            snapshot_name: name,
            snapshot_path: outPath,
          });
        }
        if (action === "import" || action === "release" || action === "close" || action === "renew") {
          return reply({
            ok: true,
            action,
            session,
            epoch: "cli-epoch-1",
            lease: "lease-cli-1",
            snapshot_name: typeof body["name"] === "string" ? body["name"] : "export.safetensors",
            snapshot_path: typeof body["path"] === "string" ? body["path"] : undefined,
          });
        }
        return reply({ ok: true, action, session, epoch: "cli-epoch-1" });
      }
      if (req.method === "POST" && url.pathname === "/generate") {
        const body = (await req.json()) as Record<string, unknown>;
        const rid = parseMemTRid(String(body["rid"] ?? ""));
        if (rid?.mode === "commit") {
          committedTokens += rid.tokenCount ?? 16;
          return reply({
            text: "",
            rid: body["rid"],
            memt_epoch: "cli-epoch-1",
            meta_info: { prompt_tokens: rid.tokenCount ?? 16, completion_tokens: 0 },
          });
        }
        return reply({
          text: `MemT latent synthesis for: ${String(body["text"] ?? "").slice(0, 48)}`,
          rid: body["rid"],
          memt_epoch: "cli-epoch-1",
          meta_info: { prompt_tokens: 16, completion_tokens: 10 },
        });
      }
      return reply({ error: "not_found" }, 404);
    },
  });
  mockUrl = `http://127.0.0.1:${mockServer.port}`;
});

afterAll(() => {
  mockServer.stop(true);
  rmSync(serverRoot, { recursive: true, force: true });
});

describe("kizuki memt CLI & doctor integration", () => {
  test("recall without a daemon serves ledger evidence before a MemT registry exists", () => {
    const setup = tempVault();
    expect(runCli(setup.env, "import", "markdown-folder", "--source", setup.notes, ...fixtureConsent(setup.root)).exitCode).toBe(0);
    const result = runCli(setup.env, "memt", "recall", "acme", "--json");
    expect(result.exitCode, result.stderr).toBe(0);
    const { data } = JSON.parse(result.stdout);
    expect(data.degraded).not.toContain("system2-search-unavailable");
    expect(data.items).toContainEqual(expect.objectContaining({
      source: "system2", kind: "event", text: expect.stringContaining("acme library"),
    }));
    expect(existsSync(join(setup.vault, ".kizuki", "memt", "registry.sqlite"))).toBe(false);
  });

  test("memt structured help matches its parser and doctor stays read-only on a clean vault", () => {
    const env = isolatedEnv();
    const help = runCli(env, "help", "memt", "--json");
    expect(help.exitCode).toBe(0);
    const helpBody = JSON.parse(help.stdout) as { data: { name: string; options: string[]; flags: string[] } };
    expect(helpBody.data.name).toBe("memt");
    expect(helpBody.data.flags).toContain("--json");
    expect(helpBody.data.flags).toContain("--dry-run");

    const setup = tempVault();
    const doc = runCli(setup.env, "doctor");
    expect(doc.exitCode).toBe(0);
    expect(doc.stdout).toContain("memt native layer: mode=local-hybrid gpu=offline experiences=0 uninternalized=0 snapshots=0");
    // Doctor and status must NOT create .kizuki/memt/registry.sqlite on a clean vault!
    expect(existsSync(join(setup.vault, ".kizuki", "memt", "registry.sqlite"))).toBe(false);

    const st = runCli(setup.env, "memt", "status", "--json");
    expect(st.exitCode).toBe(0);
    expect(JSON.parse(st.stdout).data).toMatchObject({
      mode: "local-hybrid",
      gpu_backend: "offline",
      experiences: { total: 0, uninternalized: 0 },
    });
    expect(existsSync(join(setup.vault, ".kizuki", "memt", "registry.sqlite"))).toBe(false);
  });

  test("a CLI brief cannot publish evidence withdrawn after ranking", async () => {
    const setup = tempVault();
    const writer = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
    const original = ExperienceBank.prototype.briefing;
    const event = {
      schema: "kizuki.event/v1", connector_id: "fixture", source_record_id: "brief", kind: "message",
      occurred_at: "2026-02-28T10:00:00Z", observed_at: "2026-03-01T00:00:00Z", text: "garden",
      subjects: [{ subject_id: "person:ada", role: "from" }], sensitivity_hint: "public", deleted: false,
      attachments: [], metadata: {},
    } as const;
    try {
      const accepted = accept(writer, event);
      if (accepted.status !== "stored") throw new Error("expected fixture event");
      const bank = new ExperienceBank({ dbPath: defaultMemtRegistryPath(setup.vault) });
      try {
        bank.recordExperience({
          domain: "garden", scope_key: "check", sensitivity: "work", condition: "daffodil",
          recommendation: "record daffodil", confidence: 0.96, outcome: "verified", citations: ["event:" + accepted.event.event_id],
        });
      } finally { bank.close(); }
      let printed = "", withdrew = false;
      const run = () => memtCommand.run({
        env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false,
        out(line) { printed += line; }, err(line) { printed += line; }, async prompt() { throw new Error(); },
      }, ["brief", "--json"]);
      expect(await run()).toBe(0);
      expect(printed).toContain("record daffodil");
      printed = "";
      ExperienceBank.prototype.briefing = function(input) {
        const result = original.call(this, input);
        if (!withdrew) {
          if (accept(writer, { ...event, deleted: true }).status !== "stored") throw new Error("fixture withdrawal failed");
          withdrew = true;
        }
        return result;
      };
      const outcome = await run().catch((error: unknown) => error);
      expect(withdrew).toBe(true);
      expect(outcome).toMatchObject({ code: "held" });
      expect(printed).not.toContain("record daffodil");
      expect(await run()).toBe(0);
      expect(printed).not.toContain("record daffodil");
    } finally {
      ExperienceBank.prototype.briefing = original;
      writer.close();
    }
  });

  test("registry and snapshot location overrides are independent", async () => {
    const { vault, root } = tempVault();
    const configFile = join(vault, ".kizuki", "serve.toml");
    const configure = (registry: string, dir: string) => writeFileSync(configFile,
      "[memt]\nregistry_path = " + JSON.stringify(join(root, registry, "registry.sqlite")) +
      "\nsnapshot_dir = " + JSON.stringify(join(root, dir)) + "\n");
    configure("main", "initial");
    const registryOnly = new MemtEngine({ vaultPath: vault, dbPath: ":memory:" });
    const dirOnly = new MemtEngine({ vaultPath: vault, config: { snapshotDir: join(root, "override") } });
    const both = new MemtEngine({
      vaultPath: vault, config: { registryPath: ":memory:", snapshotDir: join(root, "override") },
    });
    try {
      const expected = dirOnly.registryRevision();
      registryOnly.assertRegistryCurrent();
      configure("main", "new");
      expect(() => registryOnly.assertRegistryCurrent()).toThrow(/changed/);
      expect(dirOnly.registryRevision()).toBe(expected);
      configure("changed", "initial");
      expect(() => dirOnly.assertRegistryCurrent()).toThrow(/changed/);
      registryOnly.assertRegistryCurrent();
      configure("changed", "new");
      both.assertRegistryCurrent();
    } finally { await Promise.all([registryOnly.close(), dirOnly.close(), both.close()]); }
  });

  for (const change of ["ledger", "proof", "directory"] as const) {
    test("sync rechecks earlier partitions after a late change to " + change, async () => {
      const setup = tempVault();
      const writer = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
      const event = {
        schema: "kizuki.event/v1", connector_id: "fixture", source_record_id: change, kind: "message",
        occurred_at: "2026-02-28T10:00:00Z", observed_at: "2026-03-01T00:00:00Z", text: "garden",
        subjects: [{ subject_id: "person:ada", role: "from" }], sensitivity_hint: "public", deleted: false,
        attachments: [], metadata: {},
      } as const;
      const original = MemtEngine.prototype.assertSnapshotCurrent;
      try {
        const accepted = accept(writer, event);
        if (accepted.status !== "stored") throw new Error("expected fixture event");
        const bank = new ExperienceBank({ dbPath: defaultMemtRegistryPath(setup.vault) });
        try {
          for (const domain of ["alpha", "beta"]) bank.recordExperience({
            domain, scope_key: "check", sensitivity: "work", condition: domain + " event",
            recommendation: "Use " + domain, outcome: "verified", citations: ["event:" + accepted.event.event_id],
          });
        } finally { bank.close(); }
        let first = "", changed = false;
        MemtEngine.prototype.assertSnapshotCurrent = function(result, ...rest) {
          if (!first && result.snapshotPath) first = result.snapshotPath;
          else if (!changed) {
            if (change === "directory") {
              writeFileSync(join(setup.vault, ".kizuki", "serve.toml"),
                "[memt]\nsnapshot_dir = " + JSON.stringify(join(setup.root, "new")) + "\n");
            } else if (change === "proof") unlinkSync(first + ".proof");
            else if (accept(writer, { ...event, deleted: true }).status !== "stored") throw new Error("fixture withdrawal failed");
            changed = true;
          }
          return original.call(this, result, ...rest);
        };
        let printed = "";
        const status = await memtCommand.run({
          env: { ...setup.env, KIZUKI_MEMT_URL: mockUrl }, vaultOverride: setup.vault,
          stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false,
          out(line) { printed += line; }, err(line) { printed += line; }, async prompt() { throw new Error(); },
        }, ["sync", "--json"]).catch((error: unknown) => {
          if (!(error instanceof Error) || !/changed|snapshot|evidence/i.test(error.message)) throw error;
          return 1;
        });
        expect(changed).toBe(true);
        expect(status).toBe(1);
        expect(printed).not.toContain("snapshotPath");
        expect(printed).not.toContain(setup.root);
      } finally {
        MemtEngine.prototype.assertSnapshotCurrent = original;
        writer.close();
      }
    });
  }

  test("sync does not publish paths from a retired registry after a save", async () => {
    const setup = tempVault();
    const registry = (dir: string) => join(setup.root, dir, "registry.sqlite");
    const path = registry("active");
    writeFileSync(join(setup.vault, ".kizuki", "serve.toml"),
      "[memt]\nenabled = true\nregistry_path = " + JSON.stringify(path) + "\n");
    const bank = new ExperienceBank({ dbPath: path });
    new ExperienceBank({ dbPath: registry("empty") }).close();
    try {
      for (const domain of ["a", "b"]) bank.recordExperience({
        domain, scope_key: "check", sensitivity: "work", condition: domain + " event",
        recommendation: "Use " + domain, outcome: "verified", citations: ["test:" + domain],
      });
      let saved = 0;
      onSave = () => {
        if (++saved !== 2) return;
        renameSync(join(setup.root, "active"), join(setup.root, "retired"));
        renameSync(join(setup.root, "empty"), join(setup.root, "active"));
      };
      const sync = await runCliAsync(
        { ...setup.env, KIZUKI_MEMT_URL: mockUrl }, "memt", "sync", "--json",
      );
      expect(saved).toBe(2);
      expect(sync.exitCode).toBe(1);
      expect(sync.stdout).not.toContain("snapshotPath");
      expect(sync.stdout).not.toContain("safetensors");
      expect(sync.stderr + sync.stdout).not.toContain(setup.root);
      const current = new ExperienceBank({ dbPath: path });
      try { expect(current.countExperiences().total).toBe(0); } finally { current.close(); }
    } finally { onSave = undefined; bank.close(); }
  });

  for (const combined of [true, false]) {
    test(`sync publishes current generations after multiple writes, combined target = ${combined}`, async () => {
      const setup = tempVault();
      const bank = new ExperienceBank({ dbPath: defaultMemtRegistryPath(setup.vault) });
      try {
        const add = (domain: string) => bank.recordExperience({
          domain, scope_key: "check", sensitivity: "work", condition: domain + " event",
          recommendation: "Use " + domain, outcome: "verified", citations: ["test:" + domain],
        }).experience.id;
        const first = add("archive");
        add("beta");
        let saves = 0;
        onSave = () => {
          saves++;
          if (saves === 2 && !combined) bank.recordOutcome(first, "superseded");
        };
        const target = combined ? ["--partition", "collection"] : [];
        const sync = await runCliAsync(
          { ...setup.env, KIZUKI_MEMT_URL: mockUrl }, "memt", "sync", ...target, "--json",
        );
        expect(sync.exitCode, sync.stderr).toBe(0);
        const { data, degraded } = JSON.parse(sync.stdout);
        expect(saves).toBe(2);
        expect(data.experiences_internalized).toBe(2);
        expect(data.tokens_committed).toBeGreaterThan(0);
        const active = data.internalized_partitions.filter((p: { internalized: boolean }) => p.internalized);
        expect(active).toHaveLength(1);
        expect(active[0].partitionKey).toBe(combined ? "collection" : "beta");
        expect(active[0].snapshotRecord.taint_state).toBe("clean");
        expect(existsSync(active[0].snapshotPath)).toBe(true);
        if (!combined) {
          expect(degraded).toContain("snapshot-changed");
          expect(sync.stdout).not.toContain(first);
          expect(sync.stdout).not.toContain("archive-");
        }
      } finally { onSave = undefined; bank.close(); }
    });
  }

  test("experience add/list/search/verify, recall, sync (--dry-run + live GPU), snapshot list/verify/export, and deploy-check", async () => {
    const setup = tempVault();
    expect(
      runCli(setup.env, "import", "markdown-folder", "--source", setup.notes, ...fixtureConsent(setup.root)).exitCode,
    ).toBe(0);

    // 1. Add procedural experience
    const added = runCli(
      setup.env,
      "memt",
      "experience",
      "add",
      "--domain",
      "ops",
      "--scope-key",
      "recovery",
      "--sensitivity",
      "work",
      "--condition",
      "canon recovery held on authority_changed when live file equals before_hash",
      "--recommendation",
      "run kizuki recover --resolve-stale-hold --apply",
      "--verification",
      "kizuki doctor exits 0",
      "--json",
    );
    expect(added.exitCode, added.stderr).toBe(0);
    const expId = JSON.parse(added.stdout).data.experience.id as string;
    expect(expId).toMatch(/^exp_/);

    // 2. Verify experience outcome
    const verified = runCli(setup.env, "memt", "experience", "verify", expId, "--confidence", "0.95", "--json");
    expect(verified.exitCode, verified.stderr).toBe(0);
    expect(JSON.parse(verified.stdout).data.experience).toMatchObject({
      id: expId,
      outcome: "verified",
      confidence: 0.95,
    });

    // 3. List & search experiences (sensitivity ceiling enforced!)
    expect(
      JSON.parse(runCli(setup.env, "memt", "experience", "list", "--ceiling", "public", "--json").stdout).data.total,
    ).toBe(0);
    expect(
      JSON.parse(runCli(setup.env, "memt", "experience", "list", "--ceiling", "work", "--json").stdout).data.total,
    ).toBe(1);
    const searched = JSON.parse(
      runCli(setup.env, "memt", "experience", "search", "authority_changed", "--domain", "ops", "--json").stdout,
    );
    expect(searched.data.hits).toHaveLength(1);
    expect(searched.data.hits[0].experience.id).toBe(expId);

    // 4. Offline sync reports local-hybrid cleanly without error
    const offlineSync = runCli(setup.env, "memt", "sync", "--json");
    expect(offlineSync.exitCode).toBe(0);
    expect(JSON.parse(offlineSync.stdout).data).toMatchObject({
      mode: "local-hybrid",
      gpu_backend: "offline",
      internalized: false,
      pending_experiences: 1,
    });

    // 5. Connect to live mock MemT-1.0 SGLang server: status, deploy-check, sync --dry-run, sync, recall, snapshot
    const gpuEnv = { ...setup.env, KIZUKI_MEMT_URL: mockUrl };

    const check = await runCliAsync(gpuEnv, "memt", "deploy-check", "--require-online", "--json");
    expect(check.exitCode, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout).data).toMatchObject({
      ready: true,
      endpoint_online: true,
      protocol_compatible: true,
    });

    const registry = defaultMemtRegistryPath(setup.vault);
    chmodSync(registry, 0o644);
    const refusedDry = await runCliAsync(gpuEnv, "memt", "sync", "--dry-run", "--json");
    const dryMode = statSync(registry).mode & 0o777;
    chmodSync(registry, 0o600);
    const drySync = await runCliAsync(gpuEnv, "memt", "sync", "--dry-run", "--json");
    expect(drySync.exitCode).toBe(0);
    expect(JSON.parse(drySync.stdout).data).toMatchObject({
      dry_run: true,
      mode: "native-gpu",
      pending_experiences: 1,
    });

    const liveSync = await runCliAsync(gpuEnv, "memt", "sync", "--json");
    expect(liveSync.exitCode, liveSync.stderr).toBe(0);
    expect(JSON.parse(liveSync.stdout).data).toMatchObject({
      mode: "native-gpu",
      internalized: true,
      experiences_internalized: 1,
    });

    // 6. Snapshot list, verify, and export
    const snapList = JSON.parse((await runCliAsync(gpuEnv, "memt", "snapshot", "list", "--json")).stdout);
    expect(snapList.data.counts.clean).toBe(1);

    const snapVerify = await runCliAsync(gpuEnv, "memt", "snapshot", "verify", "ops", "--json");
    expect(snapVerify.exitCode, snapVerify.stderr).toBe(0);
    expect(JSON.parse(snapVerify.stdout).data.ok).toBe(true);

    // A partition name is an alias, not proof of an explicit domain.
    const rejected = [];
    for (const [label, env] of [["offline", setup.env], ["online", gpuEnv]] as const) {
      const wrongDomain = join(setup.root, label + "-foreign.safetensors");
      const prior = requests;
      const reply = await runCliAsync(
        env, "memt", "snapshot", "export", "--partition", "ops", "--domain", "other", "--out", wrongDomain, "--json",
      );
      rejected.push([reply.exitCode !== 0, existsSync(wrongDomain), requests - prior]);
    }
    expect(rejected).toEqual([[true, false, 0], [true, false, 0]]);
    const offline = join(setup.root, "ops-offline.safetensors");
    const scoped = await runCliAsync(
      setup.env, "memt", "snapshot", "export", "--partition", "ops", "--domain", "ops", "--out", offline, "--json",
    );
    expect(scoped.exitCode, scoped.stderr).toBe(0);
    expect(existsSync(offline)).toBe(true);
    const exportedFile = join(setup.root, "ops-export.safetensors");
    const snapExport = await runCliAsync(
      gpuEnv,
      "memt",
      "snapshot",
      "export",
      "--partition",
      "ops",
      "--out",
      exportedFile,
      "--json",
    );
    expect(snapExport.exitCode, snapExport.stderr).toBe(0);
    expect(existsSync(exportedFile)).toBe(true);
    expect((await runCliAsync(gpuEnv, "memt", "snapshot", "verify", exportedFile)).exitCode).toBe(0);

    // 7. Hybrid recall & doctor reporting with native-gpu online
    const recalled = await runCliAsync(gpuEnv, "memt", "recall", "authority_changed", "--domain", "ops", "--json");
    expect(recalled.exitCode, recalled.stderr).toBe(0);
    const recallData = JSON.parse(recalled.stdout).data;
    expect(recallData.mode).toBe("native-gpu");
    expect(recallData.synthesis.source).toBe("memt-native-gpu");
    expect(recallData.experienceCount).toBe(1);

    const docGpu = await runCliAsync(gpuEnv, "doctor");
    expect(docGpu.exitCode).toBe(0);
    expect(docGpu.stdout).toContain("memt native layer: mode=native-gpu gpu=online model=memt-nano");
    expect(docGpu.stdout).toContain("experiences=1 uninternalized=0 snapshots=1");
    const occupied = join(setup.root, "already-present");
    writeFileSync(occupied, "keep");
    const again = await runCliAsync(gpuEnv, "memt", "snapshot", "export", "--partition", "ops", "--out", occupied, "--json");
    const saved = JSON.parse(liveSync.stdout).data.internalized_partitions[0];
    const snapshotPath = join(loadMemtConfig(setup.vault, gpuEnv).snapshotDir, saved.snapshotRecord.snapshot_name);
    writeFileSync(snapshotPath, buildMinimalSafetensorsBuffer({
      identity: saved.snapshotRecord.identity_sha256, extraMetadata: { changed: "yes" },
    }));
    const verify = await runCliAsync(gpuEnv, "memt", "snapshot", "verify", "ops", "--json");
    const refused = await runCliAsync(gpuEnv, "memt", "snapshot", "export", "--partition", "ops", "--json");
    expect([again.exitCode, verify.exitCode, refused.exitCode, refusedDry.exitCode].every(code => code !== 0)).toBe(true);
    expect(dryMode).toBe(0o644);
    expect(statSync(exportedFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(occupied, "utf8")).toBe("keep");
  });
});

const EXPERIENCE_RECORD_KEYS = [
  "citations", "condition", "confidence", "created_at", "domain", "has_embedding", "id",
  "internalized_in_snapshot", "outcome", "recommendation", "scope_key", "sensitivity",
  "updated_at", "use_count", "verification",
];

type Json = Record<string, any>;

function registryOf(vault: string): string {
  return join(vault, ".kizuki", "memt", "registry.sqlite");
}

function data(result: { exitCode: number; stdout: string; stderr: string }): Json {
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const parsed = JSON.parse(result.stdout) as Json;
  expect(parsed.status).toBe("ok");
  return parsed.data as Json;
}

function addEngram(
  run: (...args: string[]) => { exitCode: number; stdout: string; stderr: string },
  condition: string,
  recommendation: string,
  ...extra: string[]
): string {
  return data(run("memt", "engram", "add", "--domain", "ops", "--condition", condition, "--recommendation", recommendation, ...extra, "--json")).experience.id as string;
}

const DAY_MS = 86_400_000;

/**
 * A registry whose engrams were recorded 40 days ago and never used since, so
 * the next consolidation finds them fading. A standing engram used twelve
 * times a day, each in its own hour and session, supplies the lived time
 * without becoming a candidate itself.
 */
function seedFadingEngrams(vault: string): { lesson: string; facts: string[]; secret: string } {
  mkdirSync(join(vault, ".kizuki", "memt"), { recursive: true, mode: 0o700 });
  const bank = new ExperienceBank({ dbPath: registryOf(vault) });
  try {
    const start = Date.now() - 40 * DAY_MS;
    const at = (day: number, hour = 0) => new Date(start + day * DAY_MS + hour * 3_600_000);
    const record = (condition: string, recommendation: string, outcome: "observed" | "verified", sensitivity: "work" | "private" = "work") =>
      bank.recordExperience({ domain: "ops", scope_key: "seed", sensitivity, condition, recommendation, outcome, now: at(0).toISOString() }).experience.id;
    const lesson = record("when the nightly cache warmer stalls", "restart the warmer before the backup window", "observed");
    const facts = [
      record("when grafana panels go blank", "reload the datasource proxy", "verified"),
      record("when the queue depth alarm fires", "scale consumers to four replicas", "verified"),
      record("when certificates near expiry", "run the acme renewal timer by hand", "verified"),
      record("when the ledger lease is held", "wait for the holder pid before retrying", "verified"),
    ];
    const secret = record("when the private vault key rotates", "update the sealed escrow note", "observed", "private");
    const filler = record("standing filler supplies lived days", "keep it standing", "observed");
    bank.setStanding(filler, true, at(0));
    for (let day = 1; day < 40; day += 1) {
      for (let hour = 0; hour < 12; hour += 1) {
        bank.recordUse({ ids: [filler], sessionKey: `seed-${day}-${hour}`, now: at(day, hour) });
      }
    }
    return { lesson, facts, secret };
  } finally {
    bank.close();
  }
}

describe("kizuki memt engrams", () => {
  test("journey: add, recall with trace, used once per session, trace and link, standing, dream twice, brief", () => {
    const setup = tempVault();
    const run = (...args: string[]) => runCli(setup.env, ...args);
    const first = addEngram(run, "when the deploy pipeline breaks", "roll back to the last green build");
    const second = addEngram(run, "when the staging database migration locks", "release the advisory lock and rerun");

    const recalled = data(run("memt", "recall", "deploy pipeline", "--json"));
    const hit = (recalled.items as Json[]).find(item => item.experience?.id === first);
    expect(hit?.trace).toMatchObject({ useCount: 0, state: "active", standing: false, isLesson: false, linkCount: 0 });
    const recallPlain = run("memt", "recall", "deploy pipeline");
    expect(recallPlain.exitCode, recallPlain.stderr).toBe(0);
    expect(recallPlain.stdout).toMatch(/citations=experience:exp_\S+ state=active strength=\d\.\d\d stability=\d\.\d\d accessibility=\d\.\d\d uses=0/);

    const before = data(run("memt", "engram", "trace", "--id", first, "--json")).trace as Json;
    const used = data(run("memt", "engram", "used", "--ids", `${first},${second}`, "--session", "session-1", "--json"));
    expect(used).toEqual({ subcommand: "engram.used", reinforced: [first, second], already_this_session: [], unknown: [], links_formed: 1 });
    const again = data(run("memt", "engram", "used", "--ids", `${first},${second}`, "--session", "session-1", "--json"));
    expect(again).toEqual({ subcommand: "engram.used", reinforced: [], already_this_session: [first, second], unknown: [], links_formed: 0 });

    const traced = data(run("memt", "engram", "trace", "--id", first, "--json"));
    expect(traced.subcommand).toBe("engram.trace");
    expect(traced.trace.useCount).toBe(1);
    expect(traced.trace.accessibility).toBeGreaterThan(before.accessibility);
    expect(traced.trace.strength).toBeGreaterThanOrEqual(before.strength);
    expect(traced.trace.linkCount).toBe(1);
    expect(traced.links).toEqual([expect.objectContaining({ sourceId: first, targetId: second, relation: "co_activated", formedBy: "used" })]);
    const tracePlain = run("memt", "engram", "trace", "--id", first);
    expect(tracePlain.stdout).toContain(`link co_activated ${first} -> ${second}`);

    const linked = data(run("memt", "engram", "link", "--from", second, "--to", first, "--relation", "supports", "--json"));
    expect(linked).toMatchObject({ subcommand: "engram.link", created: true, link: { sourceId: second, targetId: first, relation: "supports" } });
    expect(data(run("memt", "engram", "link", "--from", second, "--to", first, "--relation", "supports", "--json")).created).toBe(false);

    const standing = data(run("memt", "engram", "standing", "--id", second, "--on", "--json"));
    expect(standing).toMatchObject({ subcommand: "engram.standing", id: second, standing: true, trace: { standing: true } });

    const dream1 = data(run("memt", "dream", "--json"));
    expect(Object.keys(dream1).sort()).toEqual(["examined", "links_formed", "purged", "questions_queued", "questions_retired", "subcommand"]);
    expect(dream1.examined).toBe(2);
    const dream2 = data(run("memt", "dream", "--json"));
    expect(dream2).toMatchObject({ subcommand: "dream", links_formed: 0, questions_queued: 0, purged: 0 });
    const dreamPlain = run("memt", "dream");
    expect(dreamPlain.stdout).toBe("dream examined=2 links_formed=0 questions_queued=0 questions_retired=0 purged=0\n");

    const brief = data(run("memt", "brief", "--json"));
    expect(brief.subcommand).toBe("brief");
    expect(brief.standing.map((e: Json) => e.id)).toEqual([second]);
    expect(brief.recent.map((e: Json) => e.id)).toEqual([first]);
    expect(brief.text).toStartWith("## Engrams");
    expect(brief.text.length).toBeLessThanOrEqual(2000);
    const briefPlain = run("memt", "brief", "--max-chars", "200");
    expect(briefPlain.exitCode).toBe(0);
    expect(briefPlain.stdout.trimEnd().length).toBeLessThanOrEqual(200);

    const status = data(run("memt", "status", "--json"));
    expect(status.engrams).toEqual({ active: 2, fading: 0, dormant: 0, standing: 1, lessons: 0, links: 2, open_questions: 0, capped: false });
    const statusPlain = run("memt", "status");
    expect(statusPlain.stdout).toContain("experiences total=2 uninternalized=2\n");
    expect(statusPlain.stdout).toContain("engrams active=2 fading=0 dormant=0 standing=1 lessons=0 links=2 open_questions=0\n");
  });

  test("experience stays an alias of engram with the same output", () => {
    const setup = tempVault();
    const run = (...args: string[]) => runCli(setup.env, ...args);
    const viaAlias = data(run("memt", "experience", "add", "--domain", "ops", "--condition", "when the alias is used", "--recommendation", "route to the same handler", "--json"));
    expect(viaAlias.subcommand).toBe("experience.add");
    const id = viaAlias.experience.id as string;

    const strip = (result: { exitCode: number; stdout: string; stderr: string }) => {
      const body = JSON.parse(result.stdout) as Json;
      for (const exp of body.data.experiences) {
        expect(Object.keys(exp).sort()).toEqual([...EXPERIENCE_RECORD_KEYS, "trace"].sort());
        delete exp.trace;
      }
      return JSON.stringify(body);
    };
    const aliasList = run("memt", "experience", "list", "--json");
    const canonicalList = run("memt", "engram", "list", "--json");
    expect(strip(aliasList)).toBe(strip(canonicalList));
    expect(Object.keys(JSON.parse(aliasList.stdout).data)).toEqual(["subcommand", "experiences", "total"]);
    expect(JSON.parse(aliasList.stdout).data.subcommand).toBe("experience.list");

    for (const verb of [["search", "alias"], ["verify", id]] as const) {
      const alias = data(run("memt", "experience", ...verb, "--json"));
      const canonical = data(run("memt", "engram", ...verb, "--json"));
      expect(alias.subcommand).toBe(`experience.${verb[0]}`);
      expect(canonical.subcommand).toBe(alias.subcommand);
    }
    expect(data(run("memt", "experience", "trace", "--id", id, "--json")).subcommand).toBe("engram.trace");
    const plainWithoutTrace = (verb: string) => run("memt", verb, "list").stdout.replace(/ state=.*$/gm, "");
    expect(plainWithoutTrace("experience")).toBe(plainWithoutTrace("engram"));
    expect(plainWithoutTrace("engram")).toStartWith(`engram ${id} ops/general outcome=verified`);
  });

  test("questions surface one at a time and answers record lessons and settle facts", () => {
    const setup = tempVault();
    const run = (...args: string[]) => runCli(setup.env, ...args);
    const seeded = seedFadingEngrams(setup.vault);

    expect(data(run("memt", "questions", "--json"))).toEqual({ subcommand: "questions", open: [], shown: null });
    const queued = [1, 2, 3].map(() => data(run("memt", "dream", "--json")).questions_queued as number);
    expect(queued).toEqual([2, 2, 2]);
    expect(data(run("memt", "dream", "--json")).questions_queued).toBe(0);

    const listed = data(run("memt", "questions", "--limit", "20", "--json"));
    expect(new Set(listed.open.map((q: Json) => q.experience_id))).toEqual(new Set([seeded.lesson, ...seeded.facts, seeded.secret]));
    expect(data(run("memt", "questions", "--ceiling", "public", "--json"))).toEqual({ subcommand: "questions", open: [], shown: null });
    expect(listed.shown.id).toBe(listed.open[0].id);
    expect(listed.shown.surfacedCount).toBe(1);
    expect(listed.open[0].surfaced_count).toBe(1);
    expect(listed.open.slice(1).every((q: Json) => q.surfaced_count === 0)).toBe(true);
    const plain = run("memt", "questions");
    expect(plain.stdout).toContain(`question ${listed.shown.id} kind=${listed.shown.kind} engram=${listed.shown.experienceId} surfaced=2\n`);
    expect(plain.stdout).toContain(`shown ${listed.shown.id}: `);
    expect(plain.stdout).toContain("engram says: when ");
    expect(data(run("memt", "status", "--json")).engrams.open_questions).toBe(6);

    const questionFor = (experienceId: string) => (listed.open as Json[]).find(q => q.experience_id === experienceId)!.id as string;
    const answer = (questionId: string, ...rest: string[]) => run("memt", "answer", "--question", questionId, "--session", "answers-1", ...rest, "--json");

    const tooShort = answer(questionFor(seeded.lesson), "--text", "short");
    expect(tooShort.exitCode).toBe(1);
    expect(JSON.parse(tooShort.stdout).data).toMatchObject({ subcommand: "answer", error: "rejected" });

    const lesson = data(answer(questionFor(seeded.lesson), "--text", "warm the cache before the backup window opens"));
    expect(lesson.question).toMatchObject({ status: "answered", kind: "lesson" });
    expect(lesson.lesson.recommendation).toBe("warm the cache before the backup window opens");
    expect(lesson.lesson.sensitivity).toBe("work");
    expect(data(run("memt", "engram", "trace", "--id", lesson.lesson.id, "--json")).trace.isLesson).toBe(true);
    expect(data(run("memt", "engram", "trace", "--id", seeded.lesson, "--json")).links).toEqual([
      expect.objectContaining({ sourceId: seeded.lesson, targetId: lesson.lesson.id, relation: "distilled_into" }),
    ]);

    const [stillTrue, changed, gone, unsure] = seeded.facts as [string, string, string, string];
    const beforeUse = data(run("memt", "engram", "trace", "--id", stillTrue, "--json")).trace.useCount as number;
    expect(data(answer(questionFor(stillTrue), "--verdict", "still_true")).question).toMatchObject({ status: "answered", verdict: "still_true" });
    expect(data(run("memt", "engram", "trace", "--id", stillTrue, "--json")).trace.useCount).toBe(beforeUse + 1);

    const replaced = data(answer(questionFor(changed), "--verdict", "changed", "--replacement-recommendation", "scale consumers to six replicas"));
    expect(replaced.superseded_id).toBe(changed);
    expect(replaced.replacement.recommendation).toBe("scale consumers to six replicas");

    expect(data(answer(questionFor(gone), "--verdict", "no_longer_true")).superseded_id).toBe(gone);
    const notSure = data(answer(questionFor(unsure), "--verdict", "unsure"));
    expect(notSure).toMatchObject({ question: { verdict: "unsure" }, lesson: null, replacement: null, superseded_id: null });

    const closed = answer(questionFor(unsure), "--verdict", "skip");
    expect(closed.exitCode).toBe(1);
    expect(JSON.parse(closed.stdout).data).toMatchObject({ error: "rejected" });
    const unknown = answer("q_missing", "--verdict", "skip");
    expect(unknown.exitCode).toBe(1);
    expect(JSON.parse(unknown.stdout).data).toEqual({ subcommand: "answer", question: "q_missing", error: "not_found" });
    const unknownPlain = run("memt", "answer", "--question", "q_missing", "--verdict", "skip", "--session", "s");
    expect(unknownPlain).toMatchObject({ exitCode: 1, stdout: "", stderr: "error: question not found: q_missing\n" });

    expect(data(run("memt", "questions", "--ceiling", "work", "--json"))).toEqual({ subcommand: "questions", open: [], shown: null });
    const alreadyShown = listed.shown.experienceId === seeded.secret ? 2 : 0;
    const showings = [1, 2, 3].slice(alreadyShown).map(() => data(run("memt", "questions", "--json")).shown?.surfacedCount);
    expect(showings).toEqual([1, 2, 3].slice(alreadyShown));
    expect(data(run("memt", "questions", "--json"))).toEqual({ subcommand: "questions", open: [], shown: null });
    const brief = data(run("memt", "brief", "--json"));
    expect(brief.lessons.map((e: Json) => e.id)).toEqual([lesson.lesson.id]);
    expect(brief.text).toContain("### Lessons");
    expect(brief.text).toContain(seeded.secret);
    expect(data(run("memt", "brief", "--ceiling", "work", "--json")).text).not.toContain(seeded.secret);
    expect(data(run("memt", "brief", "--ceiling", "public", "--json")).text).toBe("");
  });

  test("an untouched vault stays untouched by every read and by the write verbs that find nothing", () => {
    const setup = tempVault();
    const run = (...args: string[]) => runCli(setup.env, ...args);
    expect(data(run("memt", "brief", "--json"))).toEqual({ subcommand: "brief", text: "", standing: [], recent: [], lessons: [], question: null, truncated: false });
    expect(run("memt", "brief").stdout).toBe("0 engrams\n");
    expect(data(run("memt", "status", "--json")).engrams).toEqual({ active: 0, fading: 0, dormant: 0, standing: 0, lessons: 0, links: 0, open_questions: 0, capped: false });
    expect(data(run("memt", "engram", "list", "--json"))).toEqual({ subcommand: "experience.list", experiences: [], total: 0 });
    expect(data(run("memt", "engram", "search", "anything", "--json"))).toEqual({ subcommand: "experience.search", query: "anything", hits: [] });
    expect(data(run("memt", "questions", "--json"))).toEqual({ subcommand: "questions", open: [], shown: null });
    expect(data(run("memt", "dream", "--json"))).toEqual({ subcommand: "dream", examined: 0, links_formed: 0, questions_queued: 0, questions_retired: 0, purged: 0 });
    expect(data(run("memt", "recall", "anything", "--json")).items).toEqual([]);
    for (const args of [
      ["engram", "trace", "--id", "exp_missing"],
      ["engram", "used", "--ids", "exp_missing", "--session", "s"],
      ["engram", "standing", "--id", "exp_missing", "--on"],
      ["engram", "link", "--from", "exp_a", "--to", "exp_b", "--relation", "supports"],
      ["answer", "--question", "q_missing", "--verdict", "skip", "--session", "s"],
    ]) {
      const result = run("memt", ...args, "--json");
      expect(result.exitCode, args.join(" ")).toBe(1);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout).data.error).toBe("not_found");
    }
    expect(existsSync(registryOf(setup.vault))).toBe(false);
  });

  test("every new command honours the sensitivity ceiling", () => {
    const setup = tempVault();
    const run = (...args: string[]) => runCli(setup.env, ...args);
    const work = addEngram(run, "when the work runbook applies", "follow the work runbook", "--sensitivity", "work");
    const secret = addEngram(run, "when the private journal reminder fires", "write the private entry", "--sensitivity", "private");
    const pub = ["--ceiling", "public"];

    const used = data(run("memt", "engram", "used", "--ids", `${work},${secret}`, "--session", "s1", "--ceiling", "work", "--json"));
    expect(used).toMatchObject({ reinforced: [work], unknown: [secret], links_formed: 0 });
    expect(run("memt", "engram", "used", "--ids", secret, "--session", "s2", "--ceiling", "work", "--json").exitCode).toBe(1);
    expect(data(run("memt", "engram", "trace", "--id", secret, "--json")).trace.useCount).toBe(0);

    for (const args of [
      ["engram", "trace", "--id", work, ...pub],
      ["engram", "standing", "--id", work, "--on", ...pub],
      ["engram", "link", "--from", work, "--to", secret, "--relation", "supports", "--ceiling", "work"],
      ["engram", "verify", work, ...pub],
    ]) {
      const result = run("memt", ...args, "--json");
      expect(result.exitCode, args.join(" ")).toBe(1);
      expect(JSON.parse(result.stdout).data.error).toBe("not_found");
    }
    expect(data(run("memt", "engram", "trace", "--id", work, "--json")).trace.standing).toBe(false);

    data(run("memt", "engram", "link", "--from", work, "--to", secret, "--relation", "contradicts", "--json"));
    expect(data(run("memt", "engram", "trace", "--id", work, "--ceiling", "work", "--json")).links).toEqual([]);
    expect(data(run("memt", "engram", "trace", "--id", work, "--json")).links).toHaveLength(1);

    const workBrief = data(run("memt", "brief", "--ceiling", "work", "--json"));
    expect(workBrief.recent.map((e: Json) => e.id)).toEqual([work]);
    expect(workBrief.text).not.toContain("private entry");
    expect(data(run("memt", "brief", ...pub, "--json")).text).toBe("");
    expect(data(run("memt", "engram", "list", ...pub, "--json")).total).toBe(0);
    const recall = data(run("memt", "recall", "private journal", "--ceiling", "work", "--json"));
    expect((recall.items as Json[]).some(item => item.experience?.id === secret)).toBe(false);
  });

  test("argument errors exit 2 on stderr with nothing on stdout, even with --json", () => {
    const setup = tempVault();
    for (const [args, message] of [
      [["engram"], "memt engram <add|list|search|history|verify|used|standing|trace|link> [options] [--json]"],
      [["engram", "forget"], "memt engram <add|list|search|history|verify|used|standing|trace|link> [options] [--json]"],
      [["engram", "used", "--ids", "exp_a"], "memt engram used --ids ID[,ID...] --session KEY [--domain D --scope-key S] [--ceiling L] [--json]"],
      [["engram", "used", "--session", "s"], "memt engram used --ids ID[,ID...] --session KEY [--domain D --scope-key S] [--ceiling L] [--json]"],
      [["engram", "used", "--ids", ",", "--session", "s"], "invalid --ids (expected 1 to 100 comma-separated engram ids)"],
      [["engram", "used", "--ids", Array.from({ length: 101 }, (_, i) => `exp_${i}`).join(","), "--session", "s"], "invalid --ids (expected 1 to 100 comma-separated engram ids)"],
      [["engram", "used", "--ids", "exp_a", "--session", " "], "invalid --session (expected 1 to 200 characters)"],
      [["engram", "standing", "--id", "exp_a"], "memt engram standing --id ID (--on|--off) [--ceiling L] [--json]"],
      [["engram", "standing", "--id", "exp_a", "--on", "--off"], "memt engram standing --id ID (--on|--off) [--ceiling L] [--json]"],
      [["engram", "trace"], "memt engram trace --id ID [--ceiling L] [--json]"],
      [["engram", "link", "--from", "exp_a", "--to", "exp_b"], "memt engram link --from ID --to ID --relation supports|contradicts [--ceiling L] [--json]"],
      [["engram", "link", "--from", "exp_a", "--to", "exp_b", "--relation", "co_activated"], "invalid --relation (expected supports|contradicts)"],
      [["engram", "link", "--from", "exp_a", "--to", "exp_a", "--relation", "supports"], "--from and --to must name two different engrams"],
      [["engram", "trace", "--id", "exp_a", "--ceiling", "secret"], "invalid --ceiling (expected public|work|personal|private)"],
      [["answer", "--question", "q", "--session", "s"], "memt answer --question ID (--text T | --verdict still_true|changed|no_longer_true|unsure|skip) [--replacement-recommendation R] --session KEY [--ceiling L] [--json]"],
      [["answer", "--question", "q", "--text", "t", "--verdict", "skip", "--session", "s"], "memt answer --question ID (--text T | --verdict still_true|changed|no_longer_true|unsure|skip) [--replacement-recommendation R] --session KEY [--ceiling L] [--json]"],
      [["answer", "--question", "q", "--verdict", "skip"], "memt answer --question ID (--text T | --verdict still_true|changed|no_longer_true|unsure|skip) [--replacement-recommendation R] --session KEY [--ceiling L] [--json]"],
      [["answer", "--question", "q", "--verdict", "maybe", "--session", "s"], "invalid --verdict (expected still_true|changed|no_longer_true|unsure|skip)"],
      [["answer", "--question", "q", "--verdict", "changed", "--session", "s"], "--replacement-recommendation goes with --verdict changed, and only with it"],
      [["answer", "--question", "q", "--verdict", "unsure", "--replacement-recommendation", "r", "--session", "s"], "--replacement-recommendation goes with --verdict changed, and only with it"],
      [["questions", "extra"], "memt questions [--scope-key S] [--domain D] [--ceiling L] [--limit N] [--json]"],
      [["questions", "--limit", "21"], "invalid --limit (expected 1..20)"],
      [["dream", "now"], "memt dream [--ceiling L] [--json]"],
      [["brief", "--max-chars", "199"], "invalid --max-chars (expected 200..20000)"],
      [["brief", "--max-chars", "2k"], "invalid --max-chars (expected 200..20000)"],
    ] as const) {
      const result = runCli(setup.env, "memt", ...args, "--json");
      expect(result.exitCode, args.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toStartWith(`error: ${message}\nusage: kizuki memt <status|recall|engram|questions|answer|dream|brief|sync|snapshot|deploy-check>`);
    }
    expect(existsSync(registryOf(setup.vault))).toBe(false);
  });

  test("help covers every memt subcommand and says questions counts a showing", () => {
    const env = isolatedEnv();
    const main = runCli(env, "help", "memt");
    expect(main.exitCode).toBe(0);
    for (const example of ["memt engram used", "memt engram trace", "memt questions", "memt answer", "memt dream", "memt brief"]) {
      expect(main.stdout).toContain(example);
    }
    for (const sub of ["status", "recall", "engram", "questions", "answer", "dream", "brief", "sync", "snapshot", "deploy-check"]) {
      const help = runCli(env, "memt", sub, "--help");
      expect(help.exitCode, sub).toBe(0);
      expect(help.stdout).toStartWith(`usage: kizuki memt ${sub}`);
      const structured = JSON.parse(runCli(env, "memt", sub, "--help", "--json").stdout) as Json;
      expect(structured.data.name).toBe(`memt ${sub}`);
      expect(structured.data.options).toEqual(JSON.parse(runCli(env, "help", "memt", "--json").stdout).data.options);
    }
    expect(runCli(env, "memt", "experience", "--help").stdout).toBe(runCli(env, "memt", "engram", "--help").stdout);
    expect(runCli(env, "memt", "questions", "--help").stdout).toContain("showing it counts as one surfacing");
    expect(runCli(env, "memt", "dream", "--help").stdout).toContain("never marks lived time");
    expect(runCli(env, "memt", "brief", "--help").stdout).toContain("read-only");
    const unknown = runCli(env, "memt", "forget", "--help");
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stdout).toBe("");
  });
});
