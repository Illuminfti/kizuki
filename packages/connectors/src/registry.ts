import {
  AGENT_SESSIONS_CURSOR_SCHEMA,
  CLAUDE_CODE_SESSIONS_CONNECTOR_ID,
  CODEX_SESSIONS_CONNECTOR_ID,
  createClaudeCodeSessionsConnector,
  createCodexSessionsConnector,
  type AgentSessionsConfig,
} from "@kizuki/connector-agent-sessions";
import {
  BEEPER_CONNECTOR_ID,
  BEEPER_CURSOR_SCHEMA,
  createBeeperConnector,
  type BeeperConnectorConfig,
} from "@kizuki/connector-beeper";
import {
  GMAIL_CONNECTOR_ID,
  GMAIL_CURSOR_SCHEMA,
  createGmailConnector,
  type GmailConnectorConfig,
} from "@kizuki/connector-gmail";
import {
  GOOGLE_CALENDAR_CONNECTOR_ID,
  GOOGLE_CALENDAR_CURSOR_SCHEMA,
  createGoogleCalendarConnector,
  type GoogleCalendarConnectorConfig,
} from "@kizuki/connector-google-calendar";
import {
  ICS_CONNECTOR_ID,
  ICS_CURSOR_SCHEMA,
  createIcsConnector,
  type IcsConnectorConfig,
} from "@kizuki/connector-ics";
import {
  IMAP_CONNECTOR_ID,
  IMAP_CURSOR_SCHEMA,
  createImapConnector,
  type ImapConnectorConfig,
} from "@kizuki/connector-imap";
import {
  SCREENPIPE_CONNECTOR_ID,
  SCREENPIPE_CURSOR_SCHEMA,
  createScreenpipeConnector,
  type ScreenpipeConfig,
} from "@kizuki/connector-screenpipe";
import {
  TELEGRAM_CONNECTOR_ID,
  TELEGRAM_CURSOR_SCHEMA,
  createTelegramConnector,
  type TelegramConnectorConfig,
} from "@kizuki/connector-telegram";
import {
  X_ARCHIVE_CONNECTOR_ID,
  X_ARCHIVE_CURSOR_SCHEMA,
  createXArchiveConnector,
  type XArchiveConnectorConfig,
} from "@kizuki/connector-x";
import {
  X_API_CONNECTOR_ID,
  X_API_CURSOR_SCHEMA,
  createXApiConnector,
  type XApiConfig,
} from "@kizuki/connector-x/api";
import {
  PORT_CONTRACTS,
  PortError,
  PortRegistry,
  assertPortContract,
  freezeManifest,
  validatePortDescriptor,
} from "@kizuki/core";
import type { Connector, Manifest, PortDescriptor } from "@kizuki/core";
import { KizukiError } from "./errors";
import {
  BEACON_IMPORT_CONNECTOR_ID,
  createBeaconImportConnector,
  type BeaconImportConfig,
} from "./import-beacon";
import {
  CHATGPT_IMPORT_CONNECTOR_ID,
  createChatGptImportConnector,
  type ChatGptImportConfig,
} from "./import-chatgpt";
import {
  CLAUDE_IMPORT_CONNECTOR_ID,
  createClaudeImportConnector,
  type ClaudeImportConfig,
} from "./import-claude";
import {
  LEGACY_EVENTS_CONNECTOR_ID,
  LEGACY_EVENTS_CURSOR_SCHEMA,
  createLegacyEventsConnector,
  type LegacyEventsConfig,
} from "./import-legacy-events";
import {
  LEGACY_WIKI_CONNECTOR_ID,
  LEGACY_WIKI_CURSOR_SCHEMA,
  createLegacyWikiConnector,
  type LegacyWikiConfig,
} from "./import-legacy-wiki";
import {
  OMNIVORE_IMPORT_CONNECTOR_ID,
  createOmnivoreImportConnector,
  type OmnivoreImportConfig,
} from "./import-omnivore";
import {
  POCKET_IMPORT_CONNECTOR_ID,
  createPocketImportConnector,
  type PocketImportConfig,
} from "./import-pocket";
import { IMPORT_SNAPSHOT_CURSOR_SCHEMA } from "./import-snapshot";
import {
  WHATSAPP_IMPORT_CONNECTOR_ID,
  createWhatsAppImportConnector,
  type WhatsAppImportConfig,
} from "./import-whatsapp";
import {
  MARKDOWN_CURSOR_SCHEMA,
  MARKDOWN_FOLDER_CONNECTOR_ID,
  createMarkdownFolderConnector,
  type MarkdownFolderConfig,
} from "./markdown-folder";

export type ConnectorFactory = (config?: unknown) => Connector;

export interface ManifestOverlay {
  contract_minor: number;
  implementation: string;
  allowed_egress: readonly string[];
  cursor_schema: string | null;
  default_sensitivity?: Manifest["default_sensitivity"];
  sensitivity_floor?: Manifest["sensitivity_floor"];
}

const DEFAULT_TIMEOUTS = Object.freeze({
  health: 10_000,
  connect: 30_000,
  backfill: 60_000,
  sync: 60_000,
  revoke: 30_000,
  purgeSource: 30_000,
  signIn: 120_000,
  fixture: 10_000,
});

const IN_TREE = "@kizuki/connectors";
const LOCAL: ManifestOverlay = {
  contract_minor: 1,
  implementation: IN_TREE,
  allowed_egress: [],
  cursor_schema: null,
};
const GOOGLE_AUTH_EGRESS = [
  "accounts.google.com",
  "oauth2.googleapis.com",
  "openidconnect.googleapis.com",
] as const;

export class ConnectorRegistry {
  readonly #ports = new PortRegistry();
  readonly #factories = new Map<string, ConnectorFactory>();
  readonly #overlays = new Map<string, ManifestOverlay>();
  readonly #portIds = new Map<string, string>();

  register(
    connectorId: string,
    descriptor: PortDescriptor,
    factory: ConnectorFactory,
    overlay: ManifestOverlay,
  ): void {
    if (typeof connectorId !== "string" || connectorId.length === 0) {
      throw new PortError("config_invalid", "connector id is invalid", false);
    }
    if (this.#factories.has(connectorId)) {
      throw new PortError(
        "config_invalid",
        `connector ${connectorId} is already registered`,
        false,
      );
    }
    const validated = validatePortDescriptor(descriptor);
    assertPortContract(validated, "connector");
    this.#ports.registerPort(validated, (ctx) => factory(ctx.config));
    this.#factories.set(connectorId, factory);
    this.#overlays.set(connectorId, Object.freeze({ ...overlay }));
    this.#portIds.set(connectorId, validated.id);
  }

  get(id: string, config?: unknown): Connector {
    const factory = this.#factories.get(id);
    const overlay = this.#overlays.get(id);
    if (factory === undefined || overlay === undefined) {
      throw new KizukiError("unknown_connector", `unknown connector: ${id}`);
    }
    return sealConnector(factory(config), overlay);
  }

  seal(connector: Connector): Connector {
    const id = connector.manifest().connector_id;
    const overlay = this.#overlays.get(id);
    if (overlay === undefined) {
      throw new KizukiError("unknown_connector", `unknown connector: ${id}`);
    }
    return sealConnector(connector, overlay);
  }

  list(): readonly PortDescriptor[] {
    return Object.freeze(this.#ports.listPorts("connector"));
  }

  ids(): readonly string[] {
    return Object.freeze([...this.#factories.keys()].sort());
  }

  asFactories(): Readonly<Record<string, ConnectorFactory>> {
    return Object.freeze(Object.fromEntries(this.#factories));
  }
}

export function sealConnector(connector: Connector, overlay: ManifestOverlay): Connector {
  const { default_sensitivity: rawDefault, sensitivity_floor: rawFloor, ...rest } = connector.manifest();
  const default_sensitivity = rawDefault ?? overlay.default_sensitivity;
  const sensitivity_floor = rawFloor ?? overlay.sensitivity_floor;
  const manifest = freezeManifest({
    ...rest,
    contract_minor: rest.contract_minor ?? overlay.contract_minor,
    implementation: rest.implementation ?? overlay.implementation,
    allowed_egress: rest.allowed_egress ?? overlay.allowed_egress,
    cursor_schema: rest.cursor_schema !== undefined ? rest.cursor_schema : overlay.cursor_schema,
    ...(default_sensitivity !== undefined ? { default_sensitivity } : {}),
    ...(sensitivity_floor !== undefined ? { sensitivity_floor } : {}),
  });
  return {
    manifest: () => manifest,
    health: () => connector.health(),
    connect: (resolve) => connector.connect(resolve),
    backfill: (cursor, context) => connector.backfill(cursor, context),
    sync: (cursor, context) => connector.sync(cursor, context),
    revoke: () => connector.revoke(),
    ...(typeof connector.signIn === "function"
      ? { signIn: (io, state, context) => connector.signIn!(io, state, context) }
      : {}),
    purgeSource: (subjectId) => connector.purgeSource(subjectId),
    fixture: () => connector.fixture(),
  };
}

export const defaultConnectorRegistry = new ConnectorRegistry();

function enroll(
  connectorId: string,
  supports: readonly string[],
  optionalPackage: string | null,
  factory: ConnectorFactory,
  overlay: ManifestOverlay,
): void {
  const descriptor = validatePortDescriptor({
    id: connectorId.replace(/^kizuki\./, "kizuki.connector."),
    kind: "connector",
    contract: PORT_CONTRACTS.connector,
    contract_minor: overlay.contract_minor,
    supports,
    requires_lease: false,
    optional_package: optionalPackage,
    method_timeouts_ms: DEFAULT_TIMEOUTS,
  });
  defaultConnectorRegistry.register(connectorId, descriptor, factory, overlay);
}

function pkgOverlay(
  implementation: string,
  cursor_schema: string | null,
  default_sensitivity: Manifest["default_sensitivity"],
  sensitivity_floor: Manifest["sensitivity_floor"],
  allowed_egress: readonly string[] = [],
  contract_minor = 1,
): ManifestOverlay {
  return {
    contract_minor,
    implementation,
    allowed_egress,
    cursor_schema,
    default_sensitivity,
    sensitivity_floor,
  };
}

const BACKFILL_SYNC_FIXTURE = ["backfill", "sync", "fixture"] as const;
const BACKFILL_SYNC_TOMB_FIXTURE = ["backfill", "sync", "tombstones", "fixture"] as const;
const BACKFILL_SYNC_PURGE_FIXTURE = ["backfill", "sync", "purge", "fixture"] as const;

enroll(
  BEEPER_CONNECTOR_ID,
  BACKFILL_SYNC_TOMB_FIXTURE,
  "@kizuki/connector-beeper",
  (c) => createBeeperConnector(c as BeeperConnectorConfig),
  pkgOverlay("@kizuki/connector-beeper", BEEPER_CURSOR_SCHEMA, "private", "personal", ["127.0.0.1"]),
);
enroll(
  SCREENPIPE_CONNECTOR_ID,
  BACKFILL_SYNC_FIXTURE,
  "@kizuki/connector-screenpipe",
  (c) => createScreenpipeConnector(c as ScreenpipeConfig),
  pkgOverlay("@kizuki/connector-screenpipe", SCREENPIPE_CURSOR_SCHEMA, "private", "private"),
);
enroll(
  TELEGRAM_CONNECTOR_ID,
  ["backfill", "sync", "purge", "fixture", "sign_in"],
  "@kizuki/connector-telegram",
  (c) => createTelegramConnector(c as TelegramConnectorConfig),
  pkgOverlay("@kizuki/connector-telegram", TELEGRAM_CURSOR_SCHEMA, "private", "personal", ["telegram.org"]),
);
for (const [id, create] of [
  [CLAUDE_CODE_SESSIONS_CONNECTOR_ID, createClaudeCodeSessionsConnector],
  [CODEX_SESSIONS_CONNECTOR_ID, createCodexSessionsConnector],
] as const) {
  enroll(
    id,
    BACKFILL_SYNC_FIXTURE,
    "@kizuki/connector-agent-sessions",
    (c) => create(c as AgentSessionsConfig),
    pkgOverlay("@kizuki/connector-agent-sessions", AGENT_SESSIONS_CURSOR_SCHEMA, "private", "personal"),
  );
}
enroll(
  MARKDOWN_FOLDER_CONNECTOR_ID,
  BACKFILL_SYNC_TOMB_FIXTURE,
  IN_TREE,
  (c) => createMarkdownFolderConnector(c as MarkdownFolderConfig),
  { ...LOCAL, cursor_schema: MARKDOWN_CURSOR_SCHEMA },
);
enroll(
  CHATGPT_IMPORT_CONNECTOR_ID,
  BACKFILL_SYNC_FIXTURE,
  IN_TREE,
  (c) => createChatGptImportConnector(c as ChatGptImportConfig),
  { ...LOCAL, cursor_schema: IMPORT_SNAPSHOT_CURSOR_SCHEMA },
);
enroll(
  CLAUDE_IMPORT_CONNECTOR_ID,
  BACKFILL_SYNC_FIXTURE,
  IN_TREE,
  (c) => createClaudeImportConnector(c as ClaudeImportConfig),
  { ...LOCAL, cursor_schema: IMPORT_SNAPSHOT_CURSOR_SCHEMA },
);
enroll(
  BEACON_IMPORT_CONNECTOR_ID,
  BACKFILL_SYNC_FIXTURE,
  IN_TREE,
  (c) => createBeaconImportConnector(c as BeaconImportConfig),
  { ...LOCAL, cursor_schema: IMPORT_SNAPSHOT_CURSOR_SCHEMA },
);
// OAuth state refresh and recovery require trusted host composition through
// createGmailConnector(config, deps). An unbound registry instance fails closed.
enroll(
  GMAIL_CONNECTOR_ID,
  ["backfill", "sync", "tombstones", "fixture", "sign_in"],
  "@kizuki/connector-gmail",
  (c) => createGmailConnector(c as GmailConnectorConfig),
  pkgOverlay("@kizuki/connector-gmail", GMAIL_CURSOR_SCHEMA, "private", "private", [
    ...GOOGLE_AUTH_EGRESS,
    "gmail.googleapis.com",
  ]),
);
// OAuth state refresh and recovery require trusted host composition through
// createGoogleCalendarConnector(config, deps). An unbound registry instance fails closed.
enroll(
  GOOGLE_CALENDAR_CONNECTOR_ID,
  ["backfill", "sync", "tombstones", "fixture", "sign_in"],
  "@kizuki/connector-google-calendar",
  (c) => createGoogleCalendarConnector(c as GoogleCalendarConnectorConfig),
  pkgOverlay("@kizuki/connector-google-calendar", GOOGLE_CALENDAR_CURSOR_SCHEMA, "private", "private", [
    ...GOOGLE_AUTH_EGRESS,
    "www.googleapis.com",
  ]),
);
enroll(
  IMAP_CONNECTOR_ID,
  ["backfill", "sync", "tombstones", "purge", "fixture", "sign_in"],
  "@kizuki/connector-imap",
  (c) => createImapConnector(c as ImapConnectorConfig),
  pkgOverlay("@kizuki/connector-imap", IMAP_CURSOR_SCHEMA, "private", "personal"),
);
enroll(
  ICS_CONNECTOR_ID,
  ["backfill", "sync", "tombstones", "fixture", "sign_in"],
  "@kizuki/connector-ics",
  (c) => createIcsConnector(c as IcsConnectorConfig),
  pkgOverlay("@kizuki/connector-ics", ICS_CURSOR_SCHEMA, "private", "personal"),
);
enroll(
  WHATSAPP_IMPORT_CONNECTOR_ID,
  BACKFILL_SYNC_PURGE_FIXTURE,
  IN_TREE,
  (c) => createWhatsAppImportConnector(c as WhatsAppImportConfig),
  LOCAL,
);
enroll(
  POCKET_IMPORT_CONNECTOR_ID,
  BACKFILL_SYNC_PURGE_FIXTURE,
  IN_TREE,
  (c) => createPocketImportConnector(c as PocketImportConfig),
  LOCAL,
);
enroll(
  OMNIVORE_IMPORT_CONNECTOR_ID,
  BACKFILL_SYNC_PURGE_FIXTURE,
  IN_TREE,
  (c) => createOmnivoreImportConnector(c as OmnivoreImportConfig),
  LOCAL,
);
enroll(
  X_ARCHIVE_CONNECTOR_ID,
  BACKFILL_SYNC_FIXTURE,
  "@kizuki/connector-x",
  (c) => createXArchiveConnector(c as XArchiveConnectorConfig),
  pkgOverlay("@kizuki/connector-x", X_ARCHIVE_CURSOR_SCHEMA, "personal", "personal"),
);
// OAuth state, persistence and interactive sign-in require trusted host
// composition through createXApiConnector(config, deps). An unbound registry
// instance fails closed.
enroll(
  X_API_CONNECTOR_ID,
  ["backfill", "sync", "fixture", "sign_in"],
  "@kizuki/connector-x/api",
  (c) => createXApiConnector(c as XApiConfig),
  pkgOverlay("@kizuki/connector-x/api", X_API_CURSOR_SCHEMA, "private", "private", ["api.x.com", "x.com"], 3),
);
enroll(
  LEGACY_WIKI_CONNECTOR_ID,
  BACKFILL_SYNC_TOMB_FIXTURE,
  IN_TREE,
  (c) => createLegacyWikiConnector(c as LegacyWikiConfig),
  { ...LOCAL, cursor_schema: LEGACY_WIKI_CURSOR_SCHEMA },
);
enroll(
  LEGACY_EVENTS_CONNECTOR_ID,
  BACKFILL_SYNC_TOMB_FIXTURE,
  IN_TREE,
  (c) => createLegacyEventsConnector(c as LegacyEventsConfig),
  { ...LOCAL, cursor_schema: LEGACY_EVENTS_CURSOR_SCHEMA },
);

export const REGISTRY = defaultConnectorRegistry.asFactories();
export type ConnectorId = keyof typeof REGISTRY;

export function listConnectorDescriptors(): readonly PortDescriptor[] {
  return defaultConnectorRegistry.list();
}

export function getConnector(id: typeof BEEPER_CONNECTOR_ID, config: BeeperConnectorConfig): Connector;
export function getConnector(id: typeof SCREENPIPE_CONNECTOR_ID, config: ScreenpipeConfig): Connector;
export function getConnector(id: typeof TELEGRAM_CONNECTOR_ID, config: TelegramConnectorConfig): Connector;
export function getConnector(
  id: typeof CLAUDE_CODE_SESSIONS_CONNECTOR_ID | typeof CODEX_SESSIONS_CONNECTOR_ID,
  config: AgentSessionsConfig,
): Connector;
export function getConnector(id: typeof MARKDOWN_FOLDER_CONNECTOR_ID, config: MarkdownFolderConfig): Connector;
export function getConnector(id: typeof CHATGPT_IMPORT_CONNECTOR_ID, config: ChatGptImportConfig): Connector;
export function getConnector(id: typeof CLAUDE_IMPORT_CONNECTOR_ID, config: ClaudeImportConfig): Connector;
export function getConnector(
  id: typeof GOOGLE_CALENDAR_CONNECTOR_ID,
  config: GoogleCalendarConnectorConfig,
): Connector;
export function getConnector(id: typeof GMAIL_CONNECTOR_ID, config: GmailConnectorConfig): Connector;
export function getConnector(id: typeof IMAP_CONNECTOR_ID, config: ImapConnectorConfig): Connector;
export function getConnector(id: typeof ICS_CONNECTOR_ID, config: IcsConnectorConfig): Connector;
export function getConnector(id: typeof WHATSAPP_IMPORT_CONNECTOR_ID, config: WhatsAppImportConfig): Connector;
export function getConnector(id: typeof POCKET_IMPORT_CONNECTOR_ID, config: PocketImportConfig): Connector;
export function getConnector(id: typeof OMNIVORE_IMPORT_CONNECTOR_ID, config: OmnivoreImportConfig): Connector;
export function getConnector(id: typeof X_ARCHIVE_CONNECTOR_ID, config: XArchiveConnectorConfig): Connector;
export function getConnector(id: typeof X_API_CONNECTOR_ID, config: XApiConfig): Connector;
export function getConnector(id: typeof LEGACY_WIKI_CONNECTOR_ID, config: LegacyWikiConfig): Connector;
export function getConnector(id: typeof LEGACY_EVENTS_CONNECTOR_ID, config: LegacyEventsConfig): Connector;
export function getConnector(id: string, config?: unknown): Connector;
export function getConnector(id: string, config?: unknown): Connector {
  return defaultConnectorRegistry.get(id, config);
}
