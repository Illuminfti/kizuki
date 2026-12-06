import { HealthReport, freezeManifest, isPlainObject, policyForConnector } from "@kizuki/core";
import type { CaptureEventInput, ConnectionStateWriter, Connector, Cursor, HealthState, Manifest, PurgePlan, RunContext, SecretResolver, SignInDisplay, SignInIo, StatePersister, SyncBatch } from "@kizuki/core";
import { TelegramConnectorError, telegramError, waitSeconds } from "./api";
import type { DataCenter, TelegramApi, TelegramUser } from "./api";
import { appCredentials } from "./app-credentials";
import { createRealApi } from "./client";
import { TELEGRAM_CURSOR_SCHEMA } from "./cursor";
import { degradedDetail } from "./degraded";
import { FIXTURE_OBSERVED_AT, fixtureAccount } from "./fixture";
import { TELEGRAM_CONNECTOR_ID, TELEGRAM_CONNECTOR_VERSION, mapMessage } from "./map";
import { PurgeIndex } from "./plan";
import { noCursorStore, notConnected, notSignedIn, revoked } from "./refusals";
import { disconnectQuietly, openSession } from "./session";
import type { SessionDeps } from "./session";
import { enroll } from "./sign-in";
import { encodeState } from "./state";
import type { TelegramState } from "./state";
import { testDataCenter } from "./test-dc";
import { walk } from "./walk";
import type { DialogListing } from "./walk";

export { TELEGRAM_CONNECTOR_ID };

const STATE_REF = /^file:connections\/[0-9A-HJKMNPQRSTVWXYZ]{26}\.state$/;
const MAX_COOLDOWN_MS = 253402300799999;

export interface TelegramConnectorConfig {
  state_ref?: string;
}

export interface TelegramDeps extends SessionDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  persist: StatePersister;
  dataCenter: () => DataCenter | null;
}

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1",
  connector_id: TELEGRAM_CONNECTOR_ID,
  version: TELEGRAM_CONNECTOR_VERSION,
  contract_minor: 1,
  implementation: "@kizuki/connector-telegram",
  allowed_egress: ["telegram.org"],
  cursor_schema: TELEGRAM_CURSOR_SCHEMA,
  kinds: ["message"],
  capabilities: {
    backfill: true,
    sync: true,
    tombstones: false,
    purge: true,
    fixture: true,
    sync_from_backfill_before_first_success: true,
    cursor_store: "host",
  },
  required_secrets: [],
  emits_sensitivity_hint: true,
  ...policyForConnector(TELEGRAM_CONNECTOR_ID),
  auth_modes: ["sign_in"],
} satisfies Manifest);

export class TelegramConnector implements Connector {
  readonly #stateRef: string | null;
  readonly #deps: TelegramDeps;
  readonly #plan = new PurgeIndex();
  #api: TelegramApi | null = null;
  #self: TelegramUser | null = null;
  #floodUntil = 0;
  #listing: DialogListing | null = null;
  #coverage: { cursor: Cursor | null; dialogs: string | null; complete: boolean } | null = null;
  #activeWalks = 0;
  #revoked = false;
  #closed = false;
  #closing: Promise<void> | null = null;
  #state: TelegramState | null = null;
  #lastSuccessAt: string | undefined;

  constructor(config: TelegramConnectorConfig, deps: Partial<TelegramDeps> = {}) {
    this.#stateRef = parseStateRef(config);
    this.#deps = {
      api: deps.api ?? createRealApi,
      credentials: deps.credentials ?? appCredentials,
      now: deps.now ?? Date.now,
      sleep: deps.sleep ?? Bun.sleep,
      persist: deps.persist ?? (async () => { throw new Error("state persister unavailable"); }),
      dataCenter: deps.dataCenter ?? (() => testDataCenter()),
    };
  }

  manifest(): Manifest { return MANIFEST; }

  signIn(io: SignInIo, state: ConnectionStateWriter): Promise<SignInDisplay> {
    this.#assertOpen();
    return enroll(this.#deps, io, state);
  }

  async connect(resolve: SecretResolver): Promise<void> {
    this.#coverage = null;
    this.#assertUsable();
    if (this.#stateRef === null) throw notSignedIn();
    if (this.#deps.now() < this.#floodUntil) throw this.#waiting();
    const opened = await openSession(this.#deps, this.#stateRef, resolve, {
      now: this.#deps.now,
      onState: (state) => { this.#state = state; },
      onFlood: (seconds) => this.#recordFlood(this.#deps.now() + seconds * 1000),
    });
    if (this.#closed) {
      await disconnectQuietly(opened.api);
      this.#assertOpen();
    }
    if (this.#api !== null && this.#api !== opened.api) await disconnectQuietly(this.#api);
    this.#api = opened.api;
    this.#self = opened.self;
    this.#listing = null;
    this.#lastSuccessAt = this.#nowIso();
  }

  async health(): Promise<HealthReport> {
    this.#assertOpen();
    const checked_at = this.#nowIso();
    const report = (state: HealthState, detail?: string, withSuccess = true): HealthReport =>
      new HealthReport({
        state,
        checked_at,
        ...(detail === undefined ? {} : { detail }),
        ...(withSuccess && this.#lastSuccessAt !== undefined ? { last_success_at: this.#lastSuccessAt } : {}),
      });

    if (this.#stateRef === null) return report("disabled", "not signed in", false);
    if (this.#revoked) return report("unauthenticated", "access was revoked");
    if (this.#api === null) return report("unauthenticated", "connect() has not been called", false);
    const now = this.#deps.now();
    if (now < this.#floodUntil) {
      return report("rate_limited", `retry after ${Math.ceil((this.#floodUntil - now) / 1000)}s`);
    }

    try {
      const authorized = await this.#api.isAuthorized();
      this.#assertOpen();
      if (!authorized) throw telegramError("unauthenticated", "the stored session is no longer authorized");
    } catch (error) {
      this.#assertOpen();
      if (error instanceof TelegramConnectorError && error.code === "unauthenticated") {
        return report("unauthenticated", "the stored session is no longer authorized");
      }
      const seconds = waitSeconds(error);
      if (seconds !== null) {
        await this.#recordFlood(this.#deps.now() + seconds * 1000);
        return report("rate_limited", `retry after ${seconds}s`);
      }
      return report("unreachable", "telegram did not answer the authorization probe");
    }

    const degraded = degradedDetail(this.#listing);
    return degraded === null ? report("ok") : report("degraded", degraded);
  }

  backfill(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> {
    return this.#advance(cursor, "backfill", context);
  }

  sync(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> {
    // Missing cursor is a cold historical walk; any resume token runs an incremental pass.
    return this.#advance(cursor, cursor === null ? "backfill" : "sync", context);
  }

  async revoke(): Promise<void> {
    if (this.#revoked) return;
    const api = this.#api;
    if (api === null) throw notConnected();
    try {
      await api.logOut();
    } catch (error) {
      if (!(error instanceof TelegramConnectorError) || error.code !== "unauthenticated") {
        await disconnectQuietly(api);
        throw error;
      }
    }
    this.#revoked = true;
    this.#api = null;
    this.#self = null;
    this.#listing = null;
    await disconnectQuietly(api);
  }

  async purgeSource(subject_id: string): Promise<PurgePlan> {
    return {
      // Complete only after uninterrupted from-null enumeration with unclipped dialog/plan bounds.
      complete:
        !this.#closed &&
        !this.#revoked &&
        this.#api !== null &&
        this.#coverage?.complete === true &&
        !this.#plan.truncated(subject_id),
      subject_id,
      source_record_ids: [],
      unreachable_source_record_ids: this.#plan.forSubject(subject_id),
    };
  }

  async fixture(): Promise<CaptureEventInput[]> {
    const account = fixtureAccount();
    const events: CaptureEventInput[] = [];
    for (const dialog of account.dialogs) {
      for (const message of account.messages[dialog.peer_id] ?? []) {
        const event = mapMessage(message, dialog, account.me, FIXTURE_OBSERVED_AT);
        if (event !== null) events.push(event);
      }
    }
    return events;
  }

  async #advance(cursor: Cursor | null, mode: "backfill" | "sync", context: RunContext | undefined): Promise<SyncBatch> {
    this.#assertOpen();
    if (this.#activeWalks++ > 0) this.#coverage = null;
    else if (cursor === null) {
      this.#plan.reset();
      this.#coverage = { cursor: null, dialogs: null, complete: false };
    } else if (cursor !== this.#coverage?.cursor) this.#coverage = null;

    const coverage = this.#coverage;
    if (coverage !== null) coverage.complete = false;
    try {
      const { batch, settled } = await this.#walk(cursor, mode, context?.cursor_store);
      if (coverage !== null && this.#coverage === coverage) {
        const listing = this.#listing;
        if (listing === null || listing.limitReached) {
          this.#coverage = null;
        } else {
          const dialogs = JSON.stringify(
            listing.dialogs
              .map((d) => [d.peer_id, d.peer_type, d.top_message_id])
              .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0)),
          );
          if (coverage.dialogs !== null && coverage.dialogs !== dialogs) {
            this.#coverage = null;
          } else {
            coverage.dialogs = dialogs;
            coverage.cursor = batch.cursor;
            coverage.complete = this.#floodUntil <= this.#deps.now() && settled;
          }
        }
      }
      return batch;
    } finally {
      this.#activeWalks--;
    }
  }

  async #walk(
    cursor: Cursor | null,
    mode: "backfill" | "sync",
    store: ReadonlyMap<string, string> | undefined,
  ): Promise<{ batch: SyncBatch; settled: boolean }> {
    this.#assertUsable();
    const api = this.#api;
    const self = this.#self;
    if (api === null || self === null) throw notConnected();
    if (this.#deps.now() < this.#floodUntil) throw this.#waiting();
    if (store === undefined) throw noCursorStore();

    const result = await walk(cursor, mode, {
      api: {
        dialogs: (limit) => this.#guardIteration(() => api.dialogs(limit)),
        messages: (peer, query) => this.#guardIteration(() => api.messages(peer, query)),
      },
      self,
      now: this.#deps.now,
      plan: this.#plan,
      dialogs: this.#listing?.dialogs ?? null,
      store,
    });
    this.#assertOpen();
    if (result.listing !== null) this.#listing = result.listing;
    if (result.floodUntil === null) {
      this.#lastSuccessAt = this.#nowIso();
      return { batch: result.batch, settled: result.settled };
    }

    await this.#recordFlood(result.floodUntil);
    // Keep progress when events were collected or skipped pages moved the cursor; otherwise throw the wait.
    const moved = result.batch.events.length > 0 || result.read > 0;
    if (!moved || result.batch.cursor === null || result.batch.cursor === cursor) throw this.#waiting();
    if (result.batch.events.length === 0) {
      // Omit `has_more` so runToCompletion pauses instead of firing into the same wait.
      const { events, cursor: resume, cursor_store } = result.batch;
      return {
        batch: { events, cursor: resume, ...(cursor_store === undefined ? {} : { cursor_store }) },
        settled: result.settled,
      };
    }
    return { batch: result.batch, settled: result.settled };
  }

  async *#guardIteration<T>(create: () => AsyncIterable<T>): AsyncGenerator<T> {
    this.#assertOpen();
    const iterator = create()[Symbol.asyncIterator]();
    try {
      for (;;) {
        this.#assertOpen();
        const next = await iterator.next();
        this.#assertOpen();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw telegramError("closed", "connector is closed");
  }

  #assertUsable(): void {
    this.#assertOpen();
    if (this.#revoked) throw revoked();
  }

  async #recordFlood(until: number): Promise<void> {
    this.#assertOpen();
    this.#floodUntil = Math.max(this.#floodUntil, until);
    try {
      if (this.#state === null || !Number.isSafeInteger(this.#floodUntil) || this.#floodUntil > MAX_COOLDOWN_MS) {
        throw new Error("invalid cooldown");
      }
      const next = { ...this.#state, retry_not_before: new Date(this.#floodUntil).toISOString() };
      await this.#deps.persist(encodeState(next));
      this.#state = next;
    } catch {
      throw telegramError(
        "state_persistence_failed",
        "provider cooldown could not be saved; stop this source and repair connection state before retrying",
      );
    }
  }

  /** Transport cleanup only; never logs out the provider session. */
  async close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    this.#closed = true;
    const api = this.#api;
    this.#api = null;
    this.#self = null;
    this.#listing = null;
    this.#closing = api === null ? Promise.resolve() : api.disconnect();
    return this.#closing;
  }

  #waiting(): TelegramConnectorError {
    const seconds = Math.ceil((this.#floodUntil - this.#deps.now()) / 1000);
    return telegramError("flood_wait", `telegram asked us to wait ${seconds}s`, { retry_after: seconds });
  }

  #nowIso(): string {
    return new Date(this.#deps.now()).toISOString();
  }
}

export function createTelegramConnector(config: TelegramConnectorConfig): TelegramConnector {
  return new TelegramConnector(config);
}

function parseStateRef(config: TelegramConnectorConfig): string | null {
  if (!isPlainObject(config)) throw telegramError("corrupt_state", "connector config must be an object");
  const ref = config["state_ref"];
  if (ref === undefined) return null;
  if (typeof ref !== "string" || !STATE_REF.test(ref)) {
    throw telegramError("corrupt_state", "connection state reference is not a core-minted ref");
  }
  return ref;
}
