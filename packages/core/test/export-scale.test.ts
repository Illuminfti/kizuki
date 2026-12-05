import { afterEach, expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accept, exportVault, initVault, registerConnection, restoreVault, setSourceGrant } from "../src/index";
import * as grants from "../src/ledger/source-grants";
import { openLedger } from "../src/ledger/db";
import { loadCanonLimits } from "../src/vault/canon-limits";
import { listCanonPagesReport } from "../src/vault/pages";
import { serializePage } from "../src/vault/frontmatter";
import { ulid } from "../src/util/ulid";
import { OwnedDirectory } from "../src/util/owned-directory";
import { validEvent } from "./fixtures";

setDefaultTimeout(120_000);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const policy = {
  purposes: ["capture", "recall", "session", "derive", "extract", "export"],
  allowed_fields: ["text", "subjects", "attachments", "metadata"],
  retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "private",
};

test("export keeps ownership rechecks bounded without a progress listener", () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-export-rechecks-"));
  dirs.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  mkdirSync(join(vault, "facts"), { recursive: true });
  for (let index = 0; index < 128; index++) {
    writeFileSync(join(vault, "facts", `note-${index}.md`), serializePage({
      data: { id: `fact:note-${index}`, type: "fact", title: "Synthetic note", status: "active", sensitivity: "private", taint: "clean", sources: [] },
      body: "Synthetic evidence.\n",
    }));
  }
  const db = openLedger(":memory:");
  const inspect = spyOn(OwnedDirectory.prototype, "assertCurrent");
  try {
    const manifest = exportVault(db, vault, join(root, "backup"));
    expect(Object.keys(manifest.files).filter(path => path.startsWith("vault/facts/"))).toHaveLength(128);
    expect(inspect.mock.calls.length).toBeLessThan(100);
  } finally { inspect.mockRestore(); db.close(); }
});

test("export inspects each source grant once, not once per event, and finishes quickly", () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-export-scale-"));
  dirs.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
  try {
    const keys = [ulid(), ulid(), ulid()];
    for (const key of keys) {
      registerConnection(db, "kizuki.fixture", key);
      setSourceGrant(db, { source_key: key, expected_revision: 0, operation_id: `grant-${key}`, policy });
    }
    db.transaction(() => {
      for (let i = 0; i < 3000; i++) {
        const result = accept(db, { ...validEvent(), connector_id: "kizuki.fixture", source_record_id: `record-${i}`, text: `Synthetic evidence ${i}.` }, { source: { source_key: keys[i % 3]!, expected_revision: 1 } });
        if (result.status !== "stored") throw new Error("fixture event was not stored");
      }
    })();
    const inspect = spyOn(grants, "inspectSourceGrant");
    const started = performance.now();
    const manifest = exportVault(db, vault, join(root, "backup"));
    const seconds = (performance.now() - started) / 1000;
    expect(manifest.files["ledger/events.jsonl"]?.count).toBe(3000);
    expect(inspect.mock.calls.length).toBeLessThanOrEqual(10);
    expect(seconds).toBeLessThan(20);
    inspect.mockRestore();
    const restoreStarted = performance.now();
    restoreVault(join(root, "backup"), join(root, "restored"));
    expect((performance.now() - restoreStarted) / 1000).toBeLessThan(20);
  } finally { db.close(); }
});


test("canon above the default byte budget round-trips with canon-only limits before mandatory rebuilding", () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-export-canon-resources-"));
  dirs.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  writeFileSync(join(vault, ".kizuki", "serve.toml"), '[canon]\nmax_live_pages = 100\nmax_scan_bytes = 268435456\n[model]\nbase_url = "https://model.invalid"\nsecret_ref = "env:SYNTHETIC_KEY"\n');
  mkdirSync(join(vault, "facts"), { recursive: true });
  for (let index = 0; index < 170; index++) {
    writeFileSync(join(vault, "facts", `large-${index}.md`), serializePage({
      data: { id: `fact:large-${index}`, type: "fact", title: "Synthetic note", status: "archived", sensitivity: "private", taint: "clean", sources: [] },
      body: "x".repeat(1_000_000),
    }));
  }
  expect(listCanonPagesReport(vault).scanned_bytes).toBeGreaterThan(163_840_000);
  const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
  try {
    const backup = join(root, "backup");
    const manifest = exportVault(db, vault, backup);
    expect(manifest.files["canon/limits.json"]?.count).toBe(1);
    const restored = join(root, "restored");
    restoreVault(backup, restored, { rebuildDerived(_db, staging) {
      expect(loadCanonLimits(staging).walk_bytes).toBe(268435456);
      expect(listCanonPagesReport(staging).truncated).toBe(false);
    } });
    expect(loadCanonLimits(restored)).toEqual(loadCanonLimits(vault));
    expect(listCanonPagesReport(restored).pages).toHaveLength(170);
    expect(readFileSync(join(restored, ".kizuki", "serve.toml"), "utf8")).not.toMatch(/model|secret|endpoint/i);
    expect(readFileSync(join(restored, "facts", "large-0.md"))).toEqual(readFileSync(join(vault, "facts", "large-0.md")));
  } finally { db.close(); }
});


test("malformed backup canon limits refuse publication without echoing untrusted content", () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-export-canon-invalid-"));
  dirs.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  const db = openLedger(":memory:");
  try {
    const backup = join(root, "backup");
    const manifest = exportVault(db, vault, backup);
    const content = Buffer.from('{"live_pages": "synthetic marker"');
    writeFileSync(join(backup, "canon", "limits.json"), content);
    manifest.files["canon/limits.json"] = {
      count: 1, mode: 0o600, size: content.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
    };
    const { manifest_sha256: _hash, ...unsigned } = manifest;
    writeFileSync(join(backup, "manifest.json"), `${JSON.stringify({ ...unsigned,
      manifest_sha256: new Bun.CryptoHasher("sha256").update(`${JSON.stringify(unsigned, null, 2)}\n`).digest("hex"),
    }, null, 2)}\n`);
    let refusal: unknown;
    const destination = join(root, "restored");
    try { restoreVault(backup, destination); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe("backup canon limits are invalid");
    expect((refusal as Error).message).not.toContain("synthetic marker");
    expect(existsSync(destination)).toBe(false);
    expect(readdirSync(root).filter(name => name.endsWith(".partial"))).toEqual([]);
  } finally { db.close(); }
});

test("export still rejects disallowed event fields and tampered small JSONL streams after scale optimizations", () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-export-regression-"));
  dirs.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
  try {
    const key = ulid();
    registerConnection(db, "kizuki.fixture", key);
    setSourceGrant(db, {
      source_key: key,
      expected_revision: 0,
      operation_id: "grant-full",
      policy,
    });
    db.transaction(() => {
      for (let i = 0; i < 64; i++) {
        const res = accept(
          db,
          {
            ...validEvent(),
            connector_id: "kizuki.fixture",
            source_record_id: `rec-${i}`,
            text: `Synthetic record ${i}`,
            subjects: i === 63 ? [{ subject_id: "person:ada", role: "from", display_name: "Ada" }] : [],
            attachments: [],
            metadata: {},
          },
          { source: { source_key: key, expected_revision: 1 } },
        );
        if (res.status !== "stored") throw new Error("expected stored");
      }
    })();

    // Narrow the grant to disallow subjects: SQL disallowed-field check must still refuse export.
    setSourceGrant(db, {
      source_key: key,
      expected_revision: 1,
      operation_id: "grant-no-subjects",
      policy: { ...policy, allowed_fields: ["text"] },
    });
    expect(() => exportVault(db, vault, join(root, "refused-backup"))).toThrow();
    expect(existsSync(join(root, "refused-backup"))).toBe(false);

    // Re-allow subjects, export cleanly, and verify small-stream tamper detection + zero temp spool leakage.
    setSourceGrant(db, {
      source_key: key,
      expected_revision: 2,
      operation_id: "grant-restore-subjects",
      policy,
    });
    const backup = join(root, "good-backup");
    exportVault(db, vault, backup);
    const spoolsBefore = readdirSync(tmpdir()).filter(name => name.startsWith("kizuki-restore-jsonl-"));
    const restored = join(root, "restored-ok");
    const report = restoreVault(backup, restored);
    expect(report.events).toBe(64);
    expect(readdirSync(tmpdir()).filter(name => name.startsWith("kizuki-restore-jsonl-"))).toEqual(spoolsBefore);

    // Tamper a small stream (<= 4 MiB, verified in-memory) without updating manifest hash.
    const grantsFile = join(backup, "ledger", "source_grants.jsonl");
    const original = readFileSync(grantsFile);
    writeFileSync(grantsFile, Buffer.concat([original, Buffer.from(" ")]));
    expect(() => restoreVault(backup, join(root, "restored-tampered"))).toThrow();
    expect(existsSync(join(root, "restored-tampered"))).toBe(false);
  } finally { db.close(); }
});

test("bulk restore restores all event triggers, secondary indexes, compat proposals, and fresh partition metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-restore-bulk-invariants-"));
  dirs.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
  try {
    const key = ulid();
    registerConnection(db, "kizuki.fixture", key);
    setSourceGrant(db, {
      source_key: key,
      expected_revision: 0,
      operation_id: "grant-bulk",
      policy,
    });
    const eventIds: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 80; i++) {
        const res = accept(
          db,
          {
            ...validEvent(),
            connector_id: "kizuki.fixture",
            source_record_id: `bulk-${i}`,
            text: `Bulk restore invariant event ${i} `.repeat(40),
          },
          { source: { source_key: key, expected_revision: 1 } },
        );
        if (res.status !== "stored") throw new Error("expected stored");
        eventIds.push(res.event.event_id);
      }
    })();

    const expectedIndexes = db
      .query<{ name: string; sql: string }, []>(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='events' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
    const expectedTriggers = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('events_identity_insert','events_identity_update','native_owner_hash_insert','native_owner_hash_update') ORDER BY name",
      )
      .all()
      .map((row) => row.name);

    const backup = join(root, "backup");
    const manifest = exportVault(db, vault, backup);
    // events.jsonl > 128 KiB and <= 4 MiB exercises the widened inline path.
    expect(manifest.files["ledger/events.jsonl"]!.size).toBeGreaterThan(131_072);
    expect(manifest.files["ledger/events.jsonl"]!.size).toBeLessThan(4_194_304);

    const spoolsBefore = readdirSync(tmpdir()).filter((name) => name.startsWith("kizuki-restore-jsonl-"));
    const restored = join(root, "restored");
    const report = restoreVault(backup, restored);
    expect(report.events).toBe(80);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("kizuki-restore-jsonl-"))).toEqual(spoolsBefore);

    const restoredDb = openLedger(join(restored, ".kizuki", "kizuki.db"));
    try {
      const actualIndexes = restoredDb
        .query<{ name: string; sql: string }, []>(
          "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='events' AND sql IS NOT NULL ORDER BY name",
        )
        .all();
      const actualTriggers = restoredDb
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('events_identity_insert','events_identity_update','native_owner_hash_insert','native_owner_hash_update') ORDER BY name",
        )
        .all()
        .map((row) => row.name);
      expect(actualIndexes).toEqual(expectedIndexes);
      expect(actualTriggers).toEqual(expectedTriggers);
      expect(restoredDb.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(restoredDb.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
      const partition = restoredDb
        .query<{ principal_id: string; reserved_at: string }, []>(
          "SELECT principal_id, reserved_at FROM world_view_partitions WHERE partition_id = 0",
        )
        .get();
      expect(partition?.principal_id).toBe("owner");
      expect(typeof partition?.reserved_at).toBe("string");
      expect(partition!.reserved_at.length).toBeGreaterThan(10);
    } finally {
      restoredDb.close();
    }
  } finally {
    db.close();
  }
});
