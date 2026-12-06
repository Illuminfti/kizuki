import { basename, extname } from "node:path";
import { lstat } from "node:fs/promises";
import {
  HealthReport, KizukiError, computeContentHash, freezeManifest, isPlainObject, policyForConnector,
} from "@kizuki/core";
import type {
  CaptureEventInput, ConnectionStateWriter, Connector, Cursor, HealthState,
  Manifest, PurgePlan, SecretResolver, SignInDisplay, SignInIo, SyncBatch,
} from "@kizuki/core";
import {
  HASH_PREFIX_CHARS, ICS_CURSOR_SCHEMA, decodeIcsCursor, emptyIcsCursor, encodeIcsCursor,
} from "./cursor";
import type { IcsCursor } from "./cursor";
import { calendarEvents } from "./events";
import type { CalendarMapping } from "./events";
import { fetchIcs } from "./fetch";
import type { IcsFetcher } from "./fetch";
import { fixtureIcsEvents } from "./fixture";
import { ICS_CONNECTOR_ID, decodeUid, tombstone } from "./map";
import { parseIcs } from "./parse";
import { readCalendarFile } from "./read";
import { signInIcs, urlLabel } from "./sign-in";
import { parseIcsState } from "./state";
import type { IcsState } from "./state";

export { ICS_CONNECTOR_ID } from "./map";

export type IcsConnectorConfig = { path: string } | { secret_ref: string } | Record<string, never>;

export interface IcsConnectorDeps {
  fetch?: IcsFetcher;
  now?: () => Date;
}

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1",
  connector_id: ICS_CONNECTOR_ID,
  version: "0.1.0",
  contract_minor: 1,
  implementation: "@kizuki/connector-ics",
  allowed_egress: [],
  cursor_schema: ICS_CURSOR_SCHEMA,
  kinds: ["calendar_event"],
  capabilities: {
    backfill: true,
    sync: true,
    tombstones: true,
    purge: false,
    fixture: true,
    sync_from_backfill_before_first_success: true,
  },
  required_secrets: [],
  emits_sensitivity_hint: true,
  ...policyForConnector(ICS_CONNECTOR_ID),
  auth_modes: ["none", "sign_in"],
});

const HEALTH_BY_CODE: Record<string, HealthState> = {
  unauthenticated: "unauthenticated",
  rate_limited: "rate_limited",
  unreachable: "unreachable",
  misconfigured: "misconfigured",
  missing_secret: "misconfigured",
  parse_error: "degraded",
  protocol: "degraded",
};

function configField(config: IcsConnectorConfig, field: "path" | "secret_ref"): string | null {
  if (!isPlainObject(config)) return null;
  const value = (config as Record<string, unknown>)[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function notSignedIn(): never {
  throw new KizukiError("missing_secret", "kizuki.ics: not signed in; enroll this connection first");
}

interface Snapshot extends CalendarMapping {
  etag: string | null;
  lastModified: string | null;
  unchanged: boolean;
}

export class IcsConnector implements Connector {
  private readonly fetcher: IcsFetcher;
  private readonly now: () => Date;
  private readonly path: string | null;
  private readonly secretRef: string | null;
  private state: IcsState | null = null;
  private lastSuccessAt: string | undefined;
  private pendingNotes: string[] = [];

  constructor(config: IcsConnectorConfig, deps: IcsConnectorDeps = {}) {
    this.fetcher = deps.fetch ?? fetchIcs;
    this.now = deps.now ?? (() => new Date());
    this.path = configField(config, "path");
    this.secretRef = configField(config, "secret_ref");
  }

  manifest(): Manifest {
    return MANIFEST;
  }

  async connect(resolve: SecretResolver): Promise<void> {
    if (this.path !== null) return;
    if (this.secretRef === null) notSignedIn();
    let text: string;
    try {
      text = await resolve(this.secretRef);
    } catch (cause) {
      throw new KizukiError("missing_secret", "kizuki.ics: connection state could not be resolved", { cause });
    }
    const state = parseIcsState(text);
    parseIcs((await this.fetcher(state.url, {})).text);
    this.state = state;
  }

  async health(): Promise<HealthReport> {
    const checkedAt = this.now().toISOString();
    if (this.path !== null) {
      try {
        const info = await lstat(this.path);
        return info.isFile()
          ? this.reportRun(checkedAt)
          : this.report("misconfigured", checkedAt, "path is not a file");
      } catch {
        return this.report("misconfigured", checkedAt, "calendar file cannot be read");
      }
    }
    if (this.state === null) return this.report("disabled", checkedAt, "not connected");
    try {
      parseIcs((await this.fetcher(this.state.url, {})).text);
      return this.reportRun(checkedAt);
    } catch (error) {
      // Untyped errors can include the private calendar URL; surface only typed messages.
      return error instanceof KizukiError
        ? this.report(HEALTH_BY_CODE[error.code] ?? "degraded", checkedAt, error.message)
        : this.report("degraded", checkedAt, "calendar check failed");
    }
  }

  private noteMapping(mapping: CalendarMapping): void {
    if (mapping.skipped > 0) {
      this.pendingNotes.push(
        `${mapping.skipped} calendar ${mapping.skipped === 1 ? "entry" : "entries"} could not be read`,
      );
    }
    if (mapping.budgetSpent) {
      this.pendingNotes.push("calendar too large to expand in full; some entries were not mapped");
    }
  }

  private reportRun(checkedAt: string): HealthReport {
    const notes = this.pendingNotes.splice(0);
    return notes.length > 0
      ? this.report("degraded", checkedAt, notes.join("; "))
      : this.report("ok", checkedAt);
  }

  private report(state: HealthState, checkedAt: string, detail?: string): HealthReport {
    return new HealthReport({
      state,
      checked_at: checkedAt,
      ...(detail !== undefined ? { detail } : {}),
      ...(this.lastSuccessAt !== undefined ? { last_success_at: this.lastSuccessAt } : {}),
    });
  }

  private async snapshot(previous: IcsCursor): Promise<Snapshot> {
    const observedAt = this.now().toISOString();
    let text: string;
    let slugSource: string;
    let etag: string | null = null;
    let lastModified: string | null = null;

    if (this.path !== null) {
      text = await readCalendarFile(this.path);
      slugSource = basename(this.path, extname(this.path));
    } else {
      if (this.state === null) notSignedIn();
      const response = await this.fetcher(this.state.url, {
        ...(previous.etag !== undefined ? { etag: previous.etag } : {}),
        ...(previous.last_modified !== undefined ? { last_modified: previous.last_modified } : {}),
      });
      etag = response.etag;
      lastModified = response.last_modified;
      if (response.status === 304) {
        return {
          events: [], skipped: 0, unreadableUids: [], truncatedFrom: {}, budgetSpent: false,
          etag, lastModified, unchanged: true,
        };
      }
      text = response.text;
      slugSource = urlLabel(this.state.url);
    }

    const mapping = calendarEvents(parseIcs(text), { slugSource, observedAt, now: this.now() });
    this.noteMapping(mapping);
    return { ...mapping, etag, lastModified, unchanged: false };
  }

  private cursorFor(snapshot: Snapshot, previous: IcsCursor): IcsCursor {
    const records: Record<string, string> = snapshot.unchanged
      ? previous.records
      : Object.fromEntries(
          snapshot.events.map((event) => [
            event.source_record_id,
            computeContentHash(event).slice(0, HASH_PREFIX_CHARS),
          ]),
        );
    // Keep prior hashes for unreadable UIDs so a parse failure never hides a later deletion.
    const unreadable = new Set(snapshot.unreadableUids);
    if (unreadable.size > 0) {
      for (const [id, hash] of Object.entries(previous.records)) {
        if (!(id in records) && unreadable.has(decodeUid(id.split("#")[0] ?? id))) {
          records[id] = hash;
        }
      }
    }
    // Fresh responses replace prior validators rather than keeping stale ones.
    const etag = snapshot.unchanged ? (snapshot.etag ?? previous.etag) : snapshot.etag;
    const lastModified = snapshot.unchanged
      ? (snapshot.lastModified ?? previous.last_modified)
      : snapshot.lastModified;
    return {
      schema: ICS_CURSOR_SCHEMA,
      records,
      ...(etag != null ? { etag } : {}),
      ...(lastModified != null ? { last_modified: lastModified } : {}),
    };
  }

  /** Re-emits the full snapshot (ignoring conditional headers so 304 cannot blank a backfill). */
  async backfill(cursor: Cursor | null): Promise<SyncBatch> {
    const previous = cursor === null ? emptyIcsCursor() : decodeIcsCursor(cursor);
    const snapshot = await this.snapshot(emptyIcsCursor());
    this.lastSuccessAt = this.now().toISOString();
    return { events: snapshot.events, cursor: encodeIcsCursor(this.cursorFor(snapshot, previous)), has_more: false };
  }

  async sync(cursor: Cursor | null): Promise<SyncBatch> {
    if (cursor === null) return this.backfill(null);
    const previous = decodeIcsCursor(cursor);
    const snapshot = await this.snapshot(previous);
    const next = this.cursorFor(snapshot, previous);
    this.lastSuccessAt = this.now().toISOString();
    if (snapshot.unchanged) return { events: [], cursor: encodeIcsCursor(next), has_more: false };

    const observedAt = this.now().toISOString();
    const present = new Set(snapshot.events.map((event) => event.source_record_id));
    const unreadable = new Set(snapshot.unreadableUids);
    const tombstones: CaptureEventInput[] = [];
    for (const id of Object.keys(previous.records)) {
      if (present.has(id)) continue;
      const [encoded = id, recurrenceId] = id.split("#");
      const uid = decodeUid(encoded);
      if (unreadable.has(uid)) continue;
      // Instances below a truncated series' oldest kept slot fell off the sliding window, not deleted.
      const keptFrom = snapshot.truncatedFrom[uid];
      if (keptFrom !== undefined && (keptFrom === null || (recurrenceId ?? "") < keptFrom)) continue;
      const meta = { uid, ...(recurrenceId !== undefined ? { recurrence_id: recurrenceId } : {}) };
      tombstones.push(tombstone(id, meta, observedAt));
    }
    const changed = snapshot.events.filter(
      (event) => previous.records[event.source_record_id] !== next.records[event.source_record_id],
    );
    return { events: [...tombstones, ...changed], cursor: encodeIcsCursor(next), has_more: false };
  }

  async revoke(): Promise<void> {
    this.state = null;
  }

  async signIn(io: SignInIo, writer: ConnectionStateWriter): Promise<SignInDisplay> {
    return signInIcs(io, writer, this.fetcher);
  }

  async purgeSource(_subject_id: string): Promise<PurgePlan> {
    throw new KizukiError("not_supported", `${ICS_CONNECTOR_ID}: purge is not supported`, { retryable: false });
  }

  async fixture(): Promise<CaptureEventInput[]> {
    return fixtureIcsEvents();
  }
}

export function createIcsConnector(config: IcsConnectorConfig, deps?: IcsConnectorDeps): IcsConnector {
  return new IcsConnector(config, deps);
}
