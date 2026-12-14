import { type CaptureEventInput, type Cursor, type SyncBatch } from "@kizuki/core";
import { KizukiError } from "../errors";
import { sha256Hex } from "../source-id";
import { isNonNegSafeInt, parseJsonObjectCursor, takeSyncPage } from "../util";
import { OMNIVORE_IMPORT_CONNECTOR_ID } from "./parse";

export const OMNIVORE_CURSOR_SCHEMA = "kizuki.import-omnivore.cursor/v1" as const;
export interface OmnivorePageLimits { maxEvents?: number; maxBytes?: number; }

function fingerprintOf(events: readonly CaptureEventInput[]): string {
  return sha256Hex(JSON.stringify(events.map((e) => [
    e.source_record_id, e.occurred_at, e.text, e.metadata,
    e.attachments.map((a) => [a.attachment_id, a.byte_size ?? 0]),
  ])));
}

function resumeAfter(cursor: Cursor | null, exportSha256: string): number {
  if (cursor === null) return 0;
  const mismatch = `${OMNIVORE_IMPORT_CONNECTOR_ID}: resume cursor does not match this source`;
  const parsed = parseJsonObjectCursor(cursor, OMNIVORE_IMPORT_CONNECTOR_ID, `${OMNIVORE_IMPORT_CONNECTOR_ID}: malformed resume cursor`, mismatch);
  const after = parsed["after"];
  if (
    parsed["schema"] !== OMNIVORE_CURSOR_SCHEMA ||
    parsed["connector_id"] !== OMNIVORE_IMPORT_CONNECTOR_ID ||
    typeof parsed["export_sha256"] !== "string" ||
    !isNonNegSafeInt(after)
  ) {
    throw new KizukiError("parse_error", mismatch);
  }
  return parsed["export_sha256"] === exportSha256 ? after : 0;
}

export function pageOmnivoreEvents(
  events: readonly CaptureEventInput[],
  cursor: Cursor | null,
  limits: OmnivorePageLimits = {},
): SyncBatch {
  const exportSha256 = fingerprintOf(events);
  const start = Math.min(resumeAfter(cursor, exportSha256), events.length);
  const { page, next } = takeSyncPage(events, { start, maxEvents: limits.maxEvents, maxBytes: limits.maxBytes });
  return {
    events: page,
    cursor: next < events.length
      ? JSON.stringify({ schema: OMNIVORE_CURSOR_SCHEMA, connector_id: OMNIVORE_IMPORT_CONNECTOR_ID, export_sha256: exportSha256, after: next })
      : null,
  };
}
