import { Database } from "bun:sqlite";
import { neutralizeControlTags, sanitizeCapturedText, scrubText } from "../producer/scrub";
import { toRelaxedFtsQuery } from "../search/relax";
import { toFtsQuery } from "../search/query";

/**
 * Conservative trigger covering every non-seed credential detector in `scrub.ts`:
 * PEM headers/delimiters, JWTs, API/wrapped token prefixes, URL credentials,
 * bearer/authorization headers, and secret-like key/value assignments.
 */
const CREDENTIAL_TRIGGER =
  /-----|eyJ|kzk_|kzs_|sk-|[sr]k_live_|gh[pousr]_|github_pat_|glpat-|npm_|xox[abposr]-|xapp-|AIza|AKIA|ASIA|:\/\/|\b(?:bearer|authorization)|(?:secret|token|passw(?:or)?d|api[ _-]?key|private[ _-]?key|credential)[A-Za-z0-9_.-]{0,100}["']?\s*[=:]/i;

const SEED_WINDOW = 12;

/**
 * True only when `value` is provably invariant under `sanitizeCapturedText`,
 * `scrubText(..., [], true)`, and `neutralizeControlTags`:
 * - Every code unit is printable ASCII or `\t`/`\n`, excluding `<` and `%`
 *   (so sanitation, percent-escape decoding, and `<` escaping are exact no-ops,
 *   and UTF-16 length equals Unicode code-point count).
 * - No run of `>= 12` consecutive lowercase 3-8 letter words separated by spaces,
 *   commas, or newlines exists (so `seedSpans` is provably empty).
 * - `CREDENTIAL_TRIGGER` does not match (so every remaining detector in `spans`
 *   is provably empty).
 */
function isProvablyCleanSearchableAscii(value: string): boolean {
  const len = value.length;
  let runWords = 0;
  let i = 0;
  while (i < len) {
    const c = value.charCodeAt(i);
    if (
      !(
        (c >= 0x20 && c <= 0x7e && c !== 0x25 && c !== 0x3c) ||
        c === 0x09 ||
        c === 0x0a
      )
    ) {
      return false;
    }
    // Check maximal identifier-like token `[A-Za-z0-9'_-]+` matching `WORD_RUN` boundaries.
    if (
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x27 ||
      c === 0x5f ||
      c === 0x2d
    ) {
      let lowerOnly = c >= 0x61 && c <= 0x7a;
      let wordLen = 1;
      i += 1;
      while (i < len) {
        const nc = value.charCodeAt(i);
        if (
          (nc >= 0x61 && nc <= 0x7a) ||
          (nc >= 0x41 && nc <= 0x5a) ||
          (nc >= 0x30 && nc <= 0x39) ||
          nc === 0x27 ||
          nc === 0x5f ||
          nc === 0x2d
        ) {
          if (nc < 0x61 || nc > 0x7a) lowerOnly = false;
          wordLen += 1;
          i += 1;
        } else {
          break;
        }
      }
      if (lowerOnly && wordLen >= 3 && wordLen <= 8) {
        runWords += 1;
        if (runWords >= SEED_WINDOW) return false;
      } else {
        runWords = 0;
      }
      continue;
    }
    // Only `' '`, `','`, and `'\n'` can appear inside `SEP`; anything else breaks a seed run.
    if (c !== 0x20 && c !== 0x2c && c !== 0x0a) {
      runWords = 0;
    }
    i += 1;
  }
  return !CREDENTIAL_TRIGGER.test(value);
}

/** True when `value` has strictly more than `maxChars` Unicode code points. */
function exceedsCodePoints(value: string, maxChars: number): boolean {
  const len = value.length;
  if (len <= maxChars) return false;
  if (len > maxChars * 2) return true;
  let points = 0;
  for (let i = 0; i < len; i += 1) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    points += 1;
    if (points > maxChars) return true;
  }
  return false;
}

/**
 * Searchable visible content, excluding only markers the scrubber inserted.
 * Keep their width until after the excerpt cut so a clipped marker cannot
 * confirm a hidden value, and content beyond the served bound cannot move in.
 * Literal marker-shaped source prose remains ordinary searchable content.
 */
export function searchableText(value: string, maxChars?: number, exactSecrets: readonly string[] = []): string {
  if (exactSecrets.length === 0 && isProvablyCleanSearchableAscii(value)) {
    return maxChars === undefined || value.length <= maxChars ? value : value.slice(0, maxChars);
  }
  const scrubbed = scrubText(sanitizeCapturedText(value), exactSecrets);
  let masked = "", cursor = 0;
  for (const span of scrubbed.redactions) {
    masked += scrubbed.text.slice(cursor, span.out_start) + " ".repeat(span.out_end - span.out_start);
    cursor = span.out_end;
  }
  masked += scrubbed.text.slice(cursor);
  masked = neutralizeControlTags(masked);
  if (maxChars === undefined || masked.length <= maxChars) return masked;
  return Array.from(masked).slice(0, maxChars).join("");
}

/** Exact equivalence to `value === searchableText(value, maxChars, exactSecrets)` with fast bounds/ASCII exits. */
export function isSearchableUnchanged(value: string, maxChars?: number, exactSecrets: readonly string[] = []): boolean {
  if (maxChars !== undefined && exceedsCodePoints(value, maxChars)) return false;
  if (exactSecrets.length === 0 && isProvablyCleanSearchableAscii(value)) {
    return maxChars === undefined || value.length <= maxChars;
  }
  return value === searchableText(value, maxChars, exactSecrets);
}

/** Recheck a nomination against the exact text released, using the floor's FTS grammar. */
export function servedTextMatcher(query: string) {
  const db = new Database(":memory:");
  db.exec("CREATE VIRTUAL TABLE served_text USING fts5(title, body, tokenize='unicode61 remove_diacritics 2')");
  const ftsQuery = toFtsQuery(query);
  const relaxed = toRelaxedFtsQuery(query);
  const insert = db.prepare("INSERT INTO served_text(title,body) VALUES (?,?)");
  const matches = db.prepare<{ found: number }, [string]>("SELECT 1 AS found FROM served_text WHERE served_text MATCH ? LIMIT 1");
  const coverage = (title: string, body: string): number => {
    if (ftsQuery === "") return 0;
    db.exec("DELETE FROM served_text");
    insert.run(title, body);
    if (matches.get(ftsQuery) !== null) return 1;
    if (relaxed === null) return 0;
    const found = relaxed.terms.filter(term => matches.get(term) !== null).length;
    return found < relaxed.required ? 0 : found / relaxed.terms.length;
  };
  return {
    coverage,
    matches(title: string, body: string): boolean { return coverage(title, body) > 0; },
    close() { db.close(); },
  };
}
