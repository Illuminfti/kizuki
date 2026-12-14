export type KeyName =
  | "enter" | "escape" | "backspace" | "tab" | "up" | "down" | "left" | "right"
  | "pageup" | "pagedown" | "home" | "end" | "ctrl-c" | "ctrl-d" | "ctrl-l" | "unknown";
export type Key = { name: "char"; ch: string } | { name: "paste"; text: string } | { name: KeyName };

const SEQUENCES: Record<string, KeyName> = {
  "[A": "up", "[B": "down", "[C": "right", "[D": "left",
  "[H": "home", "[F": "end", "[1~": "home", "[4~": "end",
  "[5~": "pageup", "[6~": "pagedown", OA: "up", OB: "down",
  OC: "right", OD: "left", OH: "home", OF: "end",
};
const ESC = "\x1b", PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
const MAX_SEQUENCE_CHARS = 128, MAX_PASTE_CHARS = 1_048_576;

function keyFor(ch: string): Key {
  const cp = ch.codePointAt(0) ?? 0;
  if (ch === "\r" || ch === "\n") return { name: "enter" };
  if (cp === 0x7f || cp === 0x08) return { name: "backspace" };
  if (ch === "\t") return { name: "tab" };
  if (cp === 0x03) return { name: "ctrl-c" };
  if (cp === 0x04) return { name: "ctrl-d" };
  if (cp === 0x0c) return { name: "ctrl-l" };
  return cp < 0x20 ? { name: "unknown" } : { name: "char", ch };
}

function suffixPrefixLength(text: string, marker: string): number {
  for (let len = Math.min(text.length, marker.length - 1); len > 0; len -= 1) {
    if (text.endsWith(marker.slice(0, len))) return len;
  }
  return 0;
}

function findCsiEnd(text: string, start: number): number {
  for (let i = start; i < text.length; i += 1) {
    const cp = text.codePointAt(i) ?? 0;
    if (cp >= 0x40 && cp <= 0x7e) return i + 1;
  }
  return -1;
}

function consumeEscape(text: string): { key: Key | null; length: number; pending: boolean } {
  if (text === ESC) return { key: null, length: 0, pending: true };
  if (text.startsWith(PASTE_START)) return { key: null, length: PASTE_START.length, pending: false };
  if (PASTE_START.startsWith(text)) return { key: null, length: 0, pending: true };
  for (const [sequence, name] of Object.entries(SEQUENCES)) {
    const full = `${ESC}${sequence}`;
    if (text.startsWith(full)) return { key: { name }, length: full.length, pending: false };
    if (full.startsWith(text)) return { key: null, length: 0, pending: true };
  }
  if (text.startsWith(`${ESC}[`) || text.startsWith(`${ESC}O`)) {
    const end = findCsiEnd(text, 2);
    return end === -1 ? { key: null, length: 0, pending: true } : { key: { name: "unknown" }, length: end, pending: false };
  }
  if (/^\x1b[\]PX^_]/.test(text)) {
    for (let i = 2; i < text.length; i += 1) {
      if (text[i] === "\x07") return { key: { name: "unknown" }, length: i + 1, pending: false };
      if (text[i] === ESC && text[i + 1] === "\\") return { key: { name: "unknown" }, length: i + 2, pending: false };
    }
    return { key: null, length: 0, pending: true };
  }
  return { key: { name: "unknown" }, length: ESC.length + ([...text.slice(ESC.length)][0]?.length ?? 0), pending: false };
}

export function createKeyStream(): { push(chunk: Uint8Array | string): Key[]; flush(): Key[]; end(): Key[]; needsFlush(): boolean } {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let pending = "", pasting = false, pasted = "", pasteTooLarge = false;
  let quarantine: "csi" | "string" | null = null;

  const appendPaste = (piece: string): void => {
    if (!pasteTooLarge && pasted.length + piece.length <= MAX_PASTE_CHARS) pasted += piece;
    else { pasted = ""; pasteTooLarge = true; }
  };

  const drain = (): Key[] => {
    const keys: Key[] = [];
    while (pending.length > 0) {
      if (quarantine === "csi") {
        const end = findCsiEnd(pending, 0);
        if (end === -1) { pending = ""; break; }
        pending = pending.slice(end); quarantine = null; continue;
      }
      if (quarantine === "string") {
        const bel = pending.indexOf("\x07"), st = pending.indexOf(`${ESC}\\`);
        const end = bel === -1 ? st : st === -1 ? bel : Math.min(bel, st);
        if (end === -1) { pending = pending.endsWith(ESC) ? ESC : ""; break; }
        pending = pending.slice(end + (pending.startsWith(`${ESC}\\`, end) ? 2 : 1)); quarantine = null; continue;
      }
      if (pasting) {
        const end = pending.indexOf(PASTE_END);
        if (end === -1) {
          const keep = suffixPrefixLength(pending, PASTE_END);
          appendPaste(pending.slice(0, pending.length - keep));
          pending = pending.slice(pending.length - keep);
          break;
        }
        appendPaste(pending.slice(0, end));
        pending = pending.slice(end + PASTE_END.length);
        pasting = false;
        if (!pasteTooLarge) keys.push({ name: "paste", text: pasted });
        pasted = ""; pasteTooLarge = false; continue;
      }
      if (!pending.startsWith(ESC)) {
        const nextEsc = pending.indexOf(ESC);
        for (const ch of nextEsc === -1 ? pending : pending.slice(0, nextEsc)) keys.push(keyFor(ch));
        pending = nextEsc === -1 ? "" : pending.slice(nextEsc); continue;
      }
      const escaped = consumeEscape(pending);
      if (escaped.pending && pending.length <= MAX_SEQUENCE_CHARS) break;
      if (escaped.pending) {
        quarantine = /^\x1b[\]PX^_]/.test(pending) ? "string" : "csi";
        pending = quarantine === "string" && pending.endsWith(ESC) ? ESC : ""; continue;
      }
      if (escaped.key !== null) keys.push(escaped.key);
      if (pending.startsWith(PASTE_START)) { pending = pending.slice(PASTE_START.length); pasting = true; pasted = ""; pasteTooLarge = false; }
      else pending = pending.slice(escaped.length);
    }
    return keys;
  };

  return {
    push(chunk) { pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }); return drain(); },
    needsFlush: () => quarantine === null && !pasting && pending === ESC,
    flush() {
      pending += decoder.decode();
      if (quarantine !== null || pasting || pending !== ESC) return [];
      pending = "";
      return [{ name: "escape" }];
    },
    end() {
      pending += decoder.decode();
      if (quarantine === null && !pasting && pending === ESC) return this.flush();
      pending = ""; pasting = false; pasted = ""; pasteTooLarge = false; quarantine = null;
      return [];
    },
  };
}

export function parseKeys(chunk: Uint8Array | string): Key[] {
  const stream = createKeyStream();
  return [...stream.push(chunk), ...stream.end()];
}
