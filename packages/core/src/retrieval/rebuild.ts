import { recordSourceStoreWrite } from "../ledger/source-stores";
import { assertVaultMutationScope, VaultMutationError, withVaultMutationAsync, type VaultMutationScope } from "../vault/mutation-scope";
import { sourcePolicyEpoch, isLocalSourcePort, bindLocalSourcePort, sourceSensitivity, deniedRebuildDocuments, SourceGrantError, invalidateLocalSourcePort } from "../ledger/source-grants";
import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { OWNER, sensitivity, type Sensitivity } from "../agents";
import { claimRetrievalDoc, listClaims } from "../claims/store";
import { raiseSensitivity } from "../contracts/event";
import { PortError } from "../contracts/ports";
import { isAuthorityTier } from "../contracts/proposal";
import { validateRetrievalDoc, validateAbsenceProof } from "../contracts/retrieval";
import type { RetrievalDoc, RetrievalPort } from "../contracts/retrieval";
import { rebuildDerived } from "../derived";
import { purgeDiscoveryPending } from "../derived-holds";
import { rebuildGraph } from "../graph/graph";
import { LIVE_PREDICATE } from "../ledger/ledger";
import { tableColumns, tableExists } from "../ledger/schema";
import { rebuildSearch } from "../search/indexer";
import { asTaint, loadCanon } from "../serving/canon";
import { createSourceGrantLookup } from "../serving/ledger";
import { sha256Hex } from "../util/hash";
import { isRfc3339 } from "../util/time";
import { fatalCanonSkips, isLiveCanonPage, listCanonPagesReport, stringArray } from "../vault/pages";
import { assessWalkEvidence } from "../vault/provenance";
import { eventRetrievalText, parseEventAttachments } from "./attachments";

/**
 * An explicit resource budget, not a product ceiling. The lexical floor streams
 * the ledger and canon and only pays the entry and byte budgets. `max_records`
 * bounds the in-memory projection a configured retrieval port receives, which
 * is the only path that has to hold the corpus at once.
 */
export interface RebuildBudget {
  /** Ledger events, live claims and canon pages the projection may hold. */
  readonly max_records: number;
  /** Directory entries the canon preflight may inspect. */
  readonly max_filesystem_entries: number;
  /** Canon file bytes, and event plus claim text bytes, the rebuild may read. */
  readonly max_source_bytes: number;
}

export const DEFAULT_REBUILD_BUDGET: RebuildBudget = {
  max_records: 1_000_000,
  max_filesystem_entries: 200_000,
  max_source_bytes: 64 * 1024 * 1024,
};

export function resolveRebuildBudget(overrides: Partial<RebuildBudget> = {}): RebuildBudget {
  const budget = { ...DEFAULT_REBUILD_BUDGET, ...overrides };
  for (const [key, value] of Object.entries(budget)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new PortError("config_invalid", `rebuild budget ${key} must be a positive integer`, false);
    }
  }
  return budget;
}

/** Name the actual count, the budget it passed, and the flag that raises it. */
function overBudget(what: string, actual: number, limit: number, flag: string): never {
  throw new PortError(
    "config_invalid",
    `rebuild corpus exceeds its ${what} budget: ${actual} > ${limit}; raise it with ${flag}`,
    false,
  );
}

/** Inspect only the named vault; refuse oversized or linked canon before reading it. */
function boundCanon(vaultPath: string, budget: RebuildBudget): void {
  let entries = 0;
  let bytes = 0;
  const root = resolve(vaultPath);
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const atRoot = directory === root;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (++entries > budget.max_filesystem_entries) {
        overBudget("filesystem entry", entries, budget.max_filesystem_entries, "--max-entries");
      }
      if (atRoot && (entry.name === ".kizuki" || entry.name === "archive")) continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new PortError("config_invalid", "rebuild refuses linked canon entries", false);
      }
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        bytes += lstatSync(path).size;
        if (bytes > budget.max_source_bytes) {
          overBudget("canon byte", bytes, budget.max_source_bytes, "--max-source-bytes");
        }
      }
    }
  }
}

interface RebuildSnapshot {
  epoch: number;
  docs: RetrievalDoc[];
  revisions: Map<string, string>;
}

const EVENT_SCAN_CHUNK = 2_000;
const MAX_CLAIM_EVIDENCE_IDS = 64;
const MAX_CLAIM_EVIDENCE_ID_CHARS = 128;

interface BulkEventRow {
  event_id: string;
  connector_id: string;
  occurred_at: string;
  observed_at: string;
  text: string;
  sensitivity_hint: Sensitivity;
  subjects: string;
  has_attachments: number;
  has_metadata: number;
  source_key: string | null;
}

function loadHeldCanonPaths(db: Database): Set<string> {
  const held = new Set<string>();
  for (const table of ["canon_holds", "canon_write_intents", "canon_projection_obligations"] as const) {
    if (!tableExists(db, table)) continue;
    for (const row of db.query<{ page_path: string }, []>(`SELECT page_path FROM ${table}`).all()) {
      held.add(row.page_path);
    }
  }
  return held;
}

/** No database transaction spans a port call. Revision hashes stay host-owned. */
function readRebuildSnapshot(
  db: Database,
  vaultPath: string,
  budget: RebuildBudget = DEFAULT_REBUILD_BUDGET,
  computeRevisions = true,
): RebuildSnapshot {
  boundCanon(vaultPath, budget);
  return db.transaction(() => {
    const totals = db.query<{ n: number; bytes: number }, []>(
      "SELECT count(*) AS n,coalesce(sum(length(CAST(text AS BLOB))),0) AS bytes FROM events",
    ).get()!;
    const claimTotal = db.query<{ n: number; bytes: number }, []>(
      "SELECT count(*) AS n,coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes FROM claims WHERE status='live'",
    ).get()!;
    const sourceBytes = totals.bytes + claimTotal.bytes;
    if (sourceBytes > budget.max_source_bytes) {
      overBudget("source byte", sourceBytes, budget.max_source_bytes, "--max-source-bytes");
    }
    const ctx = { db, vaultPath, principal: OWNER, sourcePurpose: "derive" as const };
    const index = loadCanon(ctx, { read_only: true });
    const records = index.pages.length + totals.n + claimTotal.n;
    if (records > budget.max_records) {
      overBudget("record", records, budget.max_records, "--max-records");
    }
    const docs: RetrievalDoc[] = [];
    const revisions = new Map<string, string>();
    const admit = (input: RetrievalDoc, revision: unknown): void => {
      const doc = validateRetrievalDoc(input);
      docs.push(doc);
      if (computeRevisions) {
        revisions.set(doc.doc_id, sha256Hex(JSON.stringify([doc, revision])));
      }
    };

    const epoch = sourcePolicyEpoch(db);
    const grantOf = createSourceGrantLookup(db);
    const hasBindings = tableExists(db, "source_event_bindings");
    const hasTombstones =
      db.query<{ found: number }, []>("SELECT 1 AS found FROM events WHERE deleted = 1 LIMIT 1").get() !== null;
    const livePredicate = hasTombstones ? LIVE_PREDICATE : "events.deleted = 0";
    const selectEventSql = (afterClause: string): string => `
      SELECT events.event_id, events.connector_id, events.occurred_at, events.observed_at,
             events.text, events.sensitivity_hint, events.subjects,
             CASE WHEN events.attachments <> '[]' THEN 1 ELSE 0 END AS has_attachments,
             CASE WHEN events.metadata <> '{}' THEN 1 ELSE 0 END AS has_metadata,
             ${hasBindings ? "b.source_key" : "NULL AS source_key"}
        FROM events
        ${hasBindings ? "LEFT JOIN source_event_bindings b ON b.event_id = events.event_id" : ""}
       WHERE ${afterClause}events.sensitivity_hint IN ('public', 'personal', 'private')
         AND ${livePredicate}
       ORDER BY events.event_id
       LIMIT ?
    `;
    const firstEventsStmt = db.query<BulkEventRow, [number]>(selectEventSql(""));
    const nextEventsStmt = db.query<BulkEventRow, [string, number]>(selectEventSql("events.event_id > ? AND "));
    const rawFieldsStmt = db.query<{ attachments: string; metadata: string }, [string]>(
      "SELECT attachments, metadata FROM events WHERE event_id = ?",
    );

    // Maps every admitted live, sensitivity-valid, owner-derivable event_id to
    // its bound source grant's sensitivity floor (or null if unbound / epoch 0).
    const admittedEventFloor = new Map<string, Sensitivity | null>();
    let afterEventId: string | null = null;
    for (;;) {
      const rows: BulkEventRow[] = afterEventId === null
        ? firstEventsStmt.all(EVENT_SCAN_CHUNK)
        : nextEventsStmt.all(afterEventId, EVENT_SCAN_CHUNK);
      if (rows.length === 0) break;
      for (const row of rows) {
        let effectiveSensitivity: Sensitivity = row.sensitivity_hint;
        let floor: Sensitivity | null = null;
        let parsedSubjects: { subject_id: string }[] | null = null;
        let rawFields: { attachments: string; metadata: string } | null = null;
        if (epoch !== 0 && row.source_key !== null) {
          const grant = grantOf(row.source_key);
          if (grant === null || grant.status !== "active" || !grant.policy.purposes.includes("derive")) {
            continue;
          }
          const allowed = grant.policy.allowed_fields;
          if (row.text.length > 0 && !allowed.includes("text")) continue;
          if (row.subjects !== "[]") {
            parsedSubjects = JSON.parse(row.subjects) as { subject_id: string }[];
            if (!allowed.includes("subjects") && Object.keys(parsedSubjects as object).length > 0) {
              continue;
            }
          }
          const checkAttachments = row.has_attachments !== 0 && !allowed.includes("attachments");
          const checkMetadata = row.has_metadata !== 0 && !allowed.includes("metadata");
          if (checkAttachments || checkMetadata) {
            rawFields = rawFieldsStmt.get(row.event_id);
            if (rawFields === null) continue;
            if (
              (checkAttachments && Object.keys(JSON.parse(rawFields.attachments) as object).length > 0) ||
              (checkMetadata && Object.keys(JSON.parse(rawFields.metadata) as object).length > 0)
            ) {
              continue;
            }
          }
          floor = grant.policy.sensitivity_floor;
          effectiveSensitivity = raiseSensitivity(effectiveSensitivity, floor);
        }
        let indexedText = row.text;
        if (row.has_attachments !== 0) {
          const raw = rawFields ?? rawFieldsStmt.get(row.event_id);
          if (raw !== null) {
            const parsedAttachments = parseEventAttachments({
              event_id: row.event_id,
              connector_id: row.connector_id,
              occurred_at: row.occurred_at,
              text: row.text,
              attachments: raw.attachments,
              metadata: raw.metadata,
            });
            indexedText = eventRetrievalText(row.text, parsedAttachments);
          }
        }
        const subjects = row.subjects === "[]"
          ? []
          : (parsedSubjects ?? (JSON.parse(row.subjects) as { subject_id: string }[])).map(({ subject_id }) => subject_id);
        admittedEventFloor.set(row.event_id, floor);
        admit({
          doc_id: `event:${row.event_id}`, kind: "event", title: row.connector_id,
          text: indexedText, sensitivity: effectiveSensitivity, taint: "quoted",
          authority: "connector_evidence", subjects, provenance: [row.event_id],
          occurred_at: row.occurred_at, updated_at: row.observed_at,
        }, null);
      }
      if (rows.length < EVENT_SCAN_CHUNK) break;
      afterEventId = rows[rows.length - 1]!.event_id;
    }

    const purgePending = purgeDiscoveryPending(db);
    const heldPaths = loadHeldCanonPaths(db);
    const purgedEventIds = tableExists(db, "event_purges")
      ? new Set(db.query<{ event_id: string }, []>("SELECT event_id FROM event_purges WHERE event_id IS NOT NULL").all().map(row => row.event_id))
      : new Set<string>();
    const candidatePages = purgePending
      ? []
      : index.pages.filter(page =>
        isLiveCanonPage(page) &&
        !index.deniedPaths.has(page.relPath) &&
        !index.holds.has(page.relPath) &&
        !heldPaths.has(page.relPath) &&
        sensitivity(page.data["sensitivity"]) !== null &&
        asTaint(page.data["taint"]) !== null,
      );
    const assessed = candidatePages.length === 0 ? null : assessWalkEvidence(db, candidatePages);
    const v2ReceiptIds =
      candidatePages.length > 0 &&
      tableExists(db, "canon_receipts") &&
      tableColumns(db, "canon_receipts").includes("record_codec")
        ? new Set(
            db
              .query<{ receipt_id: string }, []>(
                "SELECT receipt_id FROM canon_receipts WHERE record_codec = 'kizuki.canon-receipt/v2' AND receipt_state = 'retained'",
              )
              .all()
              .map(row => row.receipt_id),
          )
        : null;

    for (const page of candidatePages) {
      const originalSensitivity = sensitivity(page.data["sensitivity"])!;
      const recordedTaint = asTaint(page.data["taint"])!;
      const pageAssessment = assessed?.get(page.relPath);
      if (pageAssessment === undefined || !pageAssessment.evidence.admitted || !pageAssessment.derivable) {
        continue;
      }
      const { sourceIds, revision } = pageAssessment.evidence;
      if (purgedEventIds.size > 0 && sourceIds.some(id => purgedEventIds.has(id))) continue;
      let effectiveSensitivity = originalSensitivity;
      if (epoch !== 0) {
        for (const id of sourceIds) {
          const floor = admittedEventFloor.get(id);
          if (floor !== undefined) {
            if (floor !== null) effectiveSensitivity = raiseSensitivity(effectiveSensitivity, floor);
          } else {
            effectiveSensitivity = sourceSensitivity(db, [id], effectiveSensitivity, grantOf);
          }
        }
      }
      const isWorldReceipt = v2ReceiptIds !== null && v2ReceiptIds.has(revision.receipt_id);
      const taint = revision.authority === "model_inference" && isWorldReceipt ? "quoted" : recordedTaint;
      admit({
        doc_id: `page:${page.id}`, kind: "page",
        title: typeof page.data["title"] === "string" ? page.data["title"] : page.id,
        text: page.body, sensitivity: effectiveSensitivity, taint,
        authority: revision.authority,
        subjects: [...new Set([
          ...stringArray(page.data["subjects"]),
          ...(typeof page.data["x-subject-id"] === "string" ? [page.data["x-subject-id"]] : []),
        ])],
        provenance: sourceIds, occurred_at: null,
        updated_at: isRfc3339(revision.at) ? revision.at : null,
      }, { path: page.relPath, hash: page.contentHash, receipt: revision });
    }

    if (claimTotal.n > 0) {
      const unstampedClaims = new Set(
        db.query<{ claim_id: string }, []>(
          "SELECT claim_id FROM claims WHERE status = 'live' AND (sensitivity IS NULL OR sensitivity NOT IN ('public', 'personal', 'private'))",
        ).all().map(row => row.claim_id),
      );
      for (const claim of listClaims(db, { status: "live", limit: budget.max_records })) {
        if (unstampedClaims.has(claim.claim_id)) continue;
        if (asTaint(claim.taint) === null) continue;
        if (
          !isAuthorityTier(claim.authority) ||
          !Number.isFinite(claim.confidence) ||
          claim.status !== "live" ||
          claim.retracted_at !== null ||
          claim.superseded_by !== null
        ) {
          continue;
        }
        if (claim.provenance.length === 0 || claim.provenance.length > MAX_CLAIM_EVIDENCE_IDS) continue;
        let effectiveSensitivity = claim.sensitivity;
        let provenanceOk = true;
        for (const id of claim.provenance) {
          if (id.length > MAX_CLAIM_EVIDENCE_ID_CHARS || id.startsWith("page:") || id.startsWith("claim:")) {
            provenanceOk = false;
            break;
          }
          if (epoch !== 0) {
            if (id.startsWith("event:")) {
              provenanceOk = false;
              break;
            }
            const floor = admittedEventFloor.get(id);
            if (floor === undefined) {
              provenanceOk = false;
              break;
            }
            if (floor !== null) effectiveSensitivity = raiseSensitivity(effectiveSensitivity, floor);
          } else {
            const lookupId = id.startsWith("event:") ? id.slice(6) : id;
            if (!admittedEventFloor.has(lookupId)) {
              provenanceOk = false;
              break;
            }
          }
        }
        if (!provenanceOk) continue;
        claim.sensitivity = effectiveSensitivity;
        admit(claimRetrievalDoc(claim), claim);
      }
    }
    return { epoch, docs: docs.sort((a, b) => a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0), revisions };
  }).deferred();
}

/** A bounded owner-authorized snapshot; dates come only from authoritative records. */
export function readRetrievalDocuments(
  db: Database,
  vaultPath: string,
  budget: Partial<RebuildBudget> = {},
): RetrievalDoc[] {
  return readRebuildSnapshot(db, vaultPath, resolveRebuildBudget(budget), false).docs;
}

/** The projection size, for callers that need the count and not the documents. */
export function countRetrievalDocuments(
  db: Database,
  vaultPath: string,
  budget: Partial<RebuildBudget> = {},
): number {
  return readRebuildSnapshot(db, vaultPath, resolveRebuildBudget(budget), false).docs.length;
}

export type RebuildLayer = "all" | "search" | "graph";

function graphFloorReport(db: Database, vaultPath: string, budget: RebuildBudget) {
  boundCanon(vaultPath, budget);
  const report = listCanonPagesReport(vaultPath);
  if (fatalCanonSkips(report.skipped).length > 0) {
    throw new Error("canon is unreadable; derived rebuild refused");
  }
  const graph = rebuildGraph(db, vaultPath);
  return {
    backend: "sqlite-floor" as const,
    documents: graph.pages,
    floor_documents: graph.pages,
    store: "kizuki.retrieval.fts5",
    generation: graph.generation,
  };
}

function searchFloorReport(db: Database, vaultPath: string, budget: RebuildBudget) {
  boundCanon(vaultPath, budget);
  const report = listCanonPagesReport(vaultPath);
  if (fatalCanonSkips(report.skipped).length > 0) {
    throw new Error("canon is unreadable; derived rebuild refused");
  }
  const search = rebuildSearch(db, vaultPath);
  const documents = search.pages + search.events;
  return {
    backend: "sqlite-floor" as const,
    documents,
    floor_documents: documents,
    store: "kizuki.retrieval.fts5",
    generation: search.generation,
  };
}

/** Atomic inside each derived store; the stores do not share a distributed transaction. */
async function rebuildUnderFence(
  scope: VaultMutationScope,
  db: Database,
  vaultPath: string,
  port: RetrievalPort | undefined,
  expired: () => boolean,
  signal: AbortSignal,
  layer: RebuildLayer,
  budget: RebuildBudget,
) {
  assertVaultMutationScope(scope, { db, vault_path: vaultPath });
  if (layer === "graph" || layer === "search") {
    if (port !== undefined) {
      throw new PortError("config_invalid", "partial layer rebuild is not supported for a configured retrieval engine", false);
    }
    return layer === "graph" ? graphFloorReport(db, vaultPath, budget) : searchFloorReport(db, vaultPath, budget);
  }
  if (port !== undefined && sourcePolicyEpoch(db) > 0 && !isLocalSourcePort(port)) throw new PortError("unavailable", "source egress authorization unavailable", false);
  if (port === undefined) {
    // The lexical floor streams the ledger and canon itself. Projecting the
    // whole corpus first only to discard it is what made a normal estate
    // refuse its own repair verb.
    boundCanon(vaultPath, budget);
    return floorReport(db, vaultPath, undefined);
  }
  const snapshot = readRebuildSnapshot(db, vaultPath, budget);
  const { docs } = snapshot;
  const denied = (documents: readonly RetrievalDoc[], authority: object) =>
    deniedRebuildDocuments(db, documents, authority, createSourceGrantLookup(db));
  if (denied(docs, port).size > 0) throw new SourceGrantError("source_access_denied");
  if (port.rebuildFromDocuments === undefined) {
    throw new PortError("not_supported", "configured retrieval does not support atomic authoritative rebuild", false);
  }
  const store = port.descriptor.id;
  // Preserve locality only for settlement policy checks. A timed-out live port
  // remains poisoned and must be freshly composed before it can serve again.
  const settlementAuthority = isLocalSourcePort(port) ? bindLocalSourcePort({}) : port;
  recordSourceStoreWrite(db, port, docs.flatMap(doc => doc.provenance));
  let failure: unknown;
  const assertCurrent = (): void => {
    signal.throwIfAborted();
    const current = readRebuildSnapshot(db, vaultPath, budget);
    if (port.descriptor.id !== store || current.epoch !== snapshot.epoch || current.revisions.size !== snapshot.revisions.size ||
      docs.some(doc => current.revisions.get(doc.doc_id) !== snapshot.revisions.get(doc.doc_id)) ||
      denied(docs, port).size > 0) {
      throw new PortError("unavailable", "source authorization changed during rebuild; current evidence must be rebuilt", true);
    }
  };
  try { await port.rebuildFromDocuments(structuredClone(docs), { signal, assertCurrent, snapshot_id: sha256Hex(JSON.stringify([snapshot.epoch, [...snapshot.revisions].sort()])) }); } catch (error) { failure = error; }
  // A cancellation acknowledged by the port preserves its prior active generation
  // and private stage. Uncooperative late writes still require complete cleanup.
  const canceled = signal.aborted && failure === signal.reason;
  // Keep final admission and the floor rebuild in one synchronous continuation.
  const remaining = new Map(snapshot.docs.map(doc => [doc.doc_id, doc]));
  let refused = false;
  let unreadable: unknown;
  do {
    let current: RebuildSnapshot | undefined;
    try { current = readRebuildSnapshot(db, vaultPath, budget); }
    catch (error) { unreadable = error; }
    const discardAll = (expired() && !canceled) || port.descriptor.id !== store || current === undefined;
    if (discardAll || snapshot.epoch !== current?.epoch) refused = true;
    const pending = [...remaining.values()];
    const stale = (doc: RetrievalDoc) => discardAll ||
      current!.revisions.get(doc.doc_id) !== snapshot.revisions.get(doc.doc_id);
    const withdrawn = denied(pending.filter(doc => !stale(doc)), canceled ? settlementAuthority : port);
    const invalid = pending.filter(doc => stale(doc) || withdrawn.has(doc.doc_id));
    if (invalid.length === 0) break;
    refused = true;
    const ids = invalid.slice(0, 100).map(doc => doc.doc_id);
    try {
      await port.remove(ids);
      const proof = validateAbsenceProof(await port.verifyAbsent(ids), ids);
      if (proof.found.length !== 0 || proof.store !== store || port.descriptor.id !== store) {
        throw new PortError("unavailable", "source rebuild cleanup could not establish absence", true);
      }
    } catch (error) {
      // recordSourceStoreWrite's durable pending obligation is deliberately retained.
      invalidateLocalSourcePort(port);
      throw new PortError("unavailable", "source rebuild cleanup could not establish absence", true, { cause: error });
    }
    for (const id of ids) remaining.delete(id);
  } while (remaining.size > 0);
  if (refused) throw new PortError("unavailable", "source authorization changed during rebuild; current evidence must be rebuilt", true,
    unreadable === undefined ? undefined : { cause: unreadable });
  if (failure !== undefined) throw failure;
  const snapshotIds = [...remaining.keys()];
  for (let offset = 0; offset < snapshotIds.length; offset += 100) {
    const ids = snapshotIds.slice(offset, offset + 100);
    const proof = validateAbsenceProof(await port.verifyAbsent(ids), ids);
    const found = new Set(proof.found);
    if (found.size !== ids.length || proof.store !== store || port.descriptor.id !== store) {
      throw new PortError("unavailable", "rebuild document set did not match the authoritative snapshot", true);
    }
  }
  return floorReport(db, vaultPath, { store: port.descriptor.id, documents: docs.length });
}

function floorReport(
  db: Database,
  vaultPath: string,
  projected: { store: string; documents: number } | undefined,
) {
  const floor = rebuildDerived(db, vaultPath);
  const floorDocuments = floor.search.pages + floor.search.events;
  return {
    backend: projected === undefined ? "sqlite-floor" as const : "retrieval-port" as const,
    documents: projected?.documents ?? floorDocuments,
    floor_documents: floorDocuments,
    store: projected?.store ?? "kizuki.retrieval.fts5",
    generation: floor.generation,
  };
}

/** The bounded caller response may expire, but the writer fence remains until the late write and cleanup settle. */
export async function rebuildRetrieval(
  db: Database,
  vaultPath: string,
  port?: RetrievalPort,
  options?: { layer?: RebuildLayer; budget?: Partial<RebuildBudget> },
) {
  vaultPath = resolve(vaultPath);
  const budget = resolveRebuildBudget(options?.budget ?? {});
  const layer = options?.layer ?? "all";
  if (layer !== "all" && layer !== "graph" && layer !== "search") {
    throw new PortError("config_invalid", "rebuild supports --layer all, search, or graph only", false);
  }
  let timedOut = false;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const configured = port?.descriptor?.method_timeouts_ms?.["rebuildFromDocuments"];
  const deadline = typeof configured === "number" && Number.isFinite(configured) && configured > 0 ? Math.min(configured, 30_000) : 30_000;
  const operation = withVaultMutationAsync({ db, vault_path: vaultPath }, scope => rebuildUnderFence(scope, db, vaultPath, port, () => timedOut, stop.signal, layer, budget))
    .catch(error => {
      if (error instanceof VaultMutationError && error.code === "writer_busy") {
        throw new PortError("unavailable", "canon writer is busy; retry rebuild", true);
      }
      throw error;
    }).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      stop.abort();
      if (port !== undefined) invalidateLocalSourcePort(port);
      reject(new PortError("unavailable", "rebuild timed out; writer remains fenced until settlement", true));
    }, deadline);
  });
  return Promise.race([operation, timeout]);
}
