import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemtEngine, buildMinimalSafetensorsBuffer, openMemtRegistryDb, validateMemTSnapshotFile,
  type MemTClient, type MemtHybridRecallInput,
} from "../src/index";

// Only the model is synthetic. Save and restore training text through real
// snapshot files so the answers identify which documents actually loaded.
async function withPartition(run: (fixture: ReturnType<typeof setup>) => Promise<void>) {
  const vault = mkdtempSync(join(tmpdir(), "memt-domain-"));
  const fixture = setup(vault);
  try { await run(fixture); }
  finally { await fixture.engine.close(); rmSync(vault, { recursive: true, force: true }); }
}

function setup(vaultPath: string, dbPath?: string) {
  const identity = { config_sha256: "a".repeat(64) };
  const epoch = "synthetic";
  const state = { imports: 0, trained: [] as string[], denied: "", onQuery: () => {}, onSave: () => {} };
  const client = {
    async getCapabilities() { return { epoch }; },
    async getIdentity() { return identity; },
    async createSession() {
      let text = "";
      const session = crypto.randomUUID();
      return {
        sessionId: session, epoch, identity, capabilities: { epoch }, lease: "held", isClosed: false,
        async loadSnapshot({ name, path }: { name: string; path: string }) {
          state.imports++;
          const loaded = validateMemTSnapshotFile(path);
          if (!loaded.ok) throw new Error("Missing synthetic snapshot");
          text = loaded.metadata["text"]!;
          return { session, epoch, snapshotName: name, snapshotPath: path };
        },
        async ingestDocument(doc: string) { state.trained.push(doc); text += doc; return { session, epoch, tokensCommitted: 10 }; },
        async saveSnapshot({ name, path }: { name: string; path: string }) {
          state.onSave();
          writeFileSync(path, buildMinimalSafetensorsBuffer({ identity: identity.config_sha256, extraMetadata: { text } }));
          return { session, epoch, snapshotName: name, snapshotPath: path };
        },
        async query() { state.onQuery(); return { text }; },
        async close() { this.isClosed = true; },
      };
    },
  };
  const open = (readOnly: boolean) => new MemtEngine({ vaultPath, readOnly, ...(dbPath ? { dbPath } : {}), env: {}, client: client as unknown as MemTClient });
  const engine = open(false);
  const add = (domain: string) => engine.experiences.recordExperience({
    domain, scope_key: "general", sensitivity: "work", condition: "needle",
    recommendation: domain + " procedure", citations: ["event:" + domain],
  }).experience;
  const partition = { partitionKey: "beta", sensitivityCeiling: "work" } as const;
  const request: MemtHybridRecallInput = {
    ...partition, query: "needle", refreshEvidence: () => {
      const current = state.denied;
      return ({ citations }) => !citations.includes(current);
    },
  };
  return { engine, add, partition, request, state, reopen: (readOnly = true) => open(readOnly) };
}

test("a custom partition name neither proves nor limits its actual member domain", () =>
  withPartition(async ({ engine, add, partition, request, state, reopen }) => {
    add("alpha");
    expect((await engine.internalizePartition({ ...partition, domain: "alpha" })).internalized).toBeTrue();
    await engine.close();
    const reader = reopen();
    try {
      const foreign = await reader.recall({ ...request, domain: "beta" });
      expect(foreign.experienceCount).toBe(0);
      expect(JSON.stringify(foreign)).not.toContain("alpha procedure");
      const scoped = await reader.recall({ ...request, domain: "alpha", scopeKey: "general" });
      expect(scoped.synthesis?.source).toBe("local-experience-distill");
      expect(state.imports).toBe(0);
      const matching = await reader.recall({ ...request, domain: "alpha" });
      expect(matching.synthesis?.source).toBe("memt-native-gpu");
      expect(matching.synthesis?.text).toContain("alpha procedure");
    } finally { await reader.close(); }
  }));

test("direct filtered recall needs a registered generation and stays local for a scope", () =>
  withPartition(async ({ engine, add, partition, state }) => {
    add("beta");
    const request = { ...partition, query: "needle", domain: "beta" };
    expect((await engine.recall(request)).synthesis?.source).toBe("local-experience-distill");
    expect((await engine.internalizePartition({ ...partition, domain: "beta" })).internalized).toBeTrue();
    const scoped = await engine.recall({ ...request, scopeKey: "general" });
    expect(scoped.synthesis?.source).toBe("local-experience-distill");
    expect(state.imports).toBe(0);
  }));

test("failed sync preserves the previous domain and mixed generations need unfiltered recall", () =>
  withPartition(async ({ engine, add, partition, request, state }) => {
    add("alpha");
    const previous = await engine.internalizePartition({ ...partition, domain: "alpha" });
    expect(previous.internalized).toBeTrue();
    const pending = add("beta");
    const writer = openMemtRegistryDb(engine.config.registryPath);
    try {
      writer.run("CREATE TRIGGER refuse BEFORE UPDATE OF internalized_in_snapshot ON experiences " +
        "WHEN OLD.domain='beta' BEGIN SELECT RAISE(IGNORE); END");
      expect((await engine.internalizePartition({ ...partition, domain: "beta" })).internalized).toBeFalse();
      expect(engine.snapshots.getSnapshot("beta")).toEqual(previous.snapshotRecord!);
      expect(engine.experiences.getExperience(pending.id)?.internalized_in_snapshot).toBeNull();
      expect((await engine.recall({ ...request, domain: "alpha" })).synthesis?.source).toBe("memt-native-gpu");
      writer.run("DROP TRIGGER refuse");
    } finally { writer.close(); }
    expect((await engine.internalizePartition({ ...partition, domain: "beta" })).internalized).toBeTrue();
    const before = state.imports;
    for (const domain of ["alpha", "beta"]) {
      expect((await engine.recall({ ...request, domain })).synthesis?.source).toBe("local-experience-distill");
    }
    expect(state.imports).toBe(before);
    const all = await engine.recall(request);
    expect(all.synthesis?.source).toBe("memt-native-gpu");
    expect(all.synthesis?.text).toContain("alpha procedure");
    expect(all.synthesis?.text).toContain("beta procedure");
  }));

test("a summary without member rows cannot certify a domain", () =>
  withPartition(async ({ engine, partition, request, state }) => {
    const saved = await engine.internalizePartition({
      ...partition, domain: "alpha", summaryTexts: ["unclassified summary"], sourceIds: ["event:chapter"],
    });
    expect(saved.internalized).toBeTrue();
    expect((await engine.recall({ ...request, domain: "beta" })).synthesis).toBeNull();
    expect(state.imports).toBe(0);
    expect((await engine.recall(request)).synthesis?.text).toContain("unclassified summary");
  }));

for (const change of ["grant", "member", "file"]) {
  test("custom partition recall checks the live " + change + " after querying", () =>
    withPartition(async ({ engine, add, partition, request, state }) => {
      const member = add("alpha");
      const saved = await engine.internalizePartition({ ...partition, domain: "alpha" });
      expect(saved.internalized).toBeTrue();
      state.onQuery = () => {
        if (change === "grant") state.denied = "event:alpha";
        if (change === "member") {
          const writer = openMemtRegistryDb(engine.config.registryPath);
          try { writer.query("UPDATE experiences SET domain='beta' WHERE id=?").run(member.id); }
          finally { writer.close(); }
        }
        if (change === "file") writeFileSync(saved.snapshotPath!, "replaced");
      };
      const result = await engine.recall({ ...request, domain: "alpha" });
      expect(state.imports).toBe(1);
      expect(result.synthesis?.source).not.toBe("memt-native-gpu");
      if (change !== "file") expect(JSON.stringify(result)).not.toContain("alpha procedure");
    }));
}

for (const inherit of [false, true]) {
  test("domain eligibility cannot be inferred from rows alongside a summary, inherited=" + inherit, () =>
    withPartition(async ({engine, add, partition, request, reopen}) => {
      add("alpha");
      const first = await engine.internalizePartition({
        ...partition, domain:"alpha", sourceIds:["event:summary"], summaryTexts:["distinct free text"],
      });
      expect(first.internalized).toBeTrue();
      if (inherit) {
        engine.experiences.recordExperience({
          domain:"alpha", scope_key:"later", condition:"needle later", recommendation:"two", sensitivity:"work",
        });
        expect((await engine.internalizePartition({...partition, domain:"alpha"})).internalized).toBeTrue();
      }
      expect(readFileSync(first.snapshotPath!+".proof").byteLength).toBe(64);
      await engine.close();
      const reader = reopen();
      try {
        expect((await reader.recall(request)).synthesis?.text).toContain("distinct free text");
        const local = await reader.recall({...request,domain:"alpha"});
        expect(local.synthesis?.source).toBe("local-experience-distill");
        expect(JSON.stringify(local)).not.toContain("distinct free text");
      } finally { await reader.close(); }
    }));
}

test("unlabelled receipts support an unfiltered restore but cannot establish a domain", () =>
  withPartition(async ({engine,add,partition,request}) => {
    add("alpha");
    const saved = await engine.internalizePartition({...partition,domain:"alpha"});
    expect(saved.internalized).toBeTrue();
    const record = engine.snapshots.getSnapshot(partition.partitionKey)!;
    const hash = (bytes: string | Buffer) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const old = hash(JSON.stringify(["memt.snapshot/v1",record,hash(readFileSync(saved.snapshotPath!)),
      engine.snapshots.memberDigest(record.snapshot_name)]));
    writeFileSync(saved.snapshotPath!+".proof",old);
    expect((await engine.recall(request)).synthesis?.source).toBe("memt-native-gpu");
    expect((await engine.recall({...request,domain:"alpha"})).synthesis?.source).toBe("local-experience-distill");
  }));

function note(engine: MemtEngine, word: string, verification = "first assessment") {
  return engine.experiences.recordExperience({
    domain: "alpha", scope_key: word, condition: "needle " + word, recommendation: word + " procedure",
    outcome: "verified", sensitivity: "work", verification, citations: ["event:" + word],
  }).experience;
}

test("a corrected generation trains from current rows after restart, retaining unchanged members and both files", () =>
  withPartition(async ({ engine, add, request, state, reopen }) => {
    const input = { ...request, domain: "alpha", partitionKey: "alpha", eventWatermark: "original" };
    const first = note(engine, "first", "obsolete");
    const kept = note(engine, "kept");
    const original = await engine.internalizePartition(input);
    const bytes = readFileSync(original.snapshotPath!);
    const proof = readFileSync(original.snapshotPath! + ".proof");
    engine.experiences.markVerified(first.id, { confidence: 0.8 });
    expect(engine.snapshots.getSnapshot(input.partitionKey)).toEqual(original.snapshotRecord!);
    const later = note(engine, "later");
    const other = add("foreign");
    engine.experiences.recordOutcome(first.id, "verified", { verification: "interim" });
    engine.experiences.recordOutcome(first.id, "verified", { verification: "current", addCitations: ["event:new"] });
    expect(engine.snapshots.getSnapshot(input.partitionKey)?.taint_state).toBe("stale");
    expect((await engine.recall(input)).synthesis?.source).toBe("local-experience-distill");
    await engine.close();

    const writer = reopen(false);
    try {
      const rebuilt = await writer.internalizePartition(input);
      expect(rebuilt.internalized).toBeTrue();
      expect(state.imports).toBe(0);
      expect(new Set(rebuilt.experienceIds)).toEqual(new Set([first.id, kept.id, later.id]));
      expect(rebuilt.snapshotRecord?.taint_state).toBe("clean");
      expect(new Set(rebuilt.snapshotRecord?.source_ids)).toEqual(new Set(["event:first","event:kept","event:later","event:new"]));
      expect(writer.experiences.getExperience(other.id)?.internalized_in_snapshot).toBeNull();
      const answer = await writer.recall(input);
      expect(answer.synthesis?.source).toBe("memt-native-gpu");
      expect(answer.synthesis?.text).toContain("Verification: current");
      expect(answer.synthesis?.text).toContain("kept procedure");
      expect(answer.synthesis?.text).toContain("later procedure");
      expect(answer.synthesis?.text).not.toMatch(/obsolete|interim|foreign/);
      expect(readFileSync(original.snapshotPath!)).toEqual(bytes);
      expect(readFileSync(original.snapshotPath! + ".proof")).toEqual(proof);
      expect((await writer.internalizePartition(input)).internalized).toBeFalse();

      const merged = note(writer, "first", "duplicate with a longer verification");
      expect(merged.id).toBe(first.id);
      expect(writer.snapshots.getSnapshot(input.partitionKey)?.taint_state).toBe("stale");
      expect((await writer.internalizePartition(input)).internalized).toBeTrue();
      expect(state.trained.at(-1)).toContain("duplicate with a longer verification");
      expect(state.imports).toBe(1);
    } finally { await writer.close(); }
  }));

test("a correction cannot redistribute a hidden or revoked member, including during publication", () =>
  withPartition(async ({ engine, request, state }) => {
    const input = { ...request, partitionKey: "alpha", domain: "alpha" };
    const first = note(engine, "first");
    const kept = note(engine, "kept");
    const saved = await engine.internalizePartition(input);
    expect(saved.internalized).toBeTrue();
    engine.experiences.recordOutcome(first.id, "verified", { verification: "replacement" });
    state.denied = "event:kept";
    expect((await engine.internalizePartition(input)).internalized).toBeFalse();
    state.denied = "";
    expect((await engine.internalizePartition({ ...input, partitionKey: "another" })).internalized).toBeFalse();
    expect((await engine.internalizePartition({ ...input, sensitivityCeiling: "public" })).internalized).toBeFalse();
    expect(state.trained).toHaveLength(1);
    state.onSave = () => { state.denied = "event:first"; };
    expect((await engine.internalizePartition(input)).internalized).toBeFalse();
    expect(engine.snapshots.getSnapshot("alpha")?.taint_state).toBe("stale");
    expect(engine.experiences.getExperience(kept.id)?.internalized_in_snapshot).toBeNull();
    state.onSave = () => {};
    state.denied = "";
    expect((await engine.internalizePartition(input)).internalized).toBeTrue();
    expect(state.imports).toBe(0);
  }));

for (const why of ["alias", "summary", "support", "mixed", "proof", "file", "member", "stale", "purged"] as const) {
  test("a correction keeps an unproven generation in custody after " + why, () =>
    withPartition(async ({ engine, add, request, state }) => {
      const input = { ...request, partitionKey: why === "alias" ? "custom" : "alpha", domain: "alpha" };
      const first = note(engine, "first");
      let saved = await engine.internalizePartition({
        ...input, ...(why === "summary" ? { sourceIds: ["event:chapter"], summaryTexts: ["unclassified"] } : {}),
        ...(why === "support" ? { sourceIds: ["event:chapter"] } : {}),
      });
      if (why === "mixed") {
        add("other");
        saved = await engine.internalizePartition({ ...input, domain: "other" });
      }
      expect(saved.internalized).toBeTrue();
      const original = saved.snapshotRecord!;
      const calls = state.trained.length;
      const loads = state.imports;
      if (why === "proof") writeFileSync(saved.snapshotPath! + ".proof", "0".repeat(64));
      if (why === "file") writeFileSync(saved.snapshotPath!, buildMinimalSafetensorsBuffer({
        identity: original.identity_sha256, extraMetadata: { text: "unrelated" },
      }));
      if (why === "member") {
        const db = openMemtRegistryDb(engine.config.registryPath);
        try { db.query("UPDATE experiences SET condition='unrelated' WHERE id=?").run(first.id); }
        finally { db.close(); }
      }
      if (why === "stale") engine.snapshots.markStale(input.partitionKey);
      if (why === "purged") engine.snapshots.invalidateForPurgedSources(["event:first"]);
      const updated = engine.experiences.recordOutcome(first.id, "verified", { verification: "replacement" });
      expect(updated?.internalized_in_snapshot).toBe(original.snapshot_name);
      expect(engine.snapshots.getSnapshot(input.partitionKey)?.taint_state).toBe(why === "purged" ? "purged_invalidated" : "stale");
      if (why !== "purged") note(engine, "later");
      expect((await engine.internalizePartition(input)).internalized).toBeFalse();
      expect(state.trained).toHaveLength(calls);
      expect(state.imports).toBe(loads);
    }));
}

test("a failed correction or a failed publication leaves the whole generation retryable", () =>
  withPartition(async ({ engine, request }) => {
    const input = { ...request, partitionKey: "alpha", domain: "alpha" };
    const first = note(engine, "first");
    const kept = note(engine, "kept");
    const saved = await engine.internalizePartition(input);
    const db = openMemtRegistryDb(engine.config.registryPath);
    try {
      db.run("CREATE TRIGGER withhold BEFORE UPDATE OF internalized_in_snapshot ON experiences " +
        "WHEN OLD.scope_key='kept' BEGIN SELECT RAISE(IGNORE); END");
      const correct = () => engine.experiences.recordOutcome(first.id, "verified", { verification: "revision" });
      expect(correct).toThrow();
      expect(engine.snapshots.getSnapshot(input.partitionKey)).toEqual(saved.snapshotRecord!);
      expect(engine.experiences.getExperience(first.id)?.verification).toBe(first.verification);
      db.run("DROP TRIGGER withhold");
      expect(correct()?.internalized_in_snapshot).toBeNull();
      db.run("CREATE TRIGGER withhold BEFORE UPDATE OF internalized_in_snapshot ON experiences " +
        "WHEN OLD.scope_key='kept' BEGIN SELECT RAISE(IGNORE); END");
      expect((await engine.internalizePartition(input)).internalized).toBeFalse();
      expect(engine.snapshots.getSnapshot(input.partitionKey)?.taint_state).toBe("stale");
      for (const id of [first.id, kept.id]) expect(engine.experiences.getExperience(id)?.internalized_in_snapshot).toBeNull();
      db.run("DROP TRIGGER withhold");
      expect((await engine.internalizePartition(input)).internalized).toBeTrue();
    } finally { db.close(); }
  }));

test("a fresh rebuild never drops older rows at the ordinary 200-row training limit", () =>
  withPartition(async ({ engine, request, state }) => {
    const input = { ...request, partitionKey: "alpha", domain: "alpha" };
    const rows = Array.from({ length: 201 }, (_, i) => note(engine, "member" + i));
    expect((await engine.internalizePartition(input)).experienceIds).toHaveLength(200);
    expect((await engine.internalizePartition(input)).experienceIds).toHaveLength(1);
    engine.experiences.recordOutcome(rows[0]!.id, "verified", { verification: "replacement" });
    expect((await engine.internalizePartition(input)).experienceIds).toHaveLength(201);
    expect(state.imports).toBe(1);
    expect(state.trained.at(-1)?.match(/\[Procedure /g)).toHaveLength(201);
  }));

test("a retirement excludes obsolete text without discarding the surviving generation", () =>
  withPartition(async ({ engine, request, state }) => {
    const input = { ...request, partitionKey: "alpha", domain: "alpha" };
    const first = note(engine, "retired"), kept = note(engine, "kept");
    expect((await engine.internalizePartition(input)).internalized).toBeTrue();
    engine.experiences.recordOutcome(first.id, "superseded");
    const rebuilt = await engine.internalizePartition(input);
    expect(rebuilt.experienceIds).toEqual([kept.id]);
    expect(rebuilt.snapshotRecord?.source_ids).toEqual(["event:kept"]);
    expect(state.trained.at(-1)).not.toContain("retired");
    expect(state.imports).toBe(0);
  }));

for (const timing of ["during", "after"] as const) {
  test("rotating a writer registry " + timing + " save cannot publish retired evidence", async () => {
    const vault = mkdtempSync(join(tmpdir(), "memt-rotation-"));
    const path = (dir: string) => join(vault, dir, "registry.sqlite");
    const { engine, add, state, partition, reopen } = setup(vault, path("active"));
    const rotate = () => {
      renameSync(join(vault, "active"), join(vault, "retired"));
      renameSync(join(vault, "empty"), join(vault, "active"));
    };
    try {
      openMemtRegistryDb(path("empty")).close();
      add("beta");
      const allow = () => () => true;
      if (timing === "during") state.onSave = rotate;
      const result = await engine.internalizePartition({ ...partition, domain: "beta", refreshEvidence: allow })
        .catch((error: unknown) => { if (error instanceof Error && error.message.includes("registry changed")) return null; throw error; });
      if (timing === "after") {
        if (!result?.internalized) throw new Error("expected a registered snapshot");
        engine.assertSnapshotCurrent(result, "work", allow);
        rotate();
        expect(() => engine.assertSnapshotCurrent(result, "work", allow)).toThrow();
      } else {
        expect(result?.internalized ?? false).toBe(false);
        expect(engine.snapshots.getSnapshot("beta")).toBeNull();
      }
      expect(() => engine.registryRevision()).toThrow();
      const current = reopen();
      try {
        expect(current.snapshots.getSnapshot("beta")).toBeNull();
        expect(current.experiences.countExperiences().total).toBe(0);
      } finally { current.closeReader(); }
    } finally { await engine.close(); rmSync(vault, { recursive: true, force: true }); }
  });
}
