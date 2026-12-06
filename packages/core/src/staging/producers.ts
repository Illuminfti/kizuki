import { pageClaimKey } from "../claims/hash";
import { subjectPageType } from "../vault/subject-type";
import type { Database } from "bun:sqlite";
import type { CaptureEvent, SubjectRef } from "../contracts/event";
import { tableExists } from "../ledger/schema";
import { validateEventOrigin } from "../ledger/event-origin";
import { requireSourceEvents } from "../ledger/source-grants";
import { validatePageCandidate } from "../contracts/page-candidate";
import { pageCandidateProposal } from "./page-candidate";
import { fileProposal, setProposalStatus, StagingError } from "./proposals";
import type { ProposalInput } from "./proposals";
import { sourceTombstoneProposal, SourceTombstoneError } from "../canon/source-tombstone";
import type { SourceTombstoneContext } from "../canon/source-tombstone";
import type { RejectReason } from "../contracts/producer";
import { CONVERSATION_EVENT_KINDS, DETERMINISTIC_PRODUCER_BUDGET } from "./budget";
import { encodeSubjectSegment, namespacedSubjectId } from "./subjects";

export { DETERMINISTIC_PRODUCER_BUDGET };

/**
 * RFC 0002 §4.2 tri-state for the deterministic floor. Unavailable is not
 * empty: an empty proposal list is a legitimate advancing result.
 */
export type DeterministicProduceResult =
  | { status: "ok"; proposals: ProposalInput[] }
  | { status: "unavailable"; reason: string }
  | { status: "rejected"; reason: RejectReason };

/**
 * The deterministic floor: claims derivable from an event with no model.
 * Inspection only. Nothing here writes canon, and nothing here is a review
 * queue — the receipted writer acts on the claims later.
 */

/** A source identifier establishes identity, not a personal entity type. */
const ENTITY_CONFIDENCE = 0.5;
/** A verbatim quote of captured text is as certain as the ledger row it cites. */
const CAPTURE_CONFIDENCE = 1;

function handleOf(subjectId: string): string {
  const cut = subjectId.lastIndexOf(":");
  if (cut === -1) return subjectId;
  const local = subjectId.slice(cut + 1);
  return local.length > 0 ? local : subjectId;
}

/**
 * Prefixes every line, blank ones included, so attacker-controlled capture text
 * cannot escape the blockquote and read as canon prose. The body is written
 * after the frontmatter fence, so a `---` line in the quote stays inert.
 */
function blockquote(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function entityProposal(
  event: CaptureEvent,
  subject: SubjectRef,
): ProposalInput {
  const handle = handleOf(subject.subject_id);
  const subjectRef = namespacedSubjectId(event.connector_id, subject.subject_id);
  return {
    kind: "entity",
    target: subjectRef,
    // User-facing stub; identifiers stay on target, subjects, and frontmatter.
    body: "Referenced in a captured source.",
    frontmatter: {
      type: subjectPageType(subject.subject_id),
      title: handle,
      "x-handle": handle,
      "x-subject-id": subject.subject_id,
      "x-connector": event.connector_id,
      ...(subject.display_name === undefined
        ? {}
        : { "x-display-name": subject.display_name }),
    },
    provenance: [event.event_id],
    subjects: [subjectRef],
    producer: "deterministic",
    confidence: ENTITY_CONFIDENCE,
    ...(event.sensitivity_hint === undefined
      ? {}
      : { sensitivity: event.sensitivity_hint }),
    taint: "quoted",
    authority: "connector_evidence",
  };
}

function captureNoteTarget(event: CaptureEvent): string {
  const day = event.occurred_at.slice(0, 10);
  const connector = encodeSubjectSegment(event.connector_id);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return `captures/${connector}`;
  }
  return `captures/${connector}/${day}`;
}

function captureNoteProposal(event: CaptureEvent): ProposalInput {
  const clipped =
    event.text.length > DETERMINISTIC_PRODUCER_BUDGET.maxCaptureNoteChars
      ? event.text.slice(0, DETERMINISTIC_PRODUCER_BUDGET.maxCaptureNoteChars)
      : event.text;
  const truncated =
    clipped.length < event.text.length
      ? " Quoted text truncated to the capture-note budget."
      : "";
  // File records are snapshots of one mutable document. Keep their source
  // identity in the same scoped revision family as typed page imports, while
  // retaining quoted text and connector-evidence authority.
  const fileRecord = event.kind === "file";
  const revision = event.metadata["revision_epoch"];
  const sourceRevision = fileRecord && typeof revision === "number" &&
    Number.isSafeInteger(revision) && revision > 0 && revision <= 1_000_000
    ? revision : undefined;
  const header = `Captured from \`${event.connector_id}\` (${event.kind}) at ${event.occurred_at}.${truncated}`;
  const subjects = event.subjects
    .slice(0, DETERMINISTIC_PRODUCER_BUDGET.maxSubjectsPerEvent)
    .map((subject) => namespacedSubjectId(event.connector_id, subject.subject_id));
  return {
    kind: "claim",
    target: captureNoteTarget(event),
    body: `${header}\n\n${blockquote(clipped)}`,
    frontmatter: {
      type: "source",
      title: `Capture from ${event.connector_id} at ${event.occurred_at}`,
      "x-connector": event.connector_id,
      "x-capture-kind": event.kind,
      ...(fileRecord ? { "x-source-record-id": event.source_record_id } : {}),
      ...(sourceRevision === undefined ? {} : { "x-source-revision": sourceRevision }),
    },
    ...(fileRecord ? { claim_key: pageClaimKey(event.connector_id, event.source_record_id) } : {}),
    provenance: [event.event_id],
    subjects,
    producer: "deterministic",
    confidence: CAPTURE_CONFIDENCE,
    ...(event.sensitivity_hint === undefined
      ? {}
      : { sensitivity: event.sensitivity_hint }),
    taint: "quoted",
    authority: "connector_evidence",
  };
}

/** What the trusted host grants the source an event arrived from. */
export interface ProducerGrants {
  /**
   * The emitting connector's `page_candidates` manifest capability. Event
   * metadata is attacker-controlled (AGENTS.md invariant 7), so the authority
   * to turn it into unquoted page prose is bound to the connector the host
   * enrolled, never to the metadata that asks for it.
   */
  page_candidates: boolean;
}

/** Nothing granted: what a caller that names no source policy gets. */
const NO_GRANTS: ProducerGrants = { page_candidates: false };

/**
 * Entity candidates for every distinct subject, plus either the typed page an
 * event proposes through its metadata or, failing that, one source-faithful
 * capture note quoting the event text. A conversational record (a message or
 * an email) gets no capture note: its text is extraction evidence in the
 * ledger, not a page. A tombstone produces nothing: it withdraws proposals
 * rather than making them.
 */
export function proposalsForEvent(
  event: CaptureEvent,
  grants: ProducerGrants = NO_GRANTS,
): ProposalInput[] {
  if (event.deleted || event.origin === "self") return [];

  const proposals: ProposalInput[] = [];
  const seen = new Set<string>();
  const subjects = event.subjects.slice(
    0,
    DETERMINISTIC_PRODUCER_BUDGET.maxSubjectsPerEvent,
  );
  for (const subject of subjects) {
    const key = namespacedSubjectId(event.connector_id, subject.subject_id);
    if (seen.has(key)) continue;
    seen.add(key);
    proposals.push(entityProposal(event, subject));
  }

  const candidate = grants.page_candidates
    ? validatePageCandidate(event.metadata)
    : null;
  if (candidate !== null && candidate.ok) {
    proposals.push(pageCandidateProposal(event, candidate.value));
  } else if (
    event.text.trim().length > 0 &&
    !CONVERSATION_EVENT_KINDS.includes(event.kind)
  ) {
    proposals.push(captureNoteProposal(event));
  }
  return proposals;
}

/**
 * Same bytes as `proposalsForEvent`, returned as a tri-state. The
 * deterministic floor never calls a model and never fails, so the result is
 * always `ok` — including when there are no proposals.
 */
export function produceForEvent(
  event: CaptureEvent,
  grants: ProducerGrants = NO_GRANTS,
): DeterministicProduceResult {
  return { status: "ok", proposals: proposalsForEvent(event, grants) };
}

function matchingProposalIdsForEvents(
  db: Database,
  eventIds: readonly string[],
  status: "pending" | "promoted",
): string[] {
  if (eventIds.length === 0) return [];
  const kindFilter =
    status === "pending"
      ? "p.kind != 'deletion'"
      : "p.kind NOT IN ('deletion', 'purge_review')";
  const idsJson = JSON.stringify(eventIds);
  // Split single-element and multi-element provenance arrays so SQLite hits
  // `proposals_single_provenance_idx` for the >90% single-event case and only
  // scans multi-element rows via `proposals_multi_provenance_idx`.
  const rows = db
    .query<{ proposal_id: string }, [string, string, string, string]>(
      `SELECT p.proposal_id AS proposal_id
         FROM proposals p
        WHERE p.status = ?
          AND ${kindFilter}
          AND json_array_length(p.provenance) = 1
          AND json_extract(p.provenance, '$[0]') IN (SELECT value FROM json_each(?))
       UNION
       SELECT p.proposal_id AS proposal_id
         FROM proposals p
        WHERE p.status = ?
          AND ${kindFilter}
          AND json_array_length(p.provenance) > 1
          AND EXISTS (
            SELECT 1 FROM json_each(p.provenance) j
             WHERE j.value IN (SELECT value FROM json_each(?))
          )`,
    )
    .all(status, idsJson, status, idsJson);
  return rows.map((r) => r.proposal_id);
}

function withdrawForTombstones(db: Database, eventIds: readonly string[]): string[] {
  if (eventIds.length === 0) return [];
  const withdraw = db.transaction((): string[] => {
    // Deletion proposals are exempt: they are retraction decisions provoked BY
    // a tombstone, so a tombstone must never withdraw them.
    const ids = matchingProposalIdsForEvents(db, eventIds, "pending");
    for (const id of ids) setProposalStatus(db, id, "withdrawn");
    return ids;
  });

  return withdraw();
}

/**
 * A source tombstone cascades to staging: every open proposal citing the event
 * is withdrawn. Claims already written into canon are untouched here:
 * retraction goes through `cascadeTombstone` and the receipted writer.
 */
export function withdrawForTombstone(db: Database, eventId: string): string[] {
  return withdrawForTombstones(db, [eventId]);
}

export interface TombstoneCascade {
  /** Pending proposal ids withdrawn because their source record is gone. */
  withdrawn: string[];
  /** Deletion proposal ids filed for promoted pages that cite the record. */
  retractions_filed: string[];
}

/**
 * The full tombstone rail. Proposals cite the ORIGINAL capture event ids, not
 * the tombstone's fresh id, so the cascade is keyed by the tombstone's
 * (connector_id, source_record_id): every ledger row for that record is looked
 * up, pending proposals citing any of them are withdrawn, and each receipted
 * page citing any of them gets a live `deletion` claim for the receipted
 * writer. Requires a database that holds both the ledger and staging schemas.
 */
export function cascadeTombstone(
  db: Database,
  tombstone: CaptureEvent,
  context?: SourceTombstoneContext,
): TombstoneCascade {
  return db.transaction(() => {
    tombstone = validateEventOrigin(db, tombstone);
    if (!tombstone.deleted) throw new StagingError("tombstone: stored event is not deleted");
    // Recording deletion and withdrawing stale pending evidence belong to
    // capture. Any canon control below independently requires derive authority.
    requireSourceEvents(db, [tombstone.event_id], { owner: true, purpose: "capture" });
    const eventRows = db
      .query(
        `SELECT e.event_id FROM events e
          LEFT JOIN source_event_bindings b ON b.event_id=e.event_id
          WHERE e.connector_id = ? AND e.source_record_id = ?
            AND b.source_key IS (SELECT source_key FROM source_event_bindings WHERE event_id=?)`,
      )
      .all(tombstone.connector_id, tombstone.source_record_id, tombstone.event_id) as {
      event_id: string;
    }[];
    const eventIds = new Set(eventRows.map((r) => r.event_id));
    eventIds.add(tombstone.event_id);
    const ids = [...eventIds];

    const withdrawn = withdrawForTombstones(db, ids);

    if (!tableExists(db, "canon_receipts")) {
      return { withdrawn, retractions_filed: [] };
    }
    // Two-step lookup avoids a Cartesian join between canon_receipts and
    // proposals when resolving promoted pages citing deleted events.
    // Receipts name their claims in `claim_ids`; a promoted proposal shares its
    // id with the claim the receipted writer materialized (RFC 0002 §18.1 v4).
    const promotedProposalIds = matchingProposalIdsForEvents(db, ids, "promoted");
    const promotedPages =
      promotedProposalIds.length === 0
        ? []
        : (db
            .query<{ page_path: string }, [string]>(
              `SELECT DISTINCT r.page_path AS page_path
                 FROM canon_receipts r, json_each(r.claim_ids) c
                WHERE c.value IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(promotedProposalIds)) as { page_path: string }[]);

    const retractions: string[] = [];
    for (const page of promotedPages) {
      if (context === undefined) throw new SourceTombstoneError("source_tombstone_vault_required");
      const input = sourceTombstoneProposal(db, tombstone, page.page_path, context);
      if (input === null) continue;
      const result = fileProposal(db, input, context);
      if (result.outcome === "stored") {
        retractions.push(result.proposal.proposal_id);
      }
    }

    return { withdrawn, retractions_filed: retractions };
  }).immediate();
}
