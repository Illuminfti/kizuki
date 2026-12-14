const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " ",
};

function isScalarValue(code: number): boolean {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
}

function decodeEntities(text: string): string {
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    // Own-property check avoids resolving prototype keys like `constructor` or `toString`.
    if (Object.hasOwn(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body]!;
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return isScalarValue(code) ? String.fromCodePoint(code) : whole;
    }
    return whole;
  });
}

const BLOCK_END = /<\s*\/\s*(p|div|li|tr|h[1-6])\s*>/gi;
const LINE_BREAK = /<\s*br\s*\/?\s*>/gi;
const DROPPED_OPEN = /<\s*(script|style)\b/gi;
const DROPPED_CLOSE = {
  script: /<\s*\/\s*script\s*>/gi,
  style: /<\s*\/\s*style\s*>/gi,
};

/** Linear forward scan for `<script>`/`<style>` to avoid quadratic backtracking on unclosed tags. */
function stripDropped(html: string): string {
  DROPPED_OPEN.lastIndex = 0;
  let out = "";
  let cursor = 0;
  for (let open = DROPPED_OPEN.exec(html); open !== null; open = DROPPED_OPEN.exec(html)) {
    const close = (open[1] ?? "").toLowerCase() === "style" ? DROPPED_CLOSE.style : DROPPED_CLOSE.script;
    close.lastIndex = DROPPED_OPEN.lastIndex;
    const end = close.exec(html);
    out += `${html.slice(cursor, open.index)} `;
    if (end === null) return out;
    cursor = end.index + end[0].length;
    DROPPED_OPEN.lastIndex = cursor;
  }
  return out + html.slice(cursor);
}

export function htmlToText(html: string): string {
  const stripped = stripDropped(html)
    .replace(LINE_BREAK, "\n")
    .replace(BLOCK_END, "\n")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
