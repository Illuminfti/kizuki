import {
  AUTH_MODES,
  CONNECTOR_SCHEMA,
  HealthReport,
  KizukiError,
  cursorStoreDeltaError,
  cursorStoreOverflow,
  isAuthMode,
  isHealthState,
  isPlainObject,
  isRfc3339,
  isSecretRef,
  isSensitivity,
  policyFromManifest,
  validateEventInput,
} from "@kizuki/core";
import type {
  Connector,
  Cursor,
  Manifest,
  RunContext,
  SecretResolver,
  SignInIo,
  SyncBatch,
} from "@kizuki/core";
import { InMemoryLedger } from "./ledger";
import { checkPurgeFixture, type PurgeConformanceFactory } from "./purge-conformance";
import { resolveSensitivity } from "./sensitivity";
import { errorMessage, isNonNegSafeInt } from "./util";

export interface ConformanceHost {
  backfill(cursor: Cursor | null): Promise<SyncBatch>;
  sync(cursor: Cursor | null): Promise<SyncBatch>;
}

export interface TombstoneConformanceHooks {
  prepare(host: ConformanceHost): Promise<Cursor | null>;
  mutate(): Promise<void>;
}

export interface UnavailableConformanceHooks {
  connector: Connector;
  checkpoint?: Cursor | null;
}

export interface ConformanceOptions {
  purgeFixture?: PurgeConformanceFactory;
  backfillTwice?: boolean;
  tombstone?: TombstoneConformanceHooks;
  unavailable?: UnavailableConformanceHooks;
  deadlineMs?: number;
}

export interface ConformanceResult {
  pass: boolean;
  failures: string[];
}

type Timed = <T>(label: string, operation: () => Promise<T>) => Promise<T>;

const MAX_HEALTH_DETAIL = 256;
const MAX_SIGNIN_TEXT = 512;
const MAX_PAGES = 64;
const DEFAULT_DEADLINE_MS = 30_000;
const CORRUPT_CURSOR = "\u0000not-a-cursor";
const HAS_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const CAPABILITY_METHODS = {
  backfill: "backfill",
  sync: "sync",
  purge: "purgeSource",
  fixture: "fixture",
} as const;

class HostLease implements ConformanceHost {
  private store = new Map<string, string>();

  constructor(
    private readonly connector: Connector,
    private readonly hosted: boolean,
  ) {}

  fork(): HostLease {
    const copy = new HostLease(this.connector, this.hosted);
    copy.store = new Map(this.store);
    return copy;
  }

  backfill(cursor: Cursor | null): Promise<SyncBatch> {
    return this.run((ctx) => this.connector.backfill(cursor, ctx));
  }

  sync(cursor: Cursor | null): Promise<SyncBatch> {
    return this.run((ctx) => this.connector.sync(cursor, ctx));
  }

  private async run(call: (context: RunContext | undefined) => Promise<SyncBatch>): Promise<SyncBatch> {
    const batch = await call(this.hosted ? { cursor_store: new Map(this.store) } : undefined);
    this.commit(batch);
    return batch;
  }

  private commit(batch: unknown): void {
    if (!isPlainObject(batch) || batch["cursor_store"] === undefined) return;
    if (!this.hosted) {
      throw new Error("batch carries cursor_store without the manifest capability");
    }
    if (batch["status"] === "unavailable") return;
    const delta = batch["cursor_store"];
    const problem =
      cursorStoreDeltaError(delta) ??
      cursorStoreOverflow(this.store, delta as Readonly<Record<string, string | null>>);
    if (problem !== null) throw new Error(problem);
    for (const [key, value] of Object.entries(delta as Record<string, string | null>)) {
      if (value === null) this.store.delete(key);
      else this.store.set(key, value);
    }
  }
}

const leaseFor = (connector: Connector, manifest: Manifest): HostLease =>
  new HostLease(connector, manifest.capabilities.cursor_store === "host");

export async function runConformance(
  connector: Connector,
  opts: ConformanceOptions = {},
): Promise<ConformanceResult> {
  try {
    return await runConformanceChecks(connector, opts);
  } catch (error) {
    return {
      pass: false,
      failures: [`conformance battery crashed: ${errorMessage(error)}`],
    };
  }
}

async function runConformanceChecks(
  connector: Connector,
  opts: ConformanceOptions,
): Promise<ConformanceResult> {
  const failures: string[] = [];
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const timed: Timed = (label, op) => withDeadline(label, deadlineMs, op);
  const done = (): ConformanceResult => ({ pass: failures.length === 0, failures });

  let rawManifest: unknown;
  try {
    rawManifest = connector.manifest();
  } catch (error) {
    failures.push(`manifest() rejected: ${errorMessage(error)}`);
    return done();
  }
  const manifest = parseManifest(rawManifest, failures);
  if (manifest === undefined) return done();
  checkManifestFrozen(connector, manifest, failures);
  for (const [cap, method] of Object.entries(CAPABILITY_METHODS)) {
    if (
      manifest.capabilities[cap as keyof typeof CAPABILITY_METHODS] &&
      typeof connector[method] !== "function"
    ) {
      failures.push(`capabilities.${cap}: declared but ${method}() is missing`);
    }
  }

  const interactive = manifest.auth_modes.some((mode) => mode === "sign_in" || mode === "oauth");
  if (interactive && typeof connector.signIn !== "function") {
    failures.push("manifest.auth_modes: declares an interactive mode but signIn() is not implemented");
  }
  if (!interactive && typeof connector.signIn === "function") {
    failures.push("manifest.auth_modes: signIn() exists but no interactive mode is declared");
  }

  await checkHealth(connector, "health", timed, failures);

  let fixtureEvents: unknown[] | undefined;
  if (manifest.capabilities.fixture) {
    try {
      const fixture = await timed("fixture", () => connector.fixture());
      if (!Array.isArray(fixture) || fixture.length === 0) {
        failures.push("fixture capability declared but fixture() returned no events");
      } else {
        fixtureEvents = fixture;
        inspectEvents(fixture, "fixture", manifest, failures);
      }
    } catch (error) {
      failures.push(`fixture capability declared but fixture() rejected: ${errorMessage(error)}`);
    }
  } else {
    await expectNotSupported("fixture", () => timed("fixture absent", () => connector.fixture()), failures);
  }

  for (const cap of ["backfill", "sync"] as const) {
    if (manifest.capabilities[cap]) {
      try {
        const batch = await timed(`${cap}(null)`, () => leaseFor(connector, manifest)[cap](null));
        inspectBatch(batch, `${cap}(null)`, manifest, failures);
      } catch (error) {
        failures.push(`${cap} capability declared but ${cap}(null) rejected: ${errorMessage(error)}`);
      }
    } else {
      await expectNotSupported(cap, () => timed(`${cap} absent`, () => connector[cap](null)), failures);
    }
  }

  if (manifest.capabilities.purge) {
    await checkPurgeFixture(connector, opts.purgeFixture, timed, failures);
  } else {
    await expectNotSupported(
      "purge",
      () => timed("purge absent", () => connector.purgeSource("conformance:subject")),
      failures,
    );
  }

  if (fixtureEvents !== undefined) {
    checkLedgerRoundTrip(
      fixtureEvents,
      fixtureEvents,
      "fixture round-trip: first accept did not store every event",
      "fixture round-trip: repeated accept was not entirely duplicate",
      failures,
    );
  }

  if (manifest.required_secrets.length > 0) {
    const rejectResolver: SecretResolver = async (ref) => {
      throw new KizukiError("missing_secret", `missing ${ref}`);
    };
    try {
      await timed("connect fail-closed", () => connector.connect(rejectResolver));
      failures.push("connect fail-closed: connector accepted missing required secrets");
    } catch (error) {
      if (!(error instanceof KizukiError)) {
        failures.push("connect fail-closed: rejection was not a KizukiError");
      }
    }
  }

  if (manifest.capabilities.backfill && opts.backfillTwice !== false) {
    try {
      const first = inspectBatch(
        await timed("first backfill", () => leaseFor(connector, manifest).backfill(null)),
        "first backfill",
        manifest,
        failures,
      );
      const second = inspectBatch(
        await timed("second backfill", () => leaseFor(connector, manifest).backfill(null)),
        "second backfill",
        manifest,
        failures,
      );
      if (first !== undefined && second !== undefined) {
        if (first.events.length !== second.events.length) {
          failures.push("double-backfill: event counts differ");
        }
        checkLedgerRoundTrip(
          first.events,
          second.events,
          "double-backfill: first batch was not entirely stored",
          "double-backfill: second batch was not entirely duplicate",
          failures,
        );
      }
    } catch (error) {
      failures.push(`double-backfill rejected: ${errorMessage(error)}`);
    }
  }

  if (manifest.capabilities.backfill) {
    await checkPagination(connector, manifest, timed, failures);
  }
  if (opts.unavailable !== undefined) {
    await checkUnavailable(opts.unavailable, timed, failures);
  }
  await checkDeclaredSignIn(connector, manifest, timed, failures);

  if (manifest.capabilities.tombstones && opts.tombstone === undefined) {
    failures.push("tombstones capability declared but no tombstone hooks were supplied to the suite");
  } else if (manifest.capabilities.tombstones && opts.tombstone !== undefined) {
    try {
      const host = leaseFor(connector, manifest);
      const cursor = await opts.tombstone.prepare(host);
      await opts.tombstone.mutate();
      const batch = inspectBatch(
        await timed("tombstone sync", () => host.sync(cursor)),
        "tombstone sync",
        manifest,
        failures,
      );
      if (batch !== undefined && !batch.events.some((event) => event.deleted === true)) {
        failures.push("tombstone sync emitted no deleted event");
      }
    } catch (error) {
      failures.push(`tombstone check rejected: ${errorMessage(error)}`);
    }
  }

  await checkRevoke(connector, manifest, timed, failures);
  return done();
}

function checkLedgerRoundTrip(
  firstBatch: readonly unknown[],
  secondBatch: readonly unknown[],
  firstFail: string,
  secondFail: string,
  failures: string[],
): void {
  const ledger = new InMemoryLedger();
  try {
    if (!ledger.acceptMany(firstBatch).every((a) => a.status === "stored")) failures.push(firstFail);
    if (!ledger.acceptMany(secondBatch).every((a) => a.status === "duplicate")) failures.push(secondFail);
  } finally {
    ledger.close();
  }
}

function parseManifest(raw: unknown, failures: string[]): Manifest | undefined {
  if (!isPlainObject(raw)) {
    failures.push("manifest: must be an object");
    return undefined;
  }
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (raw["schema"] !== CONNECTOR_SCHEMA) {
    failures.push(`manifest.schema: must be ${CONNECTOR_SCHEMA}`);
  }
  for (const field of ["connector_id", "version", "implementation"] as const) {
    if (!nonEmpty(raw[field])) failures.push(`manifest.${field}: must be a non-empty string`);
  }
  if (!isNonNegSafeInt(raw["contract_minor"])) {
    failures.push("manifest.contract_minor: must be a non-negative integer");
  }
  if (!Array.isArray(raw["allowed_egress"]) || !raw["allowed_egress"].every(nonEmpty)) {
    failures.push("manifest.allowed_egress: must be an array of hosts");
  }
  if (raw["cursor_schema"] !== null && !nonEmpty(raw["cursor_schema"])) {
    failures.push("manifest.cursor_schema: must be a schema id or null");
  }
  for (const field of ["default_sensitivity", "sensitivity_floor"] as const) {
    if (!isSensitivity(raw[field])) failures.push(`manifest.${field}: must be a sensitivity label`);
  }
  if (!Array.isArray(raw["kinds"]) || raw["kinds"].length === 0 || !raw["kinds"].every(nonEmpty)) {
    failures.push("manifest.kinds: must contain non-empty strings");
  }
  const caps = raw["capabilities"];
  if (!isPlainObject(caps)) {
    failures.push("manifest.capabilities: must be an object");
  } else {
    for (const cap of ["backfill", "sync", "tombstones", "purge", "fixture"] as const) {
      if (typeof caps[cap] !== "boolean") failures.push(`manifest.capabilities.${cap}: must be boolean`);
    }
    if (caps["cursor_store"] !== undefined && caps["cursor_store"] !== "host") {
      failures.push('manifest.capabilities.cursor_store: must be "host" when present');
    }
  }
  if (!Array.isArray(raw["required_secrets"]) || !raw["required_secrets"].every(isSecretRef)) {
    failures.push("manifest.required_secrets: must contain secret_ref URIs");
  }
  if (typeof raw["emits_sensitivity_hint"] !== "boolean") {
    failures.push("manifest.emits_sensitivity_hint: must be boolean");
  }
  const authModes = raw["auth_modes"];
  if (!Array.isArray(authModes) || authModes.length === 0 || !authModes.every(isAuthMode)) {
    failures.push(`manifest.auth_modes: must be a non-empty array of ${AUTH_MODES.join(" | ")}`);
  }
  return failures.length > 0 ? undefined : (raw as unknown as Manifest);
}

function checkManifestFrozen(connector: Connector, manifest: Manifest, failures: string[]): void {
  const snapshot = JSON.stringify(manifest);
  const kinds = manifest.kinds as string[];
  const before = kinds.length;
  try {
    kinds.push("conformance-mutation");
    if (kinds.length !== before) {
      kinds.length = before;
      failures.push("manifest: arrays are mutable");
    }
  } catch {
    // Frozen arrays throw.
  }
  if (JSON.stringify(connector.manifest()) !== snapshot) {
    failures.push("manifest: mutation changed a later manifest() call");
  }
}

async function checkHealth(
  connector: Connector,
  label: string,
  timed: Timed,
  failures: string[],
): Promise<HealthReport | undefined> {
  try {
    const report = await timed(label, () => connector.health());
    const validShape =
      report instanceof HealthReport ||
      (isPlainObject(report) && isHealthState(report["state"]) && typeof report["checked_at"] === "string");
    if (!validShape) {
      failures.push(`${label}: did not return a HealthReport`);
      return undefined;
    }
    if (!isHealthState(report.state)) failures.push(`${label}: state is not a HealthState`);
    if (!isRfc3339(report.checked_at)) failures.push(`${label}: checked_at is not RFC3339`);
    if (report.last_success_at !== undefined && !isRfc3339(report.last_success_at)) {
      failures.push(`${label}: last_success_at is not RFC3339`);
    }
    if (report.detail !== undefined) {
      if (typeof report.detail !== "string") {
        failures.push(`${label}: detail must be a string`);
      } else if (report.detail.length > MAX_HEALTH_DETAIL) {
        failures.push(`${label}: detail exceeds ${MAX_HEALTH_DETAIL} characters`);
      } else if (HAS_CONTROL_CHARS.test(report.detail)) {
        failures.push(`${label}: detail contains control characters`);
      }
    }
    return report;
  } catch (error) {
    failures.push(`${label} rejected: ${errorMessage(error)}`);
    return undefined;
  }
}

async function checkPagination(
  connector: Connector,
  manifest: Manifest,
  timed: Timed,
  failures: string[],
): Promise<void> {
  const seen = new Set<string>();
  const lease = leaseFor(connector, manifest);
  let cursor: Cursor | null = null;
  let pages = 0;
  let firstCursor: Cursor | null | undefined;
  let afterFirst: HostLease | undefined;
  try {
    while (pages < MAX_PAGES) {
      const batch = inspectBatch(
        await timed(`page ${pages}`, () => lease.backfill(cursor)),
        `page ${pages}`,
        manifest,
        failures,
      );
      if (batch === undefined) return;
      if (pages === 0) {
        firstCursor = batch.cursor;
        afterFirst = lease.fork();
      }
      const fresh = batch.events.filter((event) => !seen.has(event.source_record_id));
      if (fresh.length === 0) break;
      for (const event of fresh) seen.add(event.source_record_id);
      if (batch.cursor === null || Object.getOwnPropertyDescriptor(batch, "has_more")?.value === false) break;
      if (batch.cursor === cursor) {
        failures.push("pagination: cursor did not advance while still emitting new records");
        return;
      }
      cursor = batch.cursor;
      pages += 1;
    }
    if (pages >= MAX_PAGES) {
      failures.push(`pagination: did not exhaust within ${MAX_PAGES} pages`);
    }
  } catch (error) {
    failures.push(`pagination rejected: ${errorMessage(error)}`);
    return;
  }

  if (firstCursor !== undefined && firstCursor !== null) {
    try {
      const baseLease = afterFirst ?? leaseFor(connector, manifest);
      const replayed = inspectBatch(
        await timed("cursor replay", () => baseLease.fork().backfill(firstCursor)),
        "cursor replay",
        manifest,
        failures,
      );
      const original = inspectBatch(
        await timed("cursor replay again", () => baseLease.fork().backfill(firstCursor)),
        "cursor replay again",
        manifest,
        failures,
      );
      if (
        replayed !== undefined &&
        original !== undefined &&
        JSON.stringify(idsOf(replayed)) !== JSON.stringify(idsOf(original))
      ) {
        failures.push("pagination: replaying a cursor was not stable");
      }
    } catch (error) {
      failures.push(`cursor replay rejected: ${errorMessage(error)}`);
    }
  }

  if (manifest.cursor_schema !== null && manifest.cursor_schema !== undefined) {
    await expectTypedRejection(
      () => timed("corrupt cursor", () => leaseFor(connector, manifest).backfill(CORRUPT_CURSOR)),
      "pagination: a corrupt cursor was accepted",
      "pagination: a corrupt cursor must throw a typed connector error",
      failures,
    );
  }
}

async function checkUnavailable(
  hooks: UnavailableConformanceHooks,
  timed: Timed,
  failures: string[],
): Promise<void> {
  const checkpoint = hooks.checkpoint ?? null;
  try {
    const lease = new HostLease(
      hooks.connector,
      hooks.connector.manifest().capabilities.cursor_store === "host",
    );
    const batch = await timed("unavailable backfill", () => lease.backfill(checkpoint));
    if (batch.events.length === 0 && batch.cursor !== checkpoint) {
      failures.push("unavailable: empty page advanced the cursor (unavailable is not empty)");
      return;
    }
    if (batch.events.length === 0 && batch.status !== "unavailable") {
      failures.push("unavailable: returned an empty page instead of a typed failure");
    }
  } catch (error) {
    if (errorCode(error) === undefined) {
      failures.push("unavailable: rejection was not a typed connector error");
    }
  }
  const report = await checkHealth(hooks.connector, "unavailable health", timed, failures);
  if (report?.state === "ok") {
    failures.push("unavailable: health reported ok for an unusable source");
  }
}

async function checkDeclaredSignIn(
  connector: Connector,
  manifest: Manifest,
  timed: Timed,
  failures: string[],
): Promise<void> {
  for (const mode of manifest.auth_modes) {
    if (mode === "none" || mode === "secret_ref") continue;
    if (mode === "sign_in" || mode === "oauth") {
      await checkInteractiveSignIn(connector, mode, timed, failures);
      continue;
    }
    const _exhaustive: never = mode;
    failures.push(`manifest.auth_modes: unhandled mode ${_exhaustive}`);
  }
}

async function checkInteractiveSignIn(
  connector: Connector,
  mode: "sign_in" | "oauth",
  timed: Timed,
  failures: string[],
): Promise<void> {
  if (typeof connector.signIn !== "function") return;
  const notices: string[] = [];
  const urls: string[] = [];
  const io: SignInIo = {
    prompt: async () => {
      throw new KizukiError("timeout", "sign-in cancelled", { retryable: false });
    },
    notify: (text) => {
      notices.push(text);
    },
    openUrl: async (url) => {
      urls.push(url);
    },
  };
  await expectTypedRejection(
    () =>
      timed(`signIn(${mode}) cancel`, () =>
        connector.signIn!(io, {
          write: async () => {
            failures.push(`signIn(${mode}): wrote state after cancellation`);
          },
        }),
      ),
    `signIn(${mode}): cancel returned success`,
    `signIn(${mode}): cancellation was not a typed error`,
    failures,
  );
  for (const text of [...notices, ...urls]) {
    if (text.length > MAX_SIGNIN_TEXT) {
      failures.push(`signIn(${mode}): emitted text exceeds ${MAX_SIGNIN_TEXT}`);
    }
    if (HAS_CONTROL_CHARS.test(text)) {
      failures.push(`signIn(${mode}): emitted control characters`);
    }
  }
}

async function checkRevoke(
  connector: Connector,
  manifest: Manifest,
  timed: Timed,
  failures: string[],
): Promise<void> {
  try {
    await timed("revoke", () => connector.revoke());
  } catch (error) {
    failures.push(`revoke rejected: ${errorMessage(error)}`);
    return;
  }
  try {
    await timed("revoke again", () => connector.revoke());
  } catch (error) {
    failures.push(`revoke is not idempotent: ${errorMessage(error)}`);
  }
  if (manifest.auth_modes.includes("none")) return;
  try {
    const report = await timed("health after revoke", () => connector.health());
    if (report.state === "ok") failures.push("revoke: health stayed ok after access ended");
  } catch {
    // Typed health failure after revoke is honest.
  }
  await expectTypedRejection(
    () => timed("backfill after revoke", () => leaseFor(connector, manifest).backfill(null)),
    "revoke: backfill still succeeded after access ended",
    "revoke: later backfill was not a typed connector error",
    failures,
  );
}

function inspectBatch(
  raw: unknown,
  label: string,
  manifest: Manifest,
  failures: string[],
): SyncBatch | undefined {
  if (
    !isPlainObject(raw) ||
    !Array.isArray(raw["events"]) ||
    !(raw["cursor"] === null || typeof raw["cursor"] === "string")
  ) {
    failures.push(`${label}: did not return a SyncBatch shape`);
    return undefined;
  }
  const completion = Object.getOwnPropertyDescriptor(raw, "has_more");
  if (
    completion !== undefined &&
    (!Object.hasOwn(completion, "value") || typeof completion.value !== "boolean")
  ) {
    failures.push(`${label}: has_more must be an own boolean data property`);
    return undefined;
  }
  inspectEvents(raw["events"], label, manifest, failures);
  return {
    ...raw,
    ...(completion === undefined ? {} : { has_more: completion.value }),
  } as unknown as SyncBatch;
}

function inspectEvents(
  events: unknown[],
  label: string,
  manifest: Manifest,
  failures: string[],
): void {
  events.forEach((event, index) => {
    const validated = validateEventInput(event);
    if (!validated.ok) {
      failures.push(`${label}[${index}]: ${validated.errors.join("; ")}`);
      return;
    }
    if (validated.value.connector_id !== manifest.connector_id) {
      failures.push(`${label}[${index}]: connector_id does not match manifest`);
    }
    if (!manifest.kinds.includes(validated.value.kind)) {
      failures.push(`${label}[${index}]: kind is not declared in manifest`);
    }
    const resolved = resolveSensitivity(policyFromManifest(manifest), validated.value.sensitivity_hint);
    if (!isSensitivity(resolved)) {
      failures.push(`${label}[${index}]: resolved sensitivity is unlabeled`);
    }
  });
}

async function expectTypedRejection(
  operation: () => Promise<unknown>,
  onSuccess: string,
  onUntyped: string,
  failures: string[],
): Promise<void> {
  try {
    await operation();
    failures.push(onSuccess);
  } catch (error) {
    if (errorCode(error) === undefined) failures.push(onUntyped);
  }
}

async function expectNotSupported(
  capability: string,
  operation: () => Promise<unknown>,
  failures: string[],
): Promise<void> {
  try {
    await operation();
    failures.push(`capabilities.${capability}: absent but the method returned a value`);
  } catch (error) {
    if (errorCode(error) !== "not_supported") {
      failures.push(`capabilities.${capability}: absent method must throw not_supported`);
    }
  }
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof KizukiError) return error.code;
  if (
    error instanceof Error &&
    error.constructor !== Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.length > 0
  ) {
    return error.code;
  }
  return undefined;
}

const idsOf = (batch: SyncBatch): string[] => batch.events.map((event) => event.source_record_id);

async function withDeadline<T>(label: string, ms: number, operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new KizukiError("timeout", `${label} exceeded ${ms}ms`, { retryable: true }));
    }, ms);
  });
  try {
    const pending = Promise.resolve().then(operation);
    pending.catch(() => undefined);
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
