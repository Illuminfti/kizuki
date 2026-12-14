import { expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { pendingWorldCanonClaims, worldCanonPath, worldClaimHandle } from "../../src/canon/world-materialization";
import { runCanonWritePass } from "../../src/serve/write-pass";
import { QUARANTINE_FAILURES, recordStuckPage } from "../../src/serve/write-quarantine";
import type { ProducerPort } from "../../src/contracts/producer";
import { canonicalJson, sha256Hex } from "../../src/util/hash";
import { worldSeed } from "../helpers/world-seed";
import { budget, canonFixture } from "./helpers";

const NOOP_PRODUCER: ProducerPort = {
  descriptor: {
    id: "kizuki.producer.fixture",
    kind: "producer",
    contract: "kizuki.producer/v1",
    contract_minor: 1,
    supports: ["model"],
    requires_lease: false,
    optional_package: null,
  },
  health: async () => ({ status: "ready", detail: {} }),
  close: async () => {},
  produce: async () => ({
    status: "ok",
    claims: [],
    usage: { calls: 0, input_tokens: 0, output_tokens: 0 },
    dropped: [],
  }),
};

function hex32(tag: string): string {
  return createHash("sha256").update(tag).digest("hex").slice(0, 32);
}

/**
 * Bulk-seeds `handleCount` distinct world handles, each with `claimsPerHandle`
 * live unwritten `world_typed` claims backed by the seeded source event, and
 * returns their 32-hex handles.
 */
function seedBulkWorldHandles(
  db: Database,
  templateClaimId: string,
  handleCount: number,
  claimsPerHandle: number,
  prefix: string,
): string[] {
  const tplClaim = db
    .query<Record<string, unknown>, [string]>("SELECT * FROM claims WHERE claim_id = ?")
    .get(templateClaimId)!;
  const tplSem = db
    .query<{ schema: string; payload: string }, [string]>(
      "SELECT schema, payload FROM claim_v2_semantics WHERE claim_id = ?",
    )
    .get(templateClaimId)!;
  const tplSup = db
    .query<{ anchors: string; source_key: string; grant_revision: number; admission: string; admitted_at: string; support_origin: string }, [string]>(
      "SELECT anchors, source_key, grant_revision, admission, admitted_at, support_origin FROM claim_v2_support WHERE claim_id = ? LIMIT 1",
    )
    .get(templateClaimId)!;
  const tplSupEvent = db
    .query<{ event_id: string; event_content_hash: string }, [string]>(
      `SELECT se.event_id, se.event_content_hash
         FROM claim_v2_support_events se
         JOIN claim_v2_support s USING(support_key)
        WHERE s.claim_id = ? LIMIT 1`,
    )
    .get(templateClaimId)!;

  const basePayload = JSON.parse(tplSem.payload) as Record<string, unknown>;
  const baseSubject = basePayload["subject"] as { kind: "supplied"; id: string; namespace: { connector_id: string; source_key: string } };
  const rawNamespace = canonicalJson(baseSubject.namespace);

  const insertHandle = db.query("INSERT INTO semantic_handles(handle_id) VALUES (?)");
  const insertBinding = db.query(
    "INSERT INTO semantic_bindings(raw_kind, raw_namespace, raw_id, handle_id) VALUES ('supplied', ?, ?, ?)",
  );
  const insertClaim = db.query(`
    INSERT INTO claims(
      claim_id, kind, target, subject, predicate, object, polarity, body, body_hash,
      frontmatter, provenance, subjects, producer, model_ref, authority, confidence,
      sensitivity, taint, status, receipt_id, superseded_by, valid_from, valid_to,
      asserted_at, created_at, retracted_at, is_world_typed
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'live',NULL,NULL,?,?,?,?,NULL,1)
  `);
  const insertSemantic = db.query(`
    INSERT INTO claim_v2_semantics(
      claim_id, semantic_key, schema, discriminator, subject_kind, subject_id,
      predicate, object_kind, polarity, temporal_basis, valid_from, valid_to, payload
    ) VALUES (?,?,?,'assertion','supplied',?,'concept.definition','literal','positive','unknown',NULL,NULL,?)
  `);
  const insertSupport = db.query(`
    INSERT INTO claim_v2_support(
      support_key, claim_id, anchors, source_key, grant_revision, admission, admitted_at, support_origin
    ) VALUES (?,?,?,?,?,?,?,?)
  `);
  const insertSupportEvent = db.query(
    "INSERT INTO claim_v2_support_events(support_key, event_id, event_content_hash) VALUES (?,?,?)",
  );

  const handles: string[] = [];
  db.transaction(() => {
    for (let h = 0; h < handleCount; h++) {
      const handle = hex32(`${prefix}-handle-${h}`);
      const rawId = `${prefix}:subj:${h}`;
      handles.push(handle);
      insertHandle.run(handle);
      insertBinding.run(rawNamespace, rawId, handle);
      for (let c = 0; c < claimsPerHandle; c++) {
        // Prefix claim IDs with "00" so quarantined claims sort BEFORE the healthy tail in claim_id order.
        const claimId = `00${prefix}_${String(h).padStart(5, "0")}_${c}`;
        const semKey = sha256Hex(`${prefix}-sem-${h}-${c}`);
        const supKey = sha256Hex(`${prefix}-sup-${h}-${c}`);
        const body = `Quarantined assertion ${prefix} ${h}-${c}`;
        const payload = JSON.stringify({
          ...basePayload,
          subject: { ...baseSubject, id: rawId },
          predicate: "concept.definition",
          object: { kind: "literal", value: body },
        });
        insertClaim.run(
          claimId,
          tplClaim["kind"] as string,
          null,
          null,
          null,
          null,
          "positive",
          body,
          sha256Hex(body),
          "{}",
          tplClaim["provenance"] as string,
          "[]",
          tplClaim["producer"] as string,
          tplClaim["model_ref"] as string | null,
          tplClaim["authority"] as string,
          tplClaim["confidence"] as number,
          tplClaim["sensitivity"] as string,
          tplClaim["taint"] as string,
          tplClaim["valid_from"] as string | null,
          tplClaim["valid_to"] as string | null,
          tplClaim["asserted_at"] as string,
          tplClaim["created_at"] as string,
        );
        insertSemantic.run(claimId, semKey, tplSem.schema, rawId, payload);
        insertSupport.run(
          supKey,
          claimId,
          tplSup.anchors,
          tplSup.source_key,
          tplSup.grant_revision,
          tplSup.admission,
          tplSup.admitted_at,
          tplSup.support_origin,
        );
        insertSupportEvent.run(supKey, tplSupEvent.event_id, tplSupEvent.event_content_hash);
      }
    }
  })();
  return handles;
}

test("2,000 quarantined handles do not cause O(N) JS rescans or starve pendingWorldCanonClaims and writePass", async () => {
  const f = canonFixture();
  try {
    const healthy = await worldSeed(f.db, {
      label: "HealthyTarget",
      discover: false,
      predicates: [
        { predicate: "concept.definition", object: { kind: "literal", value: "HealthyTarget is unquarantined." } },
      ],
    });
    const healthyHandle = worldClaimHandle(f.db, healthy.claims[0]!)!;
    const quarantinedHandles = seedBulkWorldHandles(f.db, healthy.claims[0]!, 2_000, 3, "q");
    const excluded = new Set(quarantinedHandles);

    // Count SQL queries executed by pendingWorldCanonClaims to ensure zero N+1 hydration.
    let sqlQueries = 0;
    const origQuery = f.db.query.bind(f.db);
    const spy = spyOn(f.db, "query").mockImplementation(((...args: Parameters<Database["query"]>) => {
      sqlQueries++;
      return origQuery(...args);
    }) as Database["query"]);

    let groups;
    let findMs: number;
    try {
      const t0 = performance.now();
      groups = pendingWorldCanonClaims(f.db, 1, excluded);
      findMs = performance.now() - t0;
    } finally {
      spy.mockRestore();
    }

    expect(groups).toHaveLength(1);
    expect(groups[0]!.handle).toBe(healthyHandle);
    expect(groups[0]!.claims.length).toBe(healthy.claims.length);
    // Must stay O(1) in query count (well under 30 queries, never 6,000+ N+1 calls) and fast.
    expect(sqlQueries).toBeLessThan(30);
    expect(findMs).toBeLessThan(200);

    // When ALL handles (including healthy) are quarantined, queue drains immediately in O(1) queries.
    const allExcluded = new Set([...excluded, healthyHandle]);
    const tEmpty = performance.now();
    const empty = pendingWorldCanonClaims(f.db, 1, allExcluded);
    const emptyMs = performance.now() - tEmpty;
    expect(empty).toEqual([]);
    expect(emptyMs).toBeLessThan(200);

    // Also exercise the claims-driven SQL path when remaining non-excluded handles exceed 2,048.
    const extraHandles = seedBulkWorldHandles(f.db, healthy.claims[0]!, 2_100, 1, "u");
    const partialExcluded = new Set([...quarantinedHandles, ...extraHandles.slice(0, 10)]);
    const tClaimsPath = performance.now();
    const fromClaimsPath = pendingWorldCanonClaims(f.db, 2, partialExcluded);
    const claimsPathMs = performance.now() - tClaimsPath;
    expect(fromClaimsPath).toHaveLength(2);
    for (const group of fromClaimsPath) {
      expect(partialExcluded.has(group.handle)).toBe(false);
    }
    expect(claimsPathMs).toBeLessThan(2_000);

    // Quarantine all bulk handles in rail_cursors so runCanonWritePass writes only the healthy handle cleanly.
    const now = "2026-04-01T12:00:00.000Z";
    f.db.transaction(() => {
      for (const handle of [...quarantinedHandles, ...extraHandles]) {
        for (let a = 0; a < QUARANTINE_FAILURES; a++) {
          recordStuckPage(f.db, { handle, path: worldCanonPath(handle), reason: "simulated quarantine" }, now);
        }
      }
    })();

    const tPass = performance.now();
    const pass = await runCanonWritePass(f.db, f.vault, {
      budget: budget(8),
      model_ref: "fixture/model",
      producer: NOOP_PRODUCER,
      claims: { db: f.db },
      now: () => now,
    });
    const passMs = performance.now() - tPass;
    expect(pass.errors).toEqual([]);
    expect(pass.canon_writes).toBe(1);
    expect(passMs).toBeLessThan(2_000);
  } finally {
    f.dispose();
  }
}, 30_000);
