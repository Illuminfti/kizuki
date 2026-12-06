import { runXApiConnect, runXApiRecovery } from "./connect-x-api";
import { runGoogleCalendarConnect } from "./connect-google-calendar";
import { runGmailConnect } from "./connect-gmail";
import { runIcsUrlConnect } from "./connect-ics";
import { runConnectConsent } from "./connect-consent";
import { consentHint } from "../source-consent";
import { runTelegramConnect } from "./connect-telegram";
import { isAbsolute, resolve } from "node:path";
import { applyConnectionSensitivity, inspectSourceGrant, DeadlineError, getConnectorSensitivity, isSensitivity, LedgerError, policyFromManifest, SENSITIVITY_ORDER, stricter } from "@kizuki/core";
import type { Connection, Manifest, Sensitivity } from "@kizuki/core";
import type { Database } from "bun:sqlite";
import { getConnector } from "@kizuki/connectors";
import { assertSameImapIdentity, ImapIdentityMismatchError, ImapSignInInputError } from "@kizuki/connector-imap";
import { UsageError, parseArguments, requirePositional } from "../args";
import { ConnectionError, blocksEnrollment, enrollSignedInConnection, enrollHostConnection, encodeHostState, listHostConnections, refuseSecrets, resolveConnectorId } from "../connections";
import type { HostConnectionState } from "../connections";
import { printConnectionStatus, printConnectorCatalog } from "../connect-catalog";
import { tokenResolver, validTokenRef } from "../secrets";
import { clean, jsonEnvelope } from "../output";
import { INVOCATION } from "../runtime";
import { withVault } from "../context";
import type { CliIo, Command, CommandHelpSchema } from "./index";

const SESSION_ALIASES = ["claude-code-sessions", "codex-sessions", "kizuki.claude-code-sessions", "kizuki.codex-sessions"];
const OAUTH_ALIASES = ["gmail", "kizuki.gmail", "google-calendar", "kizuki.google-calendar", "x-api", "kizuki.x"];

function parseSensitivityFlag(raw: string | undefined): Sensitivity | undefined {
  if (raw === undefined) return undefined;
  if (!isSensitivity(raw)) throw new UsageError("connect <connector> --source PATH [--sensitivity public|personal|private]");
  return raw;
}

function checkRequestedSensitivity(db: Database, manifest: Manifest, requested: Sensitivity | undefined, connection?: Connection): void {
  if (requested === undefined) return;
  const saved = connection === undefined ? null : getConnectorSensitivity(db, connection.connector_id, connection.source_key);
  const floor = stricter(policyFromManifest(manifest).sensitivity_floor, saved?.floor ?? "public");
  if (SENSITIVITY_ORDER[requested] < SENSITIVITY_ORDER[floor]) {
    throw new UsageError(`--sensitivity cannot be below this connection's ${floor} floor`);
  }
}

export function sanitizedSignInIo(io: CliIo) {
  const secrets: string[] = [];
  const redact = (text: string): string => {
    let result = text;
    const spellings = secrets.flatMap((s) => [...new Set([s, s.normalize("NFC"), s.normalize("NFD")])]).sort((a, b) => b.length - a.length);
    for (const secret of spellings) {
      if (secret.length > 0) result = result.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[redacted]");
    }
    return result;
  };
  return {
    async prompt(question: string, opts?: { secret?: boolean }) {
      const answer = await io.prompt(question, opts);
      if (opts?.secret === true) secrets.push(answer);
      return answer;
    },
    notify: (text: string) => { const safe = clean(redact(text)).slice(0, 512); if (safe.length > 0) io.err(safe); },
    openUrl: async () => { throw new ConnectionError("IMAP sign-in does not open a browser"); },
  };
}

export function isSafeImapSignInError(error: unknown): boolean {
  return error instanceof UsageError || error instanceof ConnectionError || error instanceof DeadlineError || error instanceof LedgerError || error instanceof ImapSignInInputError || error instanceof ImapIdentityMismatchError;
}

export function safeImapSignInFailure(error: unknown): Error {
  return isSafeImapSignInError(error) ? error as Error : new ConnectionError("IMAP sign-in failed. Check the server, username, app password, and selected folders.");
}

export function imapSignInNotice(vaultPath: string): string {
  return `IMAP will receive read-only access to the mailbox you enter. Protected local connection state is stored under ${clean(vaultPath)}. Press Ctrl-C to cancel before any connection is changed.`;
}

function emitConsentNotice(io: CliIo, db: Database, sourceKey: string): void {
  if (inspectSourceGrant(db, sourceKey)?.status !== "active") io.out(consentHint(db, sourceKey));
}

function emitEnrolledJson(io: CliIo, db: Database, connectorId: string, sourceKey: string): void {
  io.out(jsonEnvelope("connect", "ok", {
    connector_id: connectorId, source_key: sourceKey, state: "enrolled",
    consent: inspectSourceGrant(db, sourceKey)?.status ?? "required", next: consentHint(db, sourceKey),
  }));
}

export const CONNECT_SCHEMA = {
  options: ["--source", "--sensitivity", "--endpoint", "--token-ref", "--fields", "--calendar", "--history-start", "--url", "--exclude-cwd", "--include-headless"],
  flags: ["--list", "--json", "--new-source", "--no-browser"],
} as const satisfies CommandHelpSchema;

export const connectCommand: Command = {
  name: "connect",
  usage: "connect [--list|status] [--json]\n       kizuki connect status --source KEY [--json]\n       kizuki connect grant --source KEY --policy FILE --expected-revision N --operation-id ID [--json]\n       kizuki connect revoke --source KEY --expected-revision N --operation-id ID [--json]\n       kizuki connect resume-revocation --source KEY --operation-id ID [--json]\n       kizuki connect <connector> --source PATH [--sensitivity public|personal|private]\n       kizuki connect claude-code-sessions|codex-sessions --source PATH [--exclude-cwd DIR ...] [--include-headless true|false]\n       kizuki connect ics --url https://HOST/PATH.ics [--sensitivity public|personal|private] [--json]\n       kizuki connect beeper --token-ref env:VAR|file:/absolute/path [--endpoint http://127.0.0.1:23373] [--sensitivity public|personal|private] [--json]\n       kizuki connect imap [--source KEY] [--sensitivity public|personal|private]\n       kizuki connect google-calendar --calendar CANONICAL_ID --fields summary,description,location,attendees,attachments|none [--source KEY | --new-source] [--no-browser] [--json]\n       kizuki connect recover-x-api --source KEY --fields relationships,links,media|none --history-start RFC3339 [--no-browser] [--json]\n       kizuki connect x-api --fields relationships,links,media|none --history-start RFC3339 [--source KEY | --new-source] [--no-browser] [--json]\n       kizuki connect gmail --fields text,subjects,headers,labels,attachments [--source KEY | --new-source] [--no-browser] [--json]\n       kizuki connect telegram [--source KEY] [--sensitivity public|personal|private] [--json]",
  summary: "enroll a supported source and check consent or sync status",
  schema: CONNECT_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    if (["grant", "revoke", "resume-revocation"].includes(args[0] ?? "") || (args[0] === "status" && args.includes("--source"))) return runConnectConsent(io, args);
    const parsed = parseArguments(args, { options: [...CONNECT_SCHEMA.options], repeatableOptions: ["--exclude-cwd"], flags: [...CONNECT_SCHEMA.flags] });
    const first = parsed.positionals[0] ?? "";
    const excludes = parsed.repeated.get("--exclude-cwd"), headless = parsed.options.get("--include-headless");
    if ((excludes !== undefined || headless !== undefined) && !SESSION_ALIASES.includes(first)) throw new UsageError("--exclude-cwd and --include-headless are only supported for coding session sources");
    if (excludes !== undefined && (excludes.length > 63 || excludes.some((dir) => !isAbsolute(dir)))) throw new UsageError("--exclude-cwd requires at most 63 absolute directories (one slot is reserved for the vault)");
    if (headless !== undefined && headless !== "true" && headless !== "false") throw new UsageError("--include-headless requires true or false");
    const sessionFilters = { ...(excludes === undefined ? {} : { exclude_cwd: [...new Set(excludes.map((dir) => resolve(dir)))] }), ...(headless === undefined ? {} : { include_headless: headless === "true" }) };
    const json = parsed.flags.has("--json"), newSource = parsed.flags.has("--new-source"), noBrowser = parsed.flags.has("--no-browser");
    if (noBrowser && ![...OAUTH_ALIASES, "recover-x-api"].includes(first)) throw new UsageError("--no-browser is only supported for Gmail, Google Calendar or X sign-in");
    if (newSource && parsed.options.has("--source")) throw new UsageError("--new-source and --source are mutually exclusive");
    if (newSource && !OAUTH_ALIASES.includes(first)) throw new UsageError("--new-source is only supported for Gmail, Google Calendar or X enrollment");
    if (parsed.positionals.length === 0 && parsed.options.size === 0) return printConnectorCatalog(io, json);
    if (first === "status" && parsed.positionals.length === 1 && parsed.options.size === 0 && !parsed.flags.has("--list")) return printConnectionStatus(io, json);
    if (parsed.flags.has("--list")) throw new UsageError("connect --list [--json]");

    const [rawId] = requirePositional(parsed.positionals, 1);
    const hasEndpointOrToken = parsed.options.has("--endpoint") || parsed.options.has("--token-ref");
    const sensitivity = parseSensitivityFlag(parsed.options.get("--sensitivity"));
    const source = parsed.options.get("--source");

    if (rawId === "x-api" || rawId === "kizuki.x" || rawId === "recover-x-api") {
      if (hasEndpointOrToken || parsed.options.has("--calendar")) throw new UsageError("connect x-api --fields FIELDS --history-start RFC3339 [--source KEY | --new-source] [--json]");
      return (rawId === "recover-x-api" ? runXApiRecovery : runXApiConnect)(io, { newSource, source, fields: parsed.options.get("--fields"), historyStart: parsed.options.get("--history-start"), noBrowser, sensitivity, json }, checkRequestedSensitivity);
    }
    if (parsed.options.has("--history-start")) throw new UsageError("--history-start is only supported for connect x-api");
    if (rawId === "google-calendar" || rawId === "kizuki.google-calendar") {
      if (hasEndpointOrToken) throw new UsageError("connect google-calendar --calendar CANONICAL_ID --fields FIELDS [--source KEY] [--json]");
      return runGoogleCalendarConnect(io, { newSource, source, calendar: parsed.options.get("--calendar"), fields: parsed.options.get("--fields"), noBrowser, sensitivity, json }, checkRequestedSensitivity);
    }
    if (parsed.options.has("--calendar")) throw new UsageError("--calendar is only supported for connect google-calendar");
    if (rawId === "gmail" || rawId === "kizuki.gmail") {
      if (hasEndpointOrToken) throw new UsageError("connect gmail --fields FIELDS [--source KEY] [--json]");
      return runGmailConnect(io, { newSource, source, fields: parsed.options.get("--fields"), noBrowser, sensitivity, json }, checkRequestedSensitivity);
    }
    if (parsed.options.has("--url") && rawId !== "ics" && rawId !== "kizuki.ics") throw new UsageError("--url is only supported for connect ics");
    if ((rawId === "ics" || rawId === "kizuki.ics") && parsed.options.has("--url")) {
      if (source !== undefined || hasEndpointOrToken) throw new UsageError("connect ics --url https://HOST/PATH.ics [--sensitivity public|personal|private] [--json]; --url and --source are mutually exclusive");
      return runIcsUrlConnect(io, { url: parsed.options.get("--url")!, sensitivity, json }, checkRequestedSensitivity);
    }
    if (parsed.options.has("--fields")) throw new UsageError("--fields is only supported for connect gmail, google-calendar or x-api");
    if (rawId === "telegram" || rawId === "kizuki.telegram") {
      if (hasEndpointOrToken) throw new UsageError("connect telegram [--source KEY] [--json]");
      return runTelegramConnect(io, { source, sensitivity, json }, checkRequestedSensitivity);
    }
    if (rawId === "imap" || rawId === "kizuki.imap") {
      if (hasEndpointOrToken || !io.stdinIsTTY || !io.stderrIsTTY) throw new UsageError("connect imap [--source KEY] [--sensitivity public|personal|private] (interactive terminal required)");
      const connectorId = "kizuki.imap";
      const connector = getConnector(connectorId, {});
      return withVault(io, async (ctx) => {
        const existing = listHostConnections(ctx.db, ctx.store, connectorId, { includeDisconnected: true });
        if (existing.some((item) => item.state === null)) throw new ConnectionError("An existing IMAP connection has missing or unreadable state. Run kizuki doctor and restore its connection state before re-signing in.");
        const selected = source === undefined ? (existing.length === 1 ? existing[0] : undefined) : existing.find((item) => item.connection.source_key === source);
        if (source !== undefined && selected === undefined) throw new ConnectionError(`no connection for ${connectorId} source=${source}`);
        if (source === undefined && existing.length > 1) throw new ConnectionError("Several IMAP connections exist. Re-sign in with: kizuki connect imap --source KEY");
        checkRequestedSensitivity(ctx.db, connector.manifest(), sensitivity, selected?.connection);
        io.err(imapSignInNotice(ctx.vaultPath));
        let connection: Connection;
        try { connection = await enrollSignedInConnection(ctx.db, ctx.store, connector, sanitizedSignInIo(io), source, assertSameImapIdentity); }
        catch (error) { throw safeImapSignInFailure(error); }
        applyConnectionSensitivity(ctx.db, connection, connector.manifest(), sensitivity);
        if (json) emitEnrolledJson(io, ctx.db, connectorId, connection.source_key);
        else {
          io.out(`connected ${connectorId} source=${connection.source_key}`);
          io.out("Email stays local. Kizuki reads mail; it never sends, deletes, or marks it read.");
          emitConsentNotice(io, ctx.db, connection.source_key);
          io.out(`next: ${INVOCATION} backfill imap`);
        }
        return 0;
      }, { retrieval: "none" });
    }
    if (rawId === "beeper" || rawId === "kizuki.beeper") {
      const ref = parsed.options.get("--token-ref");
      if (ref === undefined || !validTokenRef(ref) || source !== undefined) throw new UsageError("connect beeper --token-ref env:VAR|file:/absolute/path [--endpoint http://127.0.0.1:23373]");
      const rawEndpoint = parsed.options.get("--endpoint") ?? "http://127.0.0.1:23373";
      const connectorId = "kizuki.beeper";
      const connector = getConnector(connectorId, { base_url: rawEndpoint, token_secret_ref: ref });
      const endpoint = new URL(rawEndpoint).origin;
      const state: HostConnectionState = { schema: "kizuki.cli.connection-state/v1", connector_id: connectorId, config: { base_url: endpoint, token_secret_ref: ref } };
      return withVault(io, async (ctx) => {
        const hosts = listHostConnections(ctx.db, ctx.store, connectorId, { includePaused: true });
        if (hosts.some((item) => item.state === null)) throw new ConnectionError("An existing Beeper connection has missing or unreadable state. Run kizuki doctor and restore its connection state before enrolling another source.");
        const existing = hosts.find((item) => item.state?.config.base_url === endpoint);
        checkRequestedSensitivity(ctx.db, connector.manifest(), sensitivity, existing?.connection);
        await connector.connect(tokenResolver(ref, io.env));
        const health = await connector.health();
        if (blocksEnrollment(health.state)) {
          io.err(`Beeper is ${health.state}. Open Beeper Desktop, enable its Desktop API, and check your approved connection token.`);
          return 1;
        }
        const connection = existing === undefined
          ? await enrollHostConnection(ctx.db, ctx.store, connectorId, state)
          : existing.state?.config.token_secret_ref !== ref
            ? await ctx.store.rewrite(ctx.db, existing.connection, (writer) => writer.write(encodeHostState(state)))
            : existing.connection;
        applyConnectionSensitivity(ctx.db, connection, connector.manifest(), sensitivity);
        if (json) emitEnrolledJson(io, ctx.db, connectorId, connection.source_key);
        else {
          io.out(`connected ${connectorId} source=${connection.source_key} health=${health.state}`);
          io.out("Messages stay local. Kizuki reads messages; it never sends or marks them read.");
          emitConsentNotice(io, ctx.db, connection.source_key);
          io.out(`next: ${INVOCATION} backfill beeper`);
          io.out(`then: ${INVOCATION} context --purpose session --query "your topic"`);
        }
        return 0;
      }, { retrieval: "none" });
    }
    if (hasEndpointOrToken || json || rawId === undefined || source === undefined) throw new UsageError(this.usage);
    const absolute = resolve(source);
    const connectorId = resolveConnectorId(rawId);
    return withVault(io, async (ctx) => {
      const hosts = listHostConnections(ctx.db, ctx.store, connectorId, { includePaused: true });
      if (hosts.some((item) => item.state === null)) throw new ConnectionError("An existing connection has missing or unreadable state. Run kizuki doctor and restore its connection state before enrolling another source.");
      const existing = hosts.find((item) => item.state?.config.path === absolute);
      const isReconnect = existing !== undefined && existing.state !== null;
      const config = isReconnect ? { ...existing.state!.config, ...sessionFilters } : { path: absolute, ...sessionFilters };
      const connector = getConnector(connectorId, config);
      if (!isReconnect) checkRequestedSensitivity(ctx.db, connector.manifest(), sensitivity);
      if (!connector.manifest().auth_modes.includes("none")) throw new ConnectionError(`sign-in for ${connectorId} is not wired yet`);
      await connector.connect(refuseSecrets);
      if (isReconnect) checkRequestedSensitivity(ctx.db, connector.manifest(), sensitivity, existing.connection);
      const health = await connector.health();
      if (blocksEnrollment(health.state)) {
        io.err(`error: ${connectorId} health=${health.state}: ${health.detail ?? ""}`);
        return 1;
      }
      let connection: Connection;
      if (isReconnect) {
        const next = encodeHostState({ ...existing.state!, config });
        connection = Buffer.from(next).equals(Buffer.from(encodeHostState(existing.state!)))
          ? existing.connection
          : await ctx.store.rewrite(ctx.db, existing.connection, (writer) => writer.write(next));
      } else {
        connection = await enrollHostConnection(ctx.db, ctx.store, connectorId, { schema: "kizuki.cli.connection-state/v1", connector_id: connectorId, config });
      }
      applyConnectionSensitivity(ctx.db, connection, connector.manifest(), sensitivity);
      io.out(`connected ${connectorId} source=${connection.source_key} path=${absolute} health=${health.state}`);
      emitConsentNotice(io, ctx.db, connection.source_key);
      return 0;
    }, { retrieval: "none" });
  },
};
