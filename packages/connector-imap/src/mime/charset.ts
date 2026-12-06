export interface DecodedBytes {
  text: string;
  fallback?: string;
}

/** Decodes with the declared charset label, falling back to windows-1252 if unsupported. */
export function decodeCharset(bytes: Uint8Array, label: string): DecodedBytes {
  const wanted = label.trim().replace(/^["']|["']$/g, "") || "utf-8";
  try {
    return { text: new TextDecoder(wanted, { fatal: false }).decode(bytes) };
  } catch {
    return { text: new TextDecoder("windows-1252", { fatal: false }).decode(bytes), fallback: wanted };
  }
}
