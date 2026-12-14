const SECRET_WORDS: ReadonlySet<string> = new Set([
  "apikey", "authorization", "bearer", "cookie", "cookies", "credential", "credentials",
  "mnemonic", "otp", "passphrase", "passwd", "password", "privatekey", "pwd", "secret", "token",
]);

const SECRET_QUALIFIERS: ReadonlySet<string> = new Set([
  "access", "api", "auth", "client", "encryption", "master",
  "private", "refresh", "service", "session", "signing",
]);

const SECRET_HEADS: ReadonlySet<string> = new Set(["key", "secret", "token"]);

export function nameWords(key: string): string[] {
  return key.normalize("NFKC").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0);
}

export function isCredentialName(key: string): boolean {
  const words = nameWords(key);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (SECRET_WORDS.has(word)) return true;
    const next = words[i + 1];
    if (next !== undefined && SECRET_QUALIFIERS.has(word) && SECRET_HEADS.has(next)) return true;
  }
  return false;
}

export function withoutCredentials(data: Record<string, unknown>): {
  data: Record<string, unknown>;
  redacted: string[];
} {
  const kept: Record<string, unknown> = {};
  const redacted: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (isCredentialName(key)) {
      redacted.push(key);
      continue;
    }
    Object.defineProperty(kept, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return redacted.length === 0 ? { data, redacted } : { data: kept, redacted };
}
