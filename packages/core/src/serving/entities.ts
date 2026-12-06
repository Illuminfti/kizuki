import { normalizeReadArgs } from "./v2/read-input";
import { createRedactor } from "./redact";
import type { Redactor } from "./redact";
import type { AuditDenial, AuditItem } from "../agents";
import { tableExists } from "../ledger/schema";
import { compareText } from "../util/order";
import { stringArray, type CanonPage } from "../vault/pages";
import { assessWalkEvidence } from "../vault/provenance";
import { enumOf, limit, text } from "./arguments";
import {
  canonChunk,
  createPageReadAccess,
  eligible,
  excerptOf,
  loadCanon,
  pageDecision,
  stringField,
} from "./canon";
import { auditArguments, gate } from "./gate";
import type { Served } from "./gate";
import type { ResponseContract, ResponseEnvelope } from "./types";
import { ENVELOPE_SCHEMA } from "./types";
import type { CanonChunk, ServeContext, SubjectLabelDegradation } from "./types";
import { attachSubjectLabels, canonSubjects, labelsFor, projectSubjectLabels } from "./subject-labels";

export const ENTITY_TYPES = [
  "person",
  "org",
  "project",
  "place",
  "topic",
] as const;

const MAX_NAME_CHARS = 128;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;
const EXCERPT_CHARS = 240;

export interface EntitiesArgs {
  type?: (typeof ENTITY_TYPES)[number];
  name?: string;
  limit?: number;
}

function matchesName(page: CanonPage, needle: string, redactor: Redactor): boolean {
  return (
    redactor.text(stringField(page, "title") ?? "").toLowerCase().includes(needle) ||
    redactor.text(stringField(page, "x-handle") ?? "").toLowerCase().includes(needle)
  );
}

export interface EntitiesData { degraded: SubjectLabelDegradation[] }

export function serveEntities<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(ctx: ServeContext, args: EntitiesArgs, contract: C = ENVELOPE_SCHEMA as C): ResponseEnvelope<EntitiesData, C, null> {
  return gate(
    ctx,
    "query_entities",
    auditArguments(args),
    ({ ctx, at }): Served<EntitiesData> => {
      normalizeReadArgs(ctx, "query_entities", args, contract);
      const type =
        args.type === undefined
          ? undefined
          : enumOf("type", args.type, ENTITY_TYPES);
      const name =
        args.name === undefined
          ? undefined
          : text("name", args.name, MAX_NAME_CHARS).toLowerCase();
      const rows = limit("limit", args.limit, MAX_LIMIT, DEFAULT_LIMIT);

      const index = loadCanon(ctx, { read_only: true });
      // Matching and ordering use served labels without tallying discarded candidates.
      const preview = createRedactor(ctx.principal);
      const candidates = index.pages
        .filter((page) => {
          if (!eligible(page)) return false;
          const pageType = stringField(page, "type") ?? "";
          if (!(ENTITY_TYPES as readonly string[]).includes(pageType)) {
            return false;
          }
          if (type !== undefined && pageType !== type) return false;
          return true;
        })
        .sort(
          (left, right) =>
            compareText(
              preview.text(stringField(left, "title") ?? ""),
              preview.text(stringField(right, "title") ?? ""),
            ) || compareText(left.id, right.id),
        );

      const canon: CanonChunk[] = [];
      const withheld: AuditDenial[] = [];
      const baseReadAccess = createPageReadAccess(index, ctx.principal.grant);
      const isOwnerBatch = ctx.principal.kind === "owner" && ctx.selection === undefined && candidates.length > 64;
      const walkEvidence = isOwnerBatch
        ? assessWalkEvidence(ctx.db, candidates, ctx.sourcePurpose ?? "recall")
        : null;
      const readAccess = walkEvidence === null
        ? baseReadAccess
        : {
            ...baseReadAccess,
            evidence: (page: CanonPage, context: ServeContext, historical = false) => {
              if (!historical) {
                const entry = walkEvidence.get(page.relPath);
                if (entry !== undefined) return entry.evidence;
              }
              return baseReadAccess.evidence(page, context, historical);
            },
          };
      let bulkSubjectKeys: Map<string, string> | null = null;
      if (isOwnerBatch && tableExists(ctx.db, "page_index")) {
        bulkSubjectKeys = new Map<string, string>();
        const subjectRows = ctx.db
          .query<{ page_id: string; rel_path: string; last_hash: string; subject_key: string }, []>(
            "SELECT page_id, rel_path, last_hash, subject_key FROM page_index WHERE subject_key IS NOT NULL",
          )
          .all();
        for (let i = 0; i < subjectRows.length; i += 1) {
          const row = subjectRows[i]!;
          bulkSubjectKeys.set(`${row.page_id}\0${row.rel_path}\0${row.last_hash}`, row.subject_key);
        }
      }
      const admitted = candidates.flatMap(page => {
        const decision = pageDecision(index, ctx.principal.grant, page, readAccess);
        if (!decision.allow) {
          if (name === undefined || matchesName(page, name, preview)) withheld.push({ id: page.id, reason: decision.reason });
          return [];
        }
        let subjects: string[];
        if (bulkSubjectKeys !== null) {
          const base = stringArray(page.data["subjects"]);
          const key = bulkSubjectKeys.get(`${page.id}\0${page.relPath}\0${page.contentHash}`);
          subjects = key === undefined
            ? (base.length <= 1 ? base : [...new Set(base)])
            : [...new Set([...base, key])];
        } else {
          subjects = canonSubjects(index, page);
        }
        return [{ page, decision, subjects }];
      });
      const projection = projectSubjectLabels(index, ctx.principal.grant, at, admitted.flatMap(item => item.subjects), Math.min(rows, admitted.length));
      const audit = new Map<string, AuditItem>();
      for (const { page, decision, subjects } of admitted) {
        const labels = labelsFor(projection, subjects);
        if (name !== undefined && !matchesName(page, name, preview) && !labels.some(label =>
          [label.display_name, ...label.handles].some(value => value !== null && preview.text(value).toLowerCase().includes(name)))) continue;
        // The scan runs past the limit so a match withheld further down the
        // order is still counted; only the served rows stop at the limit.
        if (canon.length === rows) continue;
        const { excerpt, truncated } = excerptOf(
          page.body,
          EXCERPT_CHARS,
          ctx,
          "inline",
        );
        const chunk = canonChunk(index, page, decision, excerpt, truncated, true);
        for (const item of attachSubjectLabels(projection, chunk, subjects)) audit.set(item.id, item);
        canon.push(chunk);
      }

      return { canon, quoted: [], withheld, audit_served: [...audit.values()],
        ...(projection.degraded.length === 0 ? {} : { data: { degraded: projection.degraded } }) };
    },
    contract,
  );
}
