import { HealthReport, KizukiError, freezeManifest, policyForConnector } from "@kizuki/core";
import type {
  CaptureEventInput, ConnectionStateWriter, Connector, Cursor, HealthState, Manifest,
  PurgePlan, RunContext, SecretResolver, SignInDisplay, SignInIo, SyncBatch,
} from "@kizuki/core";
import { IMAP_CURSOR_SCHEMA } from "./cursor";
import { IMAP_CONNECTOR_ID, folderLabel, recordId } from "./events";
import { fixtureEvents } from "./fixture";
import { ImapSession } from "./imap/session";
import type { SessionOptions } from "./imap/session";
import { walkMailboxes } from "./mailbox";
import { signInImap } from "./sign-in";
import { parseImapState } from "./state";
import type { ImapState } from "./state";
import { dialTls } from "./transport";
import type { ImapDialer } from "./transport";

export { IMAP_CONNECTOR_ID } from "./events";
export const MAX_PURGE_IDS_PER_FOLDER = 10_000;

export interface ImapConnectorConfig {
  secret_ref?: string;
}

export interface ImapConnectorDeps {
  dial?: ImapDialer;
  now?: () => Date;
  session?: SessionOptions;
}

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1",
  connector_id: IMAP_CONNECTOR_ID,
  version: "0.1.0",
  contract_minor: 1,
  implementation: "@kizuki/connector-imap",
  allowed_egress: [],
  cursor_schema: IMAP_CURSOR_SCHEMA,
  kinds: ["email"],
  capabilities: {
    backfill: true,
    sync: true,
    tombstones: true,
    purge: true,
    fixture: true,
    sync_from_backfill_before_first_success: true,
    cursor_store: "host",
  },
  required_secrets: [],
  emits_sensitivity_hint: true,
  ...policyForConnector(IMAP_CONNECTOR_ID),
  auth_modes: ["sign_in"],
});

const HEALTH_BY_CODE: Record<string, HealthState> = {
  unauthenticated: "unauthenticated",
  rate_limited: "rate_limited",
  unreachable: "unreachable",
  misconfigured: "misconfigured",
  missing_secret: "misconfigured",
  protocol: "degraded",
  parse_error: "degraded",
};

const NOT_SIGNED_IN = "kizuki.imap: not signed in; enroll this connection first";

function searchableAddress(subjectId: string): string | null {
  const address = subjectId.slice("email:".length);
  return /^[\x21-\x7e]+$/.test(address) && !/["\\]/.test(address) ? address : null;
}

export class ImapConnector implements Connector {
  private readonly dial: ImapDialer;
  private readonly now: () => Date;
  private readonly sessionOptions: SessionOptions;
  private state: ImapState | null = null;
  private lastSuccessAt: string | undefined;
  private pendingNotes: string[] = [];

  constructor(private readonly config: ImapConnectorConfig, deps: ImapConnectorDeps = {}) {
    this.dial = deps.dial ?? dialTls;
    this.now = deps.now ?? ((): Date => new Date());
    this.sessionOptions = deps.session ?? {};
  }

  manifest(): Manifest {
    return MANIFEST;
  }

  async connect(resolve: SecretResolver): Promise<void> {
    this.state = null;
    const ref = this.config.secret_ref;
    if (typeof ref !== "string" || !ref.startsWith("file:")) {
      throw new KizukiError("missing_secret", NOT_SIGNED_IN);
    }
    let text: string;
    try {
      text = await resolve(ref);
    } catch (error) {
      throw new KizukiError("missing_secret", "kizuki.imap: connection state could not be resolved", { cause: error });
    }
    const state = parseImapState(text);
    await ImapSession.withSession(this.dial, state, this.sessionOptions, async () => {});
    this.state = state;
  }

  private report(state: HealthState, checkedAt: string, detail?: string): HealthReport {
    return new HealthReport({
      state,
      checked_at: checkedAt,
      ...(detail !== undefined ? { detail } : {}),
      ...(this.lastSuccessAt !== undefined ? { last_success_at: this.lastSuccessAt } : {}),
    });
  }

  async health(): Promise<HealthReport> {
    const checkedAt = this.now().toISOString();
    if (this.state === null) return this.report("disabled", checkedAt, "not connected");
    const state = this.state;
    try {
      const missing = await ImapSession.withSession(this.dial, state, this.sessionOptions, async (session) => {
        for (const wire of state.folders) {
          try {
            await session.examine(wire);
          } catch (error) {
            if (error instanceof KizukiError && (error.code === "protocol" || error.code === "misconfigured")) {
              return wire;
            }
            throw error;
          }
        }
        return null;
      });
      if (missing !== null) return this.report("misconfigured", checkedAt, `folder not found: ${folderLabel(missing)}`);
      const notes = this.pendingNotes.splice(0);
      return notes.length > 0 ? this.report("degraded", checkedAt, notes.join("; ")) : this.report("ok", checkedAt);
    } catch (error) {
      // Only typed KizukiError messages are credential-redacted and safe to surface.
      if (!(error instanceof KizukiError)) return this.report("degraded", checkedAt, "check failed");
      return this.report(HEALTH_BY_CODE[error.code] ?? "degraded", checkedAt, error.message);
    }
  }

  private async walk(cursor: Cursor | null, mode: "backfill" | "sync", context?: RunContext): Promise<SyncBatch> {
    if (this.state === null) throw new KizukiError("missing_secret", NOT_SIGNED_IN);
    if (context === undefined) {
      throw new KizukiError("misconfigured", "kizuki.imap: the host did not lend its cursor store");
    }
    const result = await walkMailboxes(
      { dial: this.dial, state: this.state, now: this.now, store: context.cursor_store, session: this.sessionOptions },
      cursor,
      mode,
    );
    this.lastSuccessAt = this.now().toISOString();
    this.pendingNotes.push(...result.notes);
    return result.batch;
  }

  backfill(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> {
    return this.walk(cursor, "backfill", context);
  }

  sync(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> {
    return this.walk(cursor, "sync", context);
  }

  async revoke(): Promise<void> {
    this.state = null;
  }

  signIn(io: SignInIo, writer: ConnectionStateWriter): Promise<SignInDisplay> {
    return signInImap(io, writer, {
      dial: this.dial,
      ...(Object.keys(this.sessionOptions).length > 0 ? { session: this.sessionOptions } : {}),
    });
  }

  async purgeSource(subject_id: string): Promise<PurgePlan> {
    const empty: PurgePlan = {
      subject_id, complete: false, source_record_ids: [], unreachable_source_record_ids: [],
    };
    const address = this.state !== null && subject_id.startsWith("email:") ? searchableAddress(subject_id) : null;
    if (this.state === null || address === null) return empty;

    const state = this.state;
    const unreachable: string[] = [];
    let complete = true;
    await ImapSession.withSession(this.dial, state, this.sessionOptions, async (session) => {
      const quoted = `"${address}"`;
      for (const wire of state.folders) {
        const status = await session.examine(wire);
        const found = await session.search(`OR OR FROM ${quoted} TO ${quoted} CC ${quoted}`);
        if (found.length > MAX_PURGE_IDS_PER_FOLDER) complete = false;
        for (const uid of found.slice(0, MAX_PURGE_IDS_PER_FOLDER)) {
          unreachable.push(recordId(wire, status.uidvalidity, uid));
        }
      }
    });
    return { subject_id, source_record_ids: [], unreachable_source_record_ids: unreachable, complete };
  }

  async fixture(): Promise<CaptureEventInput[]> {
    return fixtureEvents();
  }
}

export function createImapConnector(config: ImapConnectorConfig, deps?: ImapConnectorDeps): ImapConnector {
  return new ImapConnector(config, deps);
}
