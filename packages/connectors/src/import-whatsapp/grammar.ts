import { KizukiError } from "../errors";
import { MAX_RECORDS, MAX_RECORD_BYTES, subjectName, utf8Bytes } from "../util";
import { detectDateOrder, localTimestamp } from "./dates";
import type { DateOrder, RawDate, RawTime } from "./dates";

export interface ParsedWhatsAppMessage {
  line: number;
  local_timestamp: string;
  sender: string;
  text: string;
}

const WS = "[ \u00a0\u202f]";
const DATE =
  "(?:\\d{1,2}/\\d{1,2}/(?:\\d{4}|\\d{2})|\\d{1,2}\\.\\d{1,2}\\.(?:\\d{4}|\\d{2})" +
  "|\\d{1,2}-\\d{1,2}-(?:\\d{4}|\\d{2})|\\d{4}/\\d{1,2}/\\d{1,2}|\\d{4}\\.\\d{1,2}\\.\\d{1,2}|\\d{4}-\\d{1,2}-\\d{1,2})";
const SEP1 = `,?${WS}+`;
const TIME = `\\d{1,2}:\\d{2}(?::\\d{2})?(?:${WS}?[AaPp]\\.?${WS}?[Mm]\\.?)?`;
const TIMESTAMP = `${DATE}${SEP1}${TIME}`;

export const MESSAGE_START = new RegExp(`^(?:\\[(${TIMESTAMP})\\]${WS}+|(${TIMESTAMP})${WS}*-${WS}+)(.*)$`);
const TIMESTAMP_FIELDS = new RegExp(`^(\\d{1,4})([/.-])(\\d{1,2})\\2(\\d{1,4})${SEP1}(\\d{1,2}):(\\d{2})(?::(\\d{2}))?${WS}?([AaPp])?\\.?${WS}?[Mm]?\\.?$`);
const LEADING_MARKS = /^[\u200e\u200f]+/;

interface StartLine { line: number; date: RawDate; time: RawTime; sender: string | null; text: string; }

const stripLeadingMarks = (value: string): string => value.replace(LEADING_MARKS, "");

function parseTimestamp(raw: string): { date: RawDate; time: RawTime } | undefined {
  const m = TIMESTAMP_FIELDS.exec(raw);
  if (m === null) return undefined;
  const first = m[1] ?? "";
  return {
    date: { a: Number(first), b: Number(m[3]), c: Number(m[4]), wide_first: first.length === 4, wide_last: m[4]?.length === 4 },
    time: {
      hour: Number(m[5]), minute: Number(m[6]),
      second: m[7] === undefined ? null : Number(m[7]),
      meridiem: m[8] === undefined ? null : m[8].toLowerCase() === "a" ? "am" : "pm",
    },
  };
}

export function splitWhatsAppMessages(
  text: string,
  date_order?: DateOrder,
): { messages: ParsedWhatsAppMessage[]; date_order: DateOrder } {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const starts: StartLine[] = [];
  const continuations = new Map<number, string[]>();
  let current: number | undefined;
  let currentLine = 0;
  let carried = 0;

  lines.forEach((raw, index) => {
    const line = stripLeadingMarks(raw);
    const matched = MESSAGE_START.exec(line);
    const stamp = matched === null ? undefined : parseTimestamp(matched[1] ?? matched[2] ?? "");
    if (matched === null || stamp === undefined) {
      if (current === undefined) return;
      carried += utf8Bytes(line) + 1;
      if (carried > MAX_RECORD_BYTES) {
        throw new KizukiError("parse_error", `line ${currentLine}: message exceeds ${MAX_RECORD_BYTES} bytes`);
      }
      continuations.get(current)?.push(line);
      return;
    }
    if (starts.length >= MAX_RECORDS) {
      throw new KizukiError("parse_error", `export holds more than ${MAX_RECORDS} messages`);
    }
    const rest = matched[3] ?? "";
    const cut = rest.indexOf(": ");
    const sender = cut > 0 ? subjectName(rest.slice(0, cut)) : "";
    starts.push({
      line: index + 1, date: stamp.date, time: stamp.time,
      sender: sender.length > 0 ? sender : null,
      text: sender.length > 0 ? rest.slice(cut + 2) : "",
    });
    current = starts.length - 1;
    currentLine = index + 1;
    carried = 0;
    continuations.set(current, []);
  });

  if (starts.length === 0) {
    throw new KizukiError("parse_error", "not a WhatsApp chat export (no timestamped line found)");
  }
  const dated = starts.filter((s) => s.sender !== null);
  const order = date_order ?? (dated.length > 0 ? detectDateOrder(dated.map((s) => s.date)) : "dmy");

  const messages: ParsedWhatsAppMessage[] = [];
  starts.forEach((start, index) => {
    if (start.sender === null) return;
    const body = [stripLeadingMarks(start.text), ...(continuations.get(index) ?? [])].join("\n");
    if (utf8Bytes(body) > MAX_RECORD_BYTES) {
      throw new KizukiError("parse_error", `line ${start.line}: message exceeds ${MAX_RECORD_BYTES} bytes`);
    }
    if (utf8Bytes(start.sender) > MAX_RECORD_BYTES) {
      throw new KizukiError("parse_error", `line ${start.line}: sender exceeds ${MAX_RECORD_BYTES} bytes`);
    }
    messages.push({
      line: start.line,
      local_timestamp: localTimestamp(start.date, start.time, order, start.line),
      sender: start.sender,
      text: body,
    });
  });

  return { messages, date_order: order };
}
