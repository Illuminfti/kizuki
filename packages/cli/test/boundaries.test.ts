import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function walk(directory: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("package boundaries", () => {
  test("CLI source does not import TUI by relative path", () => {
    const root = join(import.meta.dir, "../src");
    const offenders: string[] = [];
    for (const file of walk(root)) {
      const text = readFileSync(file, "utf8");
      if (text.includes("../tui/") || text.includes("../../tui/")) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("hot CLI entry and read commands do not eagerly import heavy optional packages", () => {
    const hotFiles = [
      "main.ts",
      "output.ts",
      "config.ts",
      "retrieval-runtime.ts",
      "commands/index.ts",
      "commands/query.ts",
      "commands/context.ts",
      "commands/world.ts",
      "commands/doctor.ts",
      "commands/daemon-read.ts",
      "commands/history.ts",
    ];
    const forbidden = [
      "@kizuki/retrieval-pg",
      "@kizuki/embed-gguf",
      "@kizuki/embed-local-http",
      "@kizuki/connectors",
      "@kizuki/tui",
      "@kizuki/memt",
      "@kizuki/llm",
    ];
    const offenders: string[] = [];
    for (const rel of hotFiles) {
      const text = readFileSync(join(import.meta.dir, "../src", rel), "utf8");
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("import ") || trimmed.startsWith("import type ")) continue;
        for (const pkg of forbidden) {
          if (trimmed.includes(`"${pkg}`) || trimmed.includes(`'${pkg}`)) {
            offenders.push(`${rel}: ${trimmed}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
