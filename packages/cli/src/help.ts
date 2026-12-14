import type { Command, CommandHelpSchema } from "./commands/index";
import { UsageError } from "./args";
import { jsonEnvelope } from "./output";
import { RETIRED_OWNER_GATE_VERBS } from "./retired";
import { INVOCATION, IS_COMPILED } from "./runtime";
export { INVOCATION } from "./runtime";

export type HelpTopic = Pick<Command, "name" | "usage" | "summary" | "schema">;

const GROUPS: readonly [string, readonly string[]][] = [
  ["Start", ["app", "init", "import", "doctor"]],
  ["Recall", ["query", "context", "world", "memt", "ontology", "attention", "reflex"]],
  ["Sources", ["connect", "backfill", "sync"]],
  ["Correct", ["tell", "undo", "audit", "history"]],
  ["Run", ["serve", "models", "agent", "hook"]],
  ["Custody", ["purge", "backup", "export", "restore", "rebuild", "recover", "verify"]],
  ["Meta", ["version", "parity"]],
];

const ex = (...lines: string[]): readonly string[] => lines.map((line) => `${INVOCATION} ${line}`);

const EXAMPLES: Readonly<Record<string, readonly string[]>> = {
  app: ex("app"),
  init: ex("init ./vault"),
  import: ex("import markdown-folder --source ./notes --policy POLICY.json --expected-revision 0 --operation-id first-import"),
  query: ex("query acme", "query acme --scope canon", "query acme --degraded", "query acme --scope ledger --full-text --json"),
  context: ex(
    'context --purpose session --query "acme"',
    'context --purpose recall --query "acme" --budget 1200',
    'context --since 2020-01-01T00:00:00.000Z --until 2030-01-01T00:00:00.000Z --query "Atlas"',
    "context --json",
  ),
  world: ex("world --operation situation --ref TOKEN", "world --operation concept --ref TOKEN --json"),
  memt: ex(
    "memt status", 'memt recall "recovery hold" --domain ops',
    'memt engram add --domain ops --condition "when X" --recommendation "do Y"',
    "memt engram used --ids ENGRAM_ID,ENGRAM_ID --session SESSION_KEY", "memt engram trace --id ENGRAM_ID",
    "memt questions", "memt answer --question QUESTION_ID --verdict still_true --session SESSION_KEY",
    "memt dream", "memt brief --max-chars 1200", "memt sync --dry-run", "memt snapshot list", "memt deploy-check",
  ),
  ontology: ex(
    "ontology status", "ontology compile", 'ontology search "project" --purpose all', "ontology term ada",
    "ontology path ada acme", 'ontology check "How does Ada connect to Acme?"',
    'ontology certify term:ada --description "Lead engineer"',
    "ontology export --format ossie-yaml --out ./ontology.yaml", "ontology import --file ./ontology.yaml",
  ),
  attention: ex("attention", "attention dismiss CUE_ID", "attention snooze CUE_ID --until 2026-12-31T00:00:00.000Z"),
  reflex: ex("reflex --request ./plan-check.json", "reflex --request ./plan-check.json --format html"),
  hook: ex(
    "hook session-start --harness claude-code --token-ref file:/absolute/private/credential",
    "hook session-start --harness generic --token-ref file:/absolute/private/credential --verbose",
  ),
  verify: ex("verify world --vault /absolute/offline-copy"),
  parity: ex("parity run --queries ./queries.txt --estate-cmd -- ./legacy-recall {query}"),
  doctor: ex("doctor", "doctor --json"),
  connect: ex(
    "connect", "connect beeper --token-ref env:BEEPER_TOKEN", "connect imap",
    "connect markdown-folder --source ./notes", "connect status --json",
    "connect grant --source KEY --policy POLICY.json --expected-revision 0 --operation-id first-grant",
    "connect revoke --source KEY --expected-revision 1 --operation-id revoke-1",
  ),
  backfill: ex("backfill markdown-folder"),
  sync: ex("sync", "sync markdown-folder"),
  tell: ex('tell "the name is Ada" --claim CLAIM_ID', 'tell "the name is Ada" --claim CLAIM_ID --dry-run'),
  undo: ex("undo RECEIPT_ID"),
  audit: ex("audit --list", "audit --json"),
  history: ex("history log --limit 20", 'history snapshot --name v1 --message "baseline"', "history diff v1 HEAD", "history revert v1 --dry-run", "history revert v1 --apply"),
  serve: ex("serve --once --no-http", "serve status"),
  models: ex("models list", "models list --catalog", "models pull kizuki-fixture-embed", "models pull --from ./model.gguf", "models remove model.gguf"),
  agent: ex(
    "agent add assistant --grant GRANT.json --token-ref file:/absolute/private/credential --operation-id assistant-setup-1 --dry-run",
    "agent add assistant --grant GRANT.json --token-ref file:/absolute/private/credential --operation-id assistant-setup-1",
    "agent list", "agent grant assistant --grant GRANT.json --operation-id assistant-grant-1", "agent revoke assistant",
  ),
  purge: ex('purge --event EVENT_ID --reason "owner request"', "purge --verify RECEIPT_ID"),
  backup: ex("backup --out ./snapshot"),
  export: ex("export --out ./export"),
  restore: ex("restore --from ./snapshot --verify", "restore --from ./export --verify", "restore --from ./export --into ./restored"),
  rebuild: ex("rebuild", "rebuild --prune-old", "rebuild --confirm"),
  recover: ex("recover"),
  version: ex("version"),
};

const EXIT_CODES = [
  { code: 0, meaning: "ok" },
  { code: 1, meaning: "runtime error" },
  { code: 2, meaning: "usage error" },
] as const;

export function printRootHelp(write: (line: string) => void, commands: readonly Command[]): void {
  const byName = new Map(commands.map((c) => [c.name, c]));
  const width = Math.max(...commands.map((c) => c.name.length));
  const lines = [
    "Kizuki \u2014 local-first LifeOS. Your context, ready when you need it.", "",
    "usage: kizuki <verb> [options]", "",
    IS_COMPILED ? "Run:" : "Invoke from this checkout:", `  ${INVOCATION} <verb> [options]`, "",
    "Global options", "  --vault <path|name>   vault path or a name from config", "",
  ];
  for (const line of lines) write(line);

  const listed = new Set<string>();
  for (const [title, names] of GROUPS) {
    write(title);
    for (const name of names) {
      const cmd = byName.get(name);
      if (cmd === undefined) continue;
      listed.add(name);
      write(`  ${cmd.name.padEnd(width)}  ${cmd.summary}`);
    }
    write("");
  }
  for (const cmd of commands) if (!listed.has(cmd.name)) write(`  ${cmd.name.padEnd(width)}  ${cmd.summary}`);

  const footer = [
    "Examples",
    ...ex("app", "init ./vault", "import markdown-folder --source ./notes --policy POLICY.json --expected-revision 0 --operation-id first-import", "query acme", 'context --purpose session --query "acme"', "doctor").map((l) => `  ${l}`),
    "",
    "Give your agent a focused context packet, with sources, using context.",
    "Capture and recall work without a model. Automatic canon writing needs one.",
    "The app needs a graphical desktop and a default web browser.",
    "Linux uses /usr/bin/xdg-open; macOS uses /usr/bin/open.",
    "Use connect to enroll local files, exports, Beeper messaging, IMAP, Telegram, Gmail, Google Calendar, X own-post API, and ICS feeds.",
    "Other account connectors are not enrollable here. None of these sign-in paths are live-account qualified.",
    `${RETIRED_OWNER_GATE_VERBS.join(", ")} are retired. Use audit, undo, and tell.`,
    IS_COMPILED ? "Setup guide: README.txt beside these executables." : "Docs: README.md · docs/cli.md · docs/integrations.md · docs/architecture.md",
  ];
  for (const line of footer) write(line);
}

const schemaOf = (command: HelpTopic): CommandHelpSchema => command.schema ?? { options: [], flags: [] };

export function commandHelpData(command: HelpTopic) {
  const schema = schemaOf(command);
  return {
    name: command.name, usage: command.usage, summary: command.summary,
    options: schema.options, flags: schema.flags,
    defaults: schema.defaults ?? {}, bounds: schema.bounds ?? {},
    irreversible: schema.irreversible === true,
    examples: EXAMPLES[command.name] ?? [],
    exit_codes: EXIT_CODES,
  };
}

export function printCommandHelp(write: (line: string) => void, command: HelpTopic, options: { json?: boolean } = {}): void {
  if (options.json === true) { write(jsonEnvelope("help", "ok", commandHelpData(command))); return; }
  write(`usage: kizuki ${command.usage}`);
  write("");
  write(command.summary);
  const schema = schemaOf(command);
  if (schema.options.length > 0) {
    write(""); write("Options");
    for (const name of schema.options) {
      const parts = [name, ...(schema.bounds?.[name] !== undefined ? [schema.bounds[name]!] : []), ...(schema.defaults?.[name] !== undefined ? [`default ${schema.defaults[name]}`] : [])];
      write(`  ${parts.join("  ")}`);
    }
  }
  if (schema.flags.length > 0) { write(""); write("Flags"); for (const name of schema.flags) write(`  ${name}`); }
  if (schema.irreversible === true) {
    write(""); write("Irreversible");
    write("  Physical event deletion cannot be undone. A canon rewrite that removes purged text keeps no copy of it, so it cannot be undone either.");
  }
  write(""); write("Exit codes");
  for (const item of EXIT_CODES) write(`  ${item.code}  ${item.meaning}`);
  const examples = EXAMPLES[command.name];
  if (examples !== undefined && examples.length > 0) { write(""); write("Examples"); for (const example of examples) write(`  ${example}`); }
}

export function usageLines(command: Command, error: UsageError): string[] {
  const msg = error.message;
  return [
    `error: ${msg.length > 0 && msg !== command.usage ? msg : "invalid arguments"}`,
    `usage: kizuki ${command.usage}`,
    `Try \`${INVOCATION} help ${command.name}\` for flags and examples.`,
  ];
}
