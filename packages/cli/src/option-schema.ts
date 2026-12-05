import type { CommandHelpSchema } from "./commands/index";
import type { HelpTopic } from "./help";

export const CONNECT_GRANT_SCHEMA = {
  options: ["--source", "--policy", "--expected-revision", "--operation-id"],
  flags: ["--json"],
  bounds: {
    "--source": "KEY",
    "--policy": "FILE",
    "--expected-revision": "N",
    "--operation-id": "ID",
  },
} as const satisfies CommandHelpSchema;

export const CONNECT_REVOKE_SCHEMA = {
  options: ["--source", "--expected-revision", "--operation-id"],
  flags: ["--json"],
  bounds: {
    "--source": "KEY",
    "--expected-revision": "N",
    "--operation-id": "ID",
  },
} as const satisfies CommandHelpSchema;

export const CONNECT_RESUME_SCHEMA = {
  options: ["--source", "--operation-id"],
  flags: ["--json"],
  bounds: {
    "--source": "KEY",
    "--operation-id": "ID",
  },
  irreversible: true,
} as const satisfies CommandHelpSchema;

const CONNECT_CONSENT_STATUS_SCHEMA = {
  options: ["--source"],
  flags: ["--json"],
} as const satisfies CommandHelpSchema;

type ConnectConsentAction = "grant" | "revoke" | "resume-revocation";

export function connectConsentSchema(action: string | undefined): CommandHelpSchema | undefined {
  if (action === "grant") return CONNECT_GRANT_SCHEMA;
  if (action === "revoke") return CONNECT_REVOKE_SCHEMA;
  if (action === "resume-revocation") return CONNECT_RESUME_SCHEMA;
  if (action === "status") return CONNECT_CONSENT_STATUS_SCHEMA;
  return undefined;
}

function consentHelpCommand(
  action: ConnectConsentAction,
  usage: string,
  summary: string,
  schema: CommandHelpSchema,
): HelpTopic {
  return {
    name: `connect ${action}`,
    usage,
    summary,
    schema,
  };
}

const CONNECT_CONSENT_HELP: Readonly<Record<ConnectConsentAction, HelpTopic>> = {
  grant: consentHelpCommand(
    "grant",
    "connect grant --source KEY --policy FILE --expected-revision N --operation-id ID [--json]",
    "authorize one enrolled source with an explicit owner policy",
    CONNECT_GRANT_SCHEMA,
  ),
  revoke: consentHelpCommand(
    "revoke",
    "connect revoke --source KEY --expected-revision N --operation-id ID [--json]",
    "deny one source grant; physical purge stays a separate resume",
    CONNECT_REVOKE_SCHEMA,
  ),
  "resume-revocation": consentHelpCommand(
    "resume-revocation",
    "connect resume-revocation --source KEY --operation-id ID [--json]",
    "resume physical purge for a denied source and its revoke operation",
    CONNECT_RESUME_SCHEMA,
  ),
};

export const MEMT_SCHEMA = {
  options: [
    "--domain",
    "--scope-key",
    "--partition",
    "--ceiling",
    "--sensitivity",
    "--limit",
    "--condition",
    "--recommendation",
    "--verification",
    "--outcome",
    "--confidence",
    "--min-confidence",
    "--citation",
    "--taint",
    "--out",
    "--name",
    "--url",
    "--model",
    "--ids",
    "--session",
    "--id",
    "--from",
    "--to",
    "--relation",
    "--question",
    "--text",
    "--verdict",
    "--replacement-recommendation",
    "--max-chars",
  ],
  flags: [
    "--json",
    "--dry-run",
    "--uninternalized",
    "--no-synthesis",
    "--include-canon-summaries",
    "--require-online",
    "--on",
    "--off",
  ],
  defaults: {
    "--ceiling": "private",
    "--sensitivity": "work",
    "--limit": "10",
    "--outcome": "observed",
    "--max-chars": "2000",
  },
  bounds: {
    "--ceiling": "public|work|personal|private",
    "--sensitivity": "public|work|personal|private",
    "--limit": "1..100",
    "--outcome": "verified|observed|failed|superseded",
    "--confidence": "0..1",
    "--min-confidence": "0..1",
    "--taint": "clean|stale|purged_invalidated",
    "--model": "memt-nano|memt-flash|memt-pro",
    "--ids": "1..100 comma-separated engram ids",
    "--relation": "supports|contradicts",
    "--verdict": "still_true|changed|no_longer_true|unsure|skip",
    "--max-chars": "200..20000",
  },
} as const satisfies CommandHelpSchema;

/** One usage line and summary per `memt` subcommand; `experience` is an alias of `engram`. */
export const MEMT_SUBCOMMANDS = {
  status: {
    usage: "memt status [--json]",
    summary: "read-only MemT mode, engram counts by state, links, open questions and snapshot custody; never creates the registry",
  },
  recall: {
    usage: "memt recall <query> [--domain D] [--scope-key S] [--partition P] [--ceiling L] [--limit N] [--no-synthesis] [--json]",
    summary: "hybrid recall over canon, capture and engrams, with each engram's trace and the link that lit it",
  },
  engram: {
    usage: "memt engram <add|list|search|verify|used|standing|trace|link> [options] [--json]",
    summary: "record, list, search and verify engrams, report their use in a session, mark them standing, read their trace and link them; `experience` is an alias",
  },
  questions: {
    usage: "memt questions [--scope-key S] [--domain D] [--ceiling L] [--limit N] [--json]",
    summary: "list open questions about fading engrams and show the oldest one in full; showing it counts as one surfacing, and a question shown 3 times unanswered retires",
  },
  answer: {
    usage: "memt answer --question ID (--text T | --verdict still_true|changed|no_longer_true|unsure|skip) [--replacement-recommendation R] --session KEY [--ceiling L] [--json]",
    summary: "answer an open question: a lesson text records a lesson engram; a fact verdict reinforces, replaces or supersedes the engram",
  },
  dream: {
    usage: "memt dream [--ceiling L] [--json]",
    summary: "one bounded consolidation pass: purge catch-up, link discovery and question queueing; prints counts only and never marks lived time",
  },
  brief: {
    usage: "memt brief [--scope-key S] [--domain D] [--ceiling L] [--max-chars N] [--json]",
    summary: "print the read-only start-of-session engram briefing; never creates the registry",
  },
  sync: {
    usage: "memt sync [--dry-run] [--domain D] [--partition P] [--ceiling L] [--min-confidence N] [--include-canon-summaries] [--json]",
    summary: "purge catch-up, then internalize pending engrams into GPU snapshots when the MemT server is online",
  },
  snapshot: {
    usage: "memt snapshot <list|verify|export> [options] [--json]",
    summary: "list, verify or export MemT snapshot custody",
  },
  "deploy-check": {
    usage: "memt deploy-check [--url URL] [--model memt-nano|memt-flash|memt-pro] [--require-online] [--json]",
    summary: "probe a MemT server and print the deploy steps",
  },
} as const;

export type MemtSubcommand = keyof typeof MEMT_SUBCOMMANDS;

export function memtSubcommand(name: string): MemtSubcommand | undefined {
  if (name === "experience") return "engram";
  return Object.hasOwn(MEMT_SUBCOMMANDS, name) ? (name as MemtSubcommand) : undefined;
}

export const AGENT_REVOKE_SCHEMA = {
  options: [],
  flags: ["--json"],
} as const satisfies CommandHelpSchema;

const AGENT_REVOKE_HELP: HelpTopic = {
  name: "agent revoke",
  usage: "agent revoke NAME [--json]",
  summary: "revoke an enrolled agent's access, or cancel pending setup",
  schema: AGENT_REVOKE_SCHEMA,
};

export const AGENT_GRANT_SCHEMA = {
  options: ["--grant", "--operation-id"],
  flags: ["--json"],
} as const satisfies CommandHelpSchema;

const AGENT_GRANT_HELP: HelpTopic = {
  name: "agent grant",
  usage: "agent grant NAME --grant FILE --operation-id ID [--json]",
  summary: "replace an enrolled agent's grant in place; its credential keeps working",
  schema: AGENT_GRANT_SCHEMA,
};

export const AGENT_LIST_SCHEMA = {
  options: [],
  flags: ["--json"],
} as const satisfies CommandHelpSchema;

const AGENT_LIST_HELP: HelpTopic = {
  name: "agent list",
  usage: "agent list [--json]",
  summary: "list enrolled agents with their grant summary; never a credential",
  schema: AGENT_LIST_SCHEMA,
};

export const HISTORY_SCHEMA = {
  options: ["--limit", "--branch", "--since", "--until", "--name", "--message"],
  flags: ["--json", "--dry-run", "--apply"],
  defaults: { "--limit": "50", "--branch": "main" },
  bounds: {
    "--limit": "1..1000",
    "--branch": "branch name",
    "--since": "RFC3339",
    "--until": "RFC3339",
    "--name": "snapshot name",
    "--message": "snapshot description",
  },
} as const satisfies CommandHelpSchema;

export const HISTORY_SUBCOMMANDS = {
  log: {
    usage: "history [log] [--limit N] [--branch NAME] [--since TIME] [--until TIME] [--json]",
    summary: "list versioned memory snapshots and canon receipts in reverse chronological order",
  },
  snapshot: {
    usage: "history snapshot [--name NAME] [--message TEXT] [--branch NAME] [--json]",
    summary: "record an immutable point-in-time memory snapshot over SQLite watermarks",
  },
  diff: {
    usage: "history diff <from> <to> [--json]",
    summary: "show added, modified, or reverted canon pages and claims between two refs",
  },
  revert: {
    usage: "history revert <ref-or-receipt-ids...> [--dry-run] [--apply] [--json]",
    summary: "preview (default dry-run) or atomically revert a batch of canon receipts",
  },
} as const;

export type HistorySubcommand = keyof typeof HISTORY_SUBCOMMANDS;

export function historySubcommand(name: string): HistorySubcommand | undefined {
  return Object.hasOwn(HISTORY_SUBCOMMANDS, name) ? (name as HistorySubcommand) : undefined;
}

export function lookupCommandHelp(
  verb: string,
  rest: readonly string[],
): HelpTopic | undefined {
  if (rest.length !== 1) return undefined;
  if (verb === "memt") {
    const name = memtSubcommand(rest[0]!);
    return name === undefined ? undefined : { name: `memt ${name}`, ...MEMT_SUBCOMMANDS[name], schema: MEMT_SCHEMA };
  }
  if (verb === "history") {
    const name = historySubcommand(rest[0]!);
    return name === undefined ? undefined : { name: `history ${name}`, ...HISTORY_SUBCOMMANDS[name], schema: HISTORY_SCHEMA };
  }
  if (verb === "agent") {
    if (rest[0] === "revoke") return AGENT_REVOKE_HELP;
    if (rest[0] === "grant") return AGENT_GRANT_HELP;
    if (rest[0] === "list") return AGENT_LIST_HELP;
    return undefined;
  }
  if (verb !== "connect") return undefined;
  const action = rest[0];
  if (action !== "grant" && action !== "revoke" && action !== "resume-revocation") {
    return undefined;
  }
  return CONNECT_CONSENT_HELP[action];
}
