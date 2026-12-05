import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, setDefaultTimeout } from "bun:test";

// These tests run the embedded retrieval store; bound them for a loaded host.
setDefaultTimeout(60_000);

const SRC = join(import.meta.dir, "../src");
const VENDOR = join(import.meta.dir, "../vendor");

function walk(directory: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, name.name);
    if (name.isDirectory()) {
      out.push(...walk(path));
    } else if (name.name.endsWith(".ts")) {
      out.push(path);
    }
  }
  return out;
}

describe("retrieval-pg isolation", () => {
  test("sources do not import the ledger, fetch, or spawn a process", () => {
    const files = [...walk(SRC), ...walk(VENDOR)];
    expect(files.length).toBeGreaterThan(0);
    for (const path of files) {
      expect(existsSync(path)).toBe(true);
      const source = readFileSync(path, "utf8");
      expect(source).not.toMatch(
        /(?:from\s+|import\s*\()\s*["']bun:sqlite["']/,
      );
      expect(source).not.toMatch(/["'`]kizuki\.db["'`]/);
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/node:child_process|node:http|node:net/);
      expect(source).not.toMatch(/Bun\.spawn|spawnSync/);
      expect(source).not.toMatch(/@electric-sql\/pglite/);
    }
  });
});
