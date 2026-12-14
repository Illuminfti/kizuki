import { parseIcsState, XApiConnector, createXApiConnector, inspectXApiState, type XApiConfig, createMarkdownFolderConnector, MARKDOWN_FOLDER_CONNECTOR_ID, MAX_FILES, LEGACY_EVENTS_AUTH_MODES, LEGACY_EVENTS_CONNECTOR_ID, LEGACY_WIKI_AUTH_MODES, LEGACY_WIKI_CONNECTOR_ID, REGISTRY, getConnector, createLegacyWikiConnector, type MarkdownFolderConfig, type MarkdownFolderDeps, type MarkdownFileIdentity, type LegacyWikiConfig, type LegacyWikiDeps, type LegacyWikiIdentity } from "@kizuki/connectors";
import { xApiClient, xApiRequiredFields, xApiStateConfig } from "./x-api";
import type { Connection, ConnectionStateReader, Connector, HealthState, SecretResolver, SignInIo } from "@kizuki/core";
import { ConnectionStateStore, EVENT_LIMITS, MAX_PROPOSAL_BODY_CHARS, createStatePersister, enrollConnection, inspectSourceGrant, isPlainObject, listConnections, sourceCaptureAdmission, targetProblem } from "@kizuki/core";
import { GoogleCalendarConnector, createGoogleCalendarConnector, inspectGoogleCalendarState, type GoogleCalendarConnectorConfig } from "@kizuki/connector-google-calendar";
import { googleCalendarClient, googleCalendarRequiredFields, googleCalendarStateConfig } from "./google-calendar";
import { GmailConnector, createGmailConnector, inspectGmailState, type GmailConnectorConfig } from "@kizuki/connector-gmail";
import { gmailClient, gmailRequiredFields, gmailStateConfig } from "./gmail";
import { TelegramConnector, type TelegramConnectorConfig, type TelegramDeps } from "@kizuki/connector-telegram";
import type { Database } from "bun:sqlite";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { errorText } from "./output";
import { tokenResolver, validTokenRef } from "./secrets";
import { consentHint, sourceConsentPurged } from "./source-consent";
import { movedAway, movedAwayMarks, recordHistory } from "./mirror-history";

export const HOST_STATE_SCHEMA = "kizuki.cli.connection-state/v1" as const;

export interface HostConnectionState {
  schema: typeof HOST_STATE_SCHEMA;
  connector_id: string;
  config:
    | { path: string; exclude_cwd?: readonly string[]; include_headless?: boolean; base_url?: never; token_secret_ref?: never }
    | { base_url: string; token_secret_ref: string; path?: never }
    | { secret_ref: string; path?: never; base_url?: never; token_secret_ref?: never }
    | { state_ref: string; path?: never; base_url?: never; token_secret_ref?: never; secret_ref?: never };
}

export class ConnectionError extends Error {
  override name = "ConnectionError";
}

const SOURCE_KEY = /^[0-9A-HJKMNPQRSTVWXYZ]{26}$/;
const MARKDOWN_SHA256 = /^[0-9a-f]{64}$/;
const WIKI_MAX_FILES = 50_000;
const SESSION_CONNECTOR_IDS = ["kizuki.claude-code-sessions", "kizuki.codex-sessions"];
const OAUTH_CONNECTOR_IDS = ["kizuki.gmail", "kizuki.google-calendar", "kizuki.x"];
const SIGN_IN_CONNECTOR_IDS = ["kizuki.imap", "kizuki.telegram", ...OAUTH_CONNECTOR_IDS];
const ALLOWED_FIELD_SET = ["text", "subjects", "attachments", "metadata"] as const;
const PORTABLE_PATH_IDS = Object.freeze([
  "kizuki.markdown-folder", "kizuki.import-chatgpt", "kizuki.import-claude", "kizuki.import-beacon",
  "kizuki.import-whatsapp", "kizuki.import-pocket", "kizuki.import-omnivore", "kizuki.import-x-archive",
  "kizuki.screenpipe", "kizuki.claude-code-sessions", "kizuki.codex-sessions",
]);

type HostConnectorFactoryDeps = Partial<TelegramDeps> & Partial<MarkdownFolderDeps> & {
  wikiCommittedFiles?: LegacyWikiDeps["committedFiles"];
  wikiRecordHistory?: LegacyWikiDeps["recordHistory"];
};

function isValidRelpath(relpath: unknown, seen: Set<string>): relpath is string {
  return typeof relpath === "string" && relpath.length > 0 && new TextEncoder().encode(relpath).byteLength <= EVENT_LIMITS.sourceRecordIdBytes && !seen.has(relpath);
}

/** Latest live Markdown identities for one enrolled source (metadata only; fail closed). */
export function markdownCommittedIdentities(db: Database, sourceKey: string): Array<[string, MarkdownFileIdentity]> {
  if (!SOURCE_KEY.test(sourceKey)) throw new ConnectionError("markdown committed identities require a source key");
  type Row = { relpath: string; sha256: unknown; size: unknown; subject_sha256: unknown; accepted_at: string; event_id: string };
  let rows: Row[];
  let marks: ReturnType<typeof movedAwayMarks>;
  try {
    marks = movedAwayMarks(db, MARKDOWN_FOLDER_CONNECTOR_ID, sourceKey);
    rows = db.query<Row, [string, string, number]>(
      `SELECT relpath, sha256, size, subject_sha256, accepted_at, event_id FROM (
         SELECT e.source_record_id AS relpath, json_extract(e.metadata, '$.sha256') AS sha256,
                json_extract(e.metadata, '$.size') AS size, json_extract(e.metadata, '$.subject_sha256') AS subject_sha256,
                e.accepted_at AS accepted_at, e.event_id AS event_id, e.deleted,
                ROW_NUMBER() OVER (PARTITION BY e.source_record_id ORDER BY e.accepted_at DESC, e.event_id DESC) AS rn
           FROM events e JOIN source_event_bindings b ON b.event_id = e.event_id
          WHERE b.source_key = ? AND e.connector_id = ?
       ) WHERE rn = 1 AND deleted = 0 LIMIT ?`,
    ).all(sourceKey, MARKDOWN_FOLDER_CONNECTOR_ID, MAX_FILES + 1);
  } catch (error) {
    throw new ConnectionError(`markdown committed identities are unreadable: ${errorText(error)}`);
  }
  if (rows.length > MAX_FILES) throw new ConnectionError("markdown committed identities exceed the scan bound");
  const files: Array<[string, MarkdownFileIdentity]> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (movedAway(marks, row.relpath, row)) continue;
    const { relpath, sha256, size, subject_sha256: subject } = row;
    if (!isValidRelpath(relpath, seen) || typeof sha256 !== "string" || !MARKDOWN_SHA256.test(sha256) || typeof size !== "number" || !Number.isInteger(size) || size < 0 || size > EVENT_LIMITS.textBytes || (subject !== null && (typeof subject !== "string" || !MARKDOWN_SHA256.test(subject)))) {
      throw new ConnectionError("markdown committed identities are incompatible with scan policy");
    }
    seen.add(relpath);
    files.push([relpath, { sha256, size, ...(typeof subject === "string" ? { subject_sha256: subject } : {}) }]);
  }
  return files;
}

function longerThanProposal(db: Database, eventId: string, chars: number, bytes: number): boolean {
  if (chars > MAX_PROPOSAL_BODY_CHARS) return true;
  if (chars + Math.floor((bytes - chars) / 3) <= MAX_PROPOSAL_BODY_CHARS) return false;
  try {
    const row = db.query<{ text: string }, [string]>("SELECT text FROM events WHERE event_id = ?").get(eventId);
    return row !== null && row.text.length > MAX_PROPOSAL_BODY_CHARS;
  } catch (error) {
    throw new ConnectionError(`wiki committed identities are unreadable: ${errorText(error)}`);
  }
}

/** Latest live wiki identities for one enrolled source (metadata only; fail closed). */
export function wikiCommittedIdentities(db: Database, sourceKey: string): Array<[string, LegacyWikiIdentity]> {
  if (!SOURCE_KEY.test(sourceKey)) throw new ConnectionError("wiki committed identities require a source key");
  type Row = { event_id: string; accepted_at: string; relpath: string; hash: unknown; plan: unknown; target: unknown; marked: number; chars: number; bytes: number };
  let rows: Row[];
  let marks: ReturnType<typeof movedAwayMarks>;
  try {
    marks = movedAwayMarks(db, LEGACY_WIKI_CONNECTOR_ID, sourceKey);
    rows = db.query<Row, [string, string, number]>(
      `SELECT event_id, accepted_at, relpath, hash, plan, target, marked, chars, bytes FROM (
         SELECT e.event_id, e.accepted_at AS accepted_at, e.source_record_id AS relpath,
                json_extract(e.metadata, '$.sha256') AS hash, json_extract(e.metadata, '$.plan_sha256') AS plan,
                json_extract(e.metadata, '$.page_candidate.target') AS target,
                json_type(e.metadata, '$.body_truncated') IS NOT NULL AS marked,
                length(e.text) AS chars, length(CAST(e.text AS BLOB)) AS bytes, e.deleted,
                ROW_NUMBER() OVER (PARTITION BY e.source_record_id ORDER BY e.accepted_at DESC, e.event_id DESC) AS rn
           FROM events e JOIN source_event_bindings b ON b.event_id = e.event_id
          WHERE b.source_key = ? AND e.connector_id = ?
       ) WHERE rn = 1 AND deleted = 0 LIMIT ?`,
    ).all(sourceKey, LEGACY_WIKI_CONNECTOR_ID, WIKI_MAX_FILES + 1);
  } catch (error) {
    throw new ConnectionError(`wiki committed identities are unreadable: ${errorText(error)}`);
  }
  if (rows.length > WIKI_MAX_FILES) throw new ConnectionError("wiki committed identities exceed the scan bound");
  const files: Array<[string, LegacyWikiIdentity]> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isValidRelpath(row.relpath, seen)) throw new ConnectionError("wiki committed identities are incompatible with scan policy");
    seen.add(row.relpath);
    if (movedAway(marks, row.relpath, row) || typeof row.target !== "string" || targetProblem(row.target) !== null) continue;
    const unstaged = row.marked === 0 && longerThanProposal(db, row.event_id, row.chars, row.bytes);
    files.push([row.relpath, {
      hash: !unstaged && typeof row.hash === "string" && MARKDOWN_SHA256.test(row.hash) ? row.hash : "",
      target: row.target,
      ...(typeof row.plan === "string" && MARKDOWN_SHA256.test(row.plan) ? { plan: row.plan } : {}),
    }]);
  }
  return files;
}

export function encodeHostState(state: HostConnectionState): Uint8Array {
  const isSession = SESSION_CONNECTOR_IDS.includes(state.connector_id);
  const config = state.config.path !== undefined
    ? {
        path: state.config.path,
        ...(isSession && state.config.exclude_cwd !== undefined ? { exclude_cwd: state.config.exclude_cwd } : {}),
        ...(isSession && state.config.include_headless !== undefined ? { include_headless: state.config.include_headless } : {}),
      }
    : state.config.base_url !== undefined
      ? { base_url: state.config.base_url, token_secret_ref: state.config.token_secret_ref }
      : "state_ref" in state.config ? { state_ref: state.config.state_ref } : { secret_ref: state.config.secret_ref };
  return new TextEncoder().encode(JSON.stringify({ schema: state.schema, connector_id: state.connector_id, config }));
}

export function decodeHostState(bytes: Uint8Array, connectorId: string): HostConnectionState {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new ConnectionError("connection state is not valid UTF-8"); }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; }
  catch { throw new ConnectionError("connection state is not valid JSON"); }
  if (!isPlainObject(parsed)) throw new ConnectionError("connection state is not an object");
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 3 || keys[0] !== "config" || keys[1] !== "connector_id" || keys[2] !== "schema") throw new ConnectionError("connection state has unexpected keys");
  if (parsed["schema"] !== HOST_STATE_SCHEMA) throw new ConnectionError("connection state schema is not recognized");
  if (parsed["connector_id"] !== connectorId) throw new ConnectionError("connection state connector_id does not match");
  const config = parsed["config"];
  if (!isPlainObject(config)) throw new ConnectionError("connection state config is not an object");
  const configKeys = Object.keys(config);
  if (connectorId === "kizuki.beeper") {
    const endpoint = config["base_url"], ref = config["token_secret_ref"];
    if (configKeys.length !== 2 || typeof endpoint !== "string" || typeof ref !== "string" || !validTokenRef(ref)) {
      throw new ConnectionError("Beeper connection state requires an endpoint and a supported token reference");
    }
    getConnector(connectorId, { base_url: endpoint, token_secret_ref: ref });
    return { schema: HOST_STATE_SCHEMA, connector_id: connectorId, config: { base_url: endpoint, token_secret_ref: ref } };
  }
  if (connectorId === "kizuki.imap") {
    const ref = config["secret_ref"];
    if (configKeys.length !== 1 || typeof ref !== "string" || !/^file:connections\/[0-9A-HJKMNPQRSTVWXYZ]{26}\.state$/.test(ref)) {
      throw new ConnectionError("IMAP connection state requires a core-minted state reference");
    }
    return { schema: HOST_STATE_SCHEMA, connector_id: connectorId, config: { secret_ref: ref } };
  }
  const session = SESSION_CONNECTOR_IDS.includes(connectorId);
  if (session ? configKeys.some((key) => !["path", "exclude_cwd", "include_headless"].includes(key)) : configKeys.length !== 1 || configKeys[0] !== "path") {
    throw new ConnectionError("connection state config has unexpected keys");
  }
  const path = config["path"];
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path)) throw new ConnectionError("connection state path must be absolute");
  const excluded = config["exclude_cwd"], headless = config["include_headless"];
  if (session && excluded !== undefined && (!Array.isArray(excluded) || excluded.length > 64 || !excluded.every((dir) => typeof dir === "string" && isAbsolute(dir)))) {
    throw new ConnectionError("session connection excludes must be at most 64 absolute directories");
  }
  if (session && headless !== undefined && typeof headless !== "boolean") throw new ConnectionError("session connection include_headless must be a boolean");
  return {
    schema: HOST_STATE_SCHEMA,
    connector_id: connectorId,
    config: { path, ...(excluded === undefined ? {} : { exclude_cwd: excluded as string[] }), ...(headless === undefined ? {} : { include_headless: headless as boolean }) },
  };
}

export function connectorAuthModes(id: string): readonly string[] | null {
  if (id === LEGACY_EVENTS_CONNECTOR_ID) return LEGACY_EVENTS_AUTH_MODES;
  if (id === LEGACY_WIKI_CONNECTOR_ID) return LEGACY_WIKI_AUTH_MODES;
  for (const config of [{}, { path: "/var/empty" }, { token_secret_ref: "env:BEEPER_TOKEN" }] as const) {
    try { return getConnector(id, config).manifest().auth_modes; } catch {}
  }
  return null;
}

export function portableLocalAdapter(): import("@kizuki/core").PortableLocalAdapter {
  for (const id of PORTABLE_PATH_IDS) {
    const manifest = getConnector(id, { path: "/var/empty" }).manifest();
    if (manifest.auth_modes.length !== 1 || manifest.auth_modes[0] !== "none" || manifest.required_secrets.length !== 0) {
      throw new ConnectionError("portable local connector contract changed");
    }
  }
  return Object.freeze({
    connector_ids: PORTABLE_PATH_IDS,
    decode(id: string, bytes: Uint8Array) {
      const state = decodeHostState(bytes, id);
      if (state.config.path === undefined) throw new ConnectionError("portable connection requires a local path");
      if ((state.config.exclude_cwd?.length ?? 0) > 0 || state.config.include_headless === false) {
        throw new ConnectionError("portable path-only state cannot preserve session capture filters");
      }
      return Object.freeze({ path: state.config.path });
    },
    encode: (id: string, config: { readonly path: string }) => encodeHostState({ schema: HOST_STATE_SCHEMA, connector_id: id, config }),
  });
}

export function listEnrollableConnectorIds(): string[] {
  return Object.keys(REGISTRY).sort().filter((id) => {
    const modes = connectorAuthModes(id);
    return modes?.includes("none") === true
      || (id === "kizuki.beeper" && modes?.includes("secret_ref") === true)
      || (SIGN_IN_CONNECTOR_IDS.includes(id) && modes?.includes("sign_in") === true);
  });
}

function resolveRegisteredId(input: string): string | null {
  if (input === "x-api") return "kizuki.x";
  if (input === "beacon") return "kizuki.import-beacon";
  if (input in REGISTRY) return input;
  return `kizuki.${input}` in REGISTRY ? `kizuki.${input}` : null;
}

export function resolveConnectorId(input: string): string {
  const registered = resolveRegisteredId(input);
  const enrollable = listEnrollableConnectorIds();
  if (registered !== null && enrollable.includes(registered)) return registered;
  if (registered !== null) throw new ConnectionError(`sign-in for ${registered} is not enrollable through this CLI`);
  throw new ConnectionError(`unknown connector: ${input}; known: ${enrollable.join(", ")}`);
}

export async function enrollHostConnection(db: Database, store: ConnectionStateStore, connectorId: string, state: HostConnectionState): Promise<Connection> {
  if (state.connector_id !== connectorId) throw new ConnectionError("connection state connector_id does not match");
  const encoded = encodeHostState(state);
  decodeHostState(encoded, connectorId);
  const enrollment = store.beginWithRecovery(db);
  try {
    await enrollment.writer.write(encoded);
    return store.save(db, connectorId, enrollment.pending);
  } catch (error) {
    store.discard(enrollment.pending);
    throw error;
  }
}

export class DuplicateSourceError extends ConnectionError {
  constructor() { super("source_already_enrolled; select its existing --source KEY to reauthorize; source consent is unchanged"); }
}

function isIcsUrlState(bytes: Uint8Array): boolean {
  try { parseIcsState(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); return true; }
  catch { return false; }
}

const ACCOUNT_IDENTITY: Record<string, (bytes: Uint8Array) => string | null> = {
  "kizuki.gmail": (bytes) => JSON.stringify([inspectGmailState(bytes).account_id]),
  "kizuki.google-calendar": (bytes) => { const s = inspectGoogleCalendarState(bytes); return JSON.stringify([s.account_id, s.calendar_id]); },
  "kizuki.x": (bytes) => { const s = inspectXApiState(bytes); return JSON.stringify([s.account_id, s.app_digest, s.selection]); },
  "kizuki.ics": (bytes) => isIcsUrlState(bytes) ? new TextDecoder().decode(bytes) : null,
};

function verifyAccountEnrollment(connectorId: string): Parameters<typeof enrollConnection>[4] {
  const identity = ACCOUNT_IDENTITY[connectorId];
  if (identity === undefined) return undefined;
  return (candidate, existing) => {
    const selected = identity(candidate);
    if (existing.some((item) => identity(item.state) === selected)) throw new DuplicateSourceError();
  };
}

/** Core owns state publication; provider inspectors supply only identity policy. */
export async function enrollSignedInConnection(
  db: Database,
  store: ConnectionStateStore,
  connector: Connector,
  io: SignInIo,
  sourceKey?: string,
  verifyReplacement?: (previous: Uint8Array, candidate: Uint8Array) => void,
  newSource = false,
): Promise<Connection> {
  if (newSource && sourceKey !== undefined) throw new ConnectionError("--new-source and --source are mutually exclusive");
  const manifest = connector.manifest();
  if (!manifest.auth_modes.includes("sign_in") || connector.signIn === undefined) {
    throw new ConnectionError(`${manifest.connector_id} does not support interactive sign-in`);
  }
  const existing = listConnections(db, { includeDisconnected: true }).filter((c) => c.connector_id === manifest.connector_id);
  const previous = newSource ? undefined : sourceKey === undefined ? (existing.length === 1 ? existing[0] : undefined) : existing.find((c) => c.source_key === sourceKey);
  if (sourceKey !== undefined && previous === undefined) throw new ConnectionError(`no connection for ${manifest.connector_id} source=${sourceKey}`);
  if (!newSource && sourceKey === undefined && existing.length > 1) throw new ConnectionError(`several connections for ${manifest.connector_id}; select a source before re-signing in`);
  return previous !== undefined
    ? store.replace(db, previous, connector, io, verifyReplacement)
    : enrollConnection(db, store, connector, io, verifyAccountEnrollment(manifest.connector_id));
}

export interface HostConnection {
  connection: Connection;
  state: HostConnectionState | null;
  problem: string | null;
}

function inspectConnection(store: ConnectionStateReader, connection: Connection): HostConnection {
  try {
    if (SIGN_IN_CONNECTOR_IDS.includes(connection.connector_id)) {
      const ref = connection.secret_refs[0];
      if (connection.secret_refs.length !== 1 || ref === undefined) throw new ConnectionError(`${connection.connector_id} connection state is missing`);
      if (!OAUTH_CONNECTOR_IDS.includes(connection.connector_id) && store.read(connection) === null) throw new ConnectionError(`${connection.connector_id} connection state is missing`);
      return {
        connection,
        state: { schema: HOST_STATE_SCHEMA, connector_id: connection.connector_id, config: connection.connector_id === "kizuki.telegram" ? { state_ref: ref } : { secret_ref: ref } },
        problem: null,
      };
    }
    const bytes = store.read(connection);
    if (bytes === null) return { connection, state: null, problem: "connection state is missing" };
    const icsRef = connection.secret_refs[0];
    if (connection.connector_id === "kizuki.ics" && icsRef !== undefined && isIcsUrlState(bytes)) {
      return { connection, state: { schema: HOST_STATE_SCHEMA, connector_id: connection.connector_id, config: { secret_ref: icsRef } }, problem: null };
    }
    return { connection, state: decodeHostState(bytes, connection.connector_id), problem: null };
  } catch (error) {
    return { connection, state: null, problem: errorText(error) };
  }
}

export function listHostConnections(
  db: Database,
  store: ConnectionStateReader,
  connectorId?: string,
  opts: { includeDisconnected?: boolean; includePaused?: boolean } = {},
): HostConnection[] {
  const includePaused = opts.includePaused === true || opts.includeDisconnected === true;
  return listConnections(db, opts.includeDisconnected === undefined ? {} : { includeDisconnected: opts.includeDisconnected })
    .filter((c) => (connectorId === undefined || c.connector_id === connectorId) && (includePaused || !sourceConsentPurged(db, c.source_key)))
    .map((c) => inspectConnection(store, c));
}

export function selectConnection(db: Database, store: ConnectionStateReader, connectorId: string, selector: string | undefined): HostConnection {
  const matches = listHostConnections(db, store, connectorId, { includePaused: true });
  let selected: HostConnection | undefined;
  if (selector === undefined) {
    if (matches.length === 0) throw new ConnectionError(`no connection for ${connectorId}; run: kizuki connect ${connectorId} --source PATH`);
    if (matches.length > 1) throw new ConnectionError(`several connections for ${connectorId}; pass --source <PATH|KEY>`);
    selected = matches[0];
  } else if (SOURCE_KEY.test(selector)) {
    selected = matches.find((item) => item.connection.source_key === selector);
    if (selected === undefined) throw new ConnectionError(`no connection for ${connectorId} source=${selector}; run: kizuki connect ${connectorId} --source PATH`);
  } else {
    const absolute = resolve(selector);
    selected = matches.find((item) => item.state?.config.path === absolute || item.state?.config.base_url === selector.replace(/\/$/, ""));
  }
  if (selected === undefined) throw new ConnectionError(`no connection for ${connectorId}; run: kizuki connect ${connectorId} --source PATH`);
  if (selected.state === null) throw new ConnectionError(`${connectorId} source=${selected.connection.source_key}: ${selected.problem ?? "state missing"}; reconnect it`);
  return selected;
}

export const refuseSecrets: SecretResolver = async () => {
  throw new ConnectionError("no secret configured for this connection");
};

export function blocksEnrollment(state: HealthState): boolean {
  return state !== "ok" && state !== "degraded";
}

function inspectionSafePersister(db: Database, store: ConnectionStateReader, connection: Connection): ReturnType<typeof createStatePersister>["persist"] {
  if (store instanceof ConnectionStateStore) return createStatePersister(db, store, connection).persist;
  return async () => { throw new ConnectionError("connector state mutation requires an explicit write context"); };
}

function withVaultExclusion(id: string, config: HostConnectionState["config"], db: Database): unknown {
  if (!SESSION_CONNECTOR_IDS.includes(id)) return config;
  const file = db.filename;
  if (typeof file !== "string" || basename(file) !== "kizuki.db" || basename(dirname(file)) !== ".kizuki") return config;
  return { ...config, exclude_cwd: [...(config.path === undefined ? [] : config.exclude_cwd ?? []), dirname(dirname(resolve(file)))] };
}

interface OAuthLoaderSpec {
  label: string;
  inspect: (bytes: Uint8Array) => { requiredFields: readonly string[]; recoveryRequired?: boolean; raw: unknown };
  client: (env: Record<string, string | undefined>, raw: unknown) => unknown | Promise<unknown>;
  stateConfig: (bytes: Uint8Array, ref: string, client: unknown) => unknown;
}

const OAUTH_LOADERS: Record<string, OAuthLoaderSpec> = {
  "kizuki.x": {
    label: "X",
    inspect: (bytes) => { const raw = inspectXApiState(bytes); return { requiredFields: xApiRequiredFields(raw.selection), recoveryRequired: raw.recovery_required, raw }; },
    client: (env, raw) => xApiClient(env, raw as ReturnType<typeof inspectXApiState>),
    stateConfig: (bytes, ref, client) => xApiStateConfig(bytes, ref, client as Awaited<ReturnType<typeof xApiClient>>),
  },
  "kizuki.gmail": {
    label: "Gmail",
    inspect: (bytes) => { const raw = inspectGmailState(bytes); return { requiredFields: gmailRequiredFields(raw.fields), raw }; },
    client: (env) => gmailClient(env),
    stateConfig: (bytes, ref, client) => gmailStateConfig(bytes, ref, client as Awaited<ReturnType<typeof gmailClient>>),
  },
  "kizuki.google-calendar": {
    label: "Google Calendar",
    inspect: (bytes) => { const raw = inspectGoogleCalendarState(bytes); return { requiredFields: googleCalendarRequiredFields(raw.fields), raw }; },
    client: (env) => googleCalendarClient(env),
    stateConfig: (bytes, ref, client) => googleCalendarStateConfig(bytes, ref, client as Awaited<ReturnType<typeof googleCalendarClient>>),
  },
};

function defaultConnectorFactory(id: string, config?: unknown, deps?: HostConnectorFactoryDeps): Connector {
  if (id === "kizuki.telegram") return new TelegramConnector(config as TelegramConnectorConfig, deps);
  if (id === "kizuki.gmail") return createGmailConnector(config as GmailConnectorConfig, deps?.persist ? { persist: deps.persist } : {});
  if (id === "kizuki.google-calendar") return createGoogleCalendarConnector(config as GoogleCalendarConnectorConfig, deps?.persist ? { persist: deps.persist } : {});
  if (id === "kizuki.x") return createXApiConnector(config as XApiConfig, deps?.persist ? { persist: deps.persist } : {});
  if (id === "kizuki.markdown-folder") {
    return createMarkdownFolderConnector(config as MarkdownFolderConfig, deps?.committedFiles ? { committedFiles: deps.committedFiles, ...(deps.recordHistory ? { recordHistory: deps.recordHistory } : {}), ...(deps.confirmWithdrawals === undefined ? {} : { confirmWithdrawals: deps.confirmWithdrawals }) } : {});
  }
  if (id === LEGACY_WIKI_CONNECTOR_ID) {
    return createLegacyWikiConnector(config as LegacyWikiConfig, deps?.wikiCommittedFiles ? { committedFiles: deps.wikiCommittedFiles, ...(deps.wikiRecordHistory ? { recordHistory: deps.wikiRecordHistory } : {}), ...(deps.confirmWithdrawals === undefined ? {} : { confirmWithdrawals: deps.confirmWithdrawals }) } : {});
  }
  return getConnector(id, config);
}

export async function loadConnector(
  selected: HostConnection,
  store: ConnectionStateReader,
  db: Database,
  env: Record<string, string | undefined> = process.env,
  factory: (id: string, config?: unknown, deps?: HostConnectorFactoryDeps) => Connector = defaultConnectorFactory,
  /** Releases one held mass withdrawal of at most this many records; see `sync --confirm-withdrawals`. */
  confirmWithdrawals?: number,
): Promise<Connector> {
  const { connector_id: connectorId, source_key: sourceKey } = selected.connection;
  try { sourceCaptureAdmission(db, connectorId, sourceKey); }
  catch (error) {
    if (error instanceof Error && error.message === "source_capture_denied") throw new ConnectionError(`source_capture_denied; ${consentHint(db, sourceKey)}`);
    throw error;
  }
  if (selected.state === null) throw new ConnectionError(`${connectorId} source=${sourceKey}: ${selected.problem ?? "state missing"}; reconnect it`);

  const oauth = OAUTH_LOADERS[connectorId];
  if (oauth !== undefined) {
    const bytes = store.read(selected.connection);
    if (bytes === null) throw new ConnectionError(`${oauth.label} protected state is unavailable.`);
    const inspected = oauth.inspect(bytes);
    const grant = inspectSourceGrant(db, sourceKey);
    if (!grant || inspected.requiredFields.some((field) => !grant.policy.allowed_fields.includes(field as typeof ALLOWED_FIELD_SET[number]))) {
      throw new ConnectionError(`source_field_denied; ${oauth.label} selected fields are incompatible with this grant. Inspect the source policy and explicitly reconcile consent; projection changes through reauthorization are unsupported.`);
    }
    if (inspected.recoveryRequired) throw new ConnectionError("credential_recovery_required; X refresh outcome is unknown; use connect recover-x-api for an explicit new authorization.");
    const client = await oauth.client(env, inspected.raw);
    if (sourceCaptureAdmission(db, connectorId, sourceKey)?.expected_revision !== grant.revision) {
      throw new ConnectionError("source_capture_denied; source consent changed during host composition; retry with current policy.");
    }
    const ref = selected.connection.secret_refs[0]!;
    const connector = factory(connectorId, oauth.stateConfig(bytes, ref, client), { persist: inspectionSafePersister(db, store, selected.connection) });
    try {
      await connector.connect(async (wanted) => {
        if (wanted !== ref) throw new ConnectionError(`unexpected ${oauth.label} state reference`);
        return new TextDecoder().decode(bytes);
      });
    } catch {
      await closeHostConnector(connector);
      throw new ConnectionError(`${oauth.label} connection unavailable; check operator configuration and reauthorize the existing source.`);
    }
    return connector;
  }

  const telegram = connectorId === "kizuki.telegram";
  const deps: HostConnectorFactoryDeps | undefined = telegram
    ? { persist: inspectionSafePersister(db, store, selected.connection) }
    : connectorId === "kizuki.markdown-folder"
      ? {
          committedFiles: () => markdownCommittedIdentities(db, sourceKey),
          recordHistory: (relpaths) => recordHistory(db, MARKDOWN_FOLDER_CONNECTOR_ID, sourceKey, relpaths),
          ...(confirmWithdrawals === undefined ? {} : { confirmWithdrawals }),
        }
      : connectorId === LEGACY_WIKI_CONNECTOR_ID
        ? {
            wikiCommittedFiles: () => wikiCommittedIdentities(db, sourceKey),
            wikiRecordHistory: (relpaths) => recordHistory(db, LEGACY_WIKI_CONNECTOR_ID, sourceKey, relpaths),
            ...(confirmWithdrawals === undefined ? {} : { confirmWithdrawals }),
          }
        : undefined;
  const connector = factory(connectorId, withVaultExclusion(connectorId, selected.state.config, db), deps);
  const config = selected.state.config;
  const ref = "state_ref" in config ? config.state_ref : "token_secret_ref" in config ? config.token_secret_ref : "secret_ref" in config ? config.secret_ref : undefined;
  if (telegram || connectorId === "kizuki.imap" || (connectorId === "kizuki.ics" && ref !== undefined)) {
    const state = store.read(selected.connection);
    if (state === null) throw new ConnectionError(`${connectorId} connection state is missing`);
    try {
      await connector.connect(async (wanted) => {
        if (wanted !== ref) throw new ConnectionError("unexpected connection state reference");
        return new TextDecoder().decode(state);
      });
    } catch (error) {
      await closeHostConnector(connector).catch(() => {});
      throw error;
    }
  } else {
    await connector.connect(ref === undefined ? refuseSecrets : tokenResolver(ref, env));
  }
  return connector;
}

/** Local transport/custody cleanup never revokes a provider account. */
export async function closeHostConnector(connector: Connector): Promise<void> {
  if (connector instanceof XApiConnector) await connector.closeForHost();
  if (connector instanceof TelegramConnector) await connector.close();
  if (connector instanceof GmailConnector) await connector.close();
  if (connector instanceof GoogleCalendarConnector) await connector.close();
}
