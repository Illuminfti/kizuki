import { mappingHash } from "../legacy/mapping-file";
import { LEGACY_EVENTS_MAPPING_SCHEMA } from "./mapping";
import type { LegacyEventsMapping } from "./mapping";
import type { LegacyRow } from "./source";

export const LEGACY_EVENTS_FIXTURE_OBSERVED_AT = "2026-03-01T00:00:00.000Z";

const MAPPING: LegacyEventsMapping = {
  schema: LEGACY_EVENTS_MAPPING_SCHEMA,
  table: "events",
  source_record_id: { column: "id" },
  kind: { column: "type", values: { msg: "message", note: "note" }, default: null },
  occurred_at: { column: "ts", format: "unix_seconds" },
  observed_at: null,
  text: { columns: ["subject", "body"], join: "\n\n" },
  subjects: [
    { column: "sender", role: "from", namespace: "legacy", split: null },
    { column: "recipients", role: "to", namespace: "legacy", split: "," },
  ],
  sensitivity_hint: { column: "visibility", values: { pub: "public", priv: "private" } },
  deleted: { column: "is_deleted", true_values: [1, true, "1"] },
  metadata: { columns: "rest" },
};

const COLUMNS = ["id", "type", "ts", "subject", "body", "sender", "recipients", "visibility", "is_deleted", "extra", "payload"] as const;
type Cell = string | number | null | Uint8Array;
type RowRecord = Record<(typeof COLUMNS)[number], Cell>;

const row = (fields: Partial<RowRecord>): RowRecord => ({
  id: "", type: "msg", ts: 0, subject: "", body: null, sender: "Ada",
  recipients: null, visibility: null, is_deleted: 0, extra: null, payload: null, ...fields,
});

const ROWS: RowRecord[] = [
  row({ id: "r1", ts: 1_767_225_600, subject: "The kettle", body: "It is on.", recipients: "Grace" }),
  row({ id: "r2", ts: 1_767_225_660, subject: "The library", body: "Closed today.", sender: "Grace", recipients: "Ada,Linus", visibility: "priv" }),
  row({ id: "r3", type: "note", ts: 1_767_225_720, subject: "Shopping", body: "Tea.", visibility: "pub" }),
  row({ id: "r4", type: "chat", ts: 1_767_225_780, subject: "Unmapped", body: "No kind for this." }),
  row({ id: "r5", ts: "soon", subject: "Unreadable time", body: "When?" }),
  row({ id: "", ts: 1_767_225_900, subject: "No key", body: "Nowhere to file this." }),
  row({ id: "r7", ts: 1_767_225_960, subject: "Retracted", body: "Deleted at the source.", recipients: "Grace", is_deleted: 1 }),
  row({ id: "r8", ts: 1_767_226_020, subject: "Group", body: "A list of recipients.", sender: "Grace", recipients: '["Ada", "Linus"]' }),
  row({ id: "r9", ts: 1_767_226_080, subject: "Long tail", body: "A short body.", extra: "x".repeat(20_000) }),
  row({ id: "r10", type: "note", ts: 1_767_226_140, subject: "Attachments", body: "Carries a blob.", extra: "kept", payload: new Uint8Array([1, 2, 3]) }),
  row({ id: "r11", ts: 1_767_226_200, subject: "Subject only" }),
  row({ id: 90_071_992_547_409_91, ts: 1_767_226_260, subject: "Numeric key", body: "An id that is a number." }),
];

function literal(value: Cell): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  if (value instanceof Uint8Array) return `X'${[...value].map((b) => b.toString(16).padStart(2, "0")).join("")}'`;
  return `'${value.replace(/'/g, "''")}'`;
}

export const LEGACY_EVENTS_FIXTURE: { mapping: LegacyEventsMapping; rows: Record<string, unknown>[]; columns: string[]; sql: string } = {
  mapping: MAPPING,
  rows: ROWS,
  columns: [...COLUMNS],
  sql: [
    "CREATE TABLE events (id TEXT, type TEXT, ts INTEGER, subject TEXT, body TEXT, sender TEXT, recipients TEXT, visibility TEXT, is_deleted INTEGER, extra TEXT, payload BLOB);",
    ...ROWS.map((r) => `INSERT INTO events (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((c) => literal(r[c])).join(", ")});`),
  ].join("\n"),
};

export const fixtureMappingHash = (): string => mappingHash(LEGACY_EVENTS_FIXTURE.mapping);
export const fixtureRows = (): LegacyRow[] => LEGACY_EVENTS_FIXTURE.rows.map((values, i) => ({ position: BigInt(i + 1), values }));

export function fixtureJsonl(): string {
  return `${LEGACY_EVENTS_FIXTURE.rows.map((r) => {
    const line: Record<string, unknown> = {};
    for (const col of COLUMNS) if (!(r[col] instanceof Uint8Array)) line[col] = r[col];
    return JSON.stringify(line);
  }).join("\n")}\n`;
}
