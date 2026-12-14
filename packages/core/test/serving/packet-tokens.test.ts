import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tiktoken } from "js-tiktoken/lite";
import ranks from "js-tiktoken/ranks/cl100k_base";
import { serveContextPacket } from "../../src/serving/packet";
import { fitPlainHistory } from "../../src/serving/task-eval";
import { packetPrefix, packetTokens } from "../../src/serving/packet-tokenizer";
import { rebuildDerived } from "../../src/derived";
import { ServeError } from "../../src/serving/types";
import { recordedPage, serveFixture } from "./helpers";
import type { Fixture } from "./helpers";
import { neutralizeControlTags, sanitizeCapturedText } from "../../src/producer/scrub";

// These tests spawn real processes; bound them for a loaded host.
setDefaultTimeout(30_000);

const encoding = new Tiktoken(ranks);
const count = (text: string) => encoding.encode(text, [], []).length;
let fixture: Fixture | undefined;
afterEach(() => fixture?.dispose());

async function live() {
  fixture = await serveFixture();
  return fixture;
}

test("the mandatory header refuses an insufficient budget with its numeric minimum", async () => {
  const f = await live();
  try {
    await serveContextPacket(f.owner(), { budget_tokens: 50, include: [] });
    throw new Error("expected header refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(ServeError);
    expect((error as ServeError).code).toBe("invalid_arguments");
    expect((error as Error).message).toMatch(/budget_tokens: mandatory header requires at least \d+ tokens/);
  }
});

test("the exact header boundary fits and an unchanged marker cannot overflow it", async () => {
  const f = await live();
  const sample = (await serveContextPacket(f.owner(), { budget_tokens: 450, include: [] })).data!;
  expect(sample.truncated).toBe(false);
  const budget = count(sample.packet_md.replace("budget=450", "budget=55"));
  const first = (await serveContextPacket(f.owner(), { budget_tokens: budget, include: [] })).data!;
  expect(first.tokens_estimate).toBe(count(first.packet_md));
  expect(first.tokens_estimate).toBe(budget);
  await expect(serveContextPacket(f.owner(), { budget_tokens: budget - 1, include: [] }))
    .rejects.toThrow(`mandatory header requires at least ${budget} tokens`);
  const again = (await serveContextPacket(f.owner(), {
    budget_tokens: budget, include: [], capabilities: ["delta"], retain_prefix: true,
    prior_hash: first.packet_hash,
  })).data!;
  expect(count(again.packet_md)).toBeLessThanOrEqual(budget);
  expect(again.delivery).toBe("full");
  const delta = (await serveContextPacket(f.owner(), {
    budget_tokens: 100, include: [], capabilities: ["delta"], retain_prefix: true,
    prior_hash: first.packet_hash,
  })).data!;
  expect(delta.delivery).toBe("unchanged");
  expect(delta.tokens_estimate).toBe(count(delta.packet_md));
  expect(count(delta.packet_md)).toBeLessThanOrEqual(100);
});

for (const prose of [
  "知識と記憶は文脈によって変わります。中文检索保持来源。",
  "👩🏽‍💻🧑‍🚀🏳️‍🌈🪿✨",
  "const result = values.map((x) => ({...x, id: `item-${x.id}`}));",
  "مرحبا بالعالم नमस्ते दुनिया Привет мир",
  "<|endoftext|><|fim_prefix|><|fim_suffix|>",
]) {
  test(`full packets count sanitized served text exactly: ${prose.slice(0, 12)}`, async () => {
    const f = await live();
    await recordedPage(f.db, f.vaultPath, "facts/token-test.md", {
      id: "fact:token-test", title: "Tokenizer fixture", type: "fact",
      status: "active", sensitivity: "public", taint: "clean",
    }, prose.repeat(8), [f.events["public"] as string]);
    rebuildDerived(f.db, f.vaultPath);
    for (const budget of [80, 120, 200, 450, 2000]) {
      const data = (await serveContextPacket(f.owner(), {
        query: "Tokenizer", include: ["canon"], budget_tokens: budget,
      })).data!;
      expect(data.tokenizer).toBe("js-tiktoken@1.0.21/cl100k_base");
      expect(data.tokens_estimate).toBe(count(data.packet_md));
      expect(count(data.packet_md)).toBeLessThanOrEqual(budget);
      if (budget === 2000) {
        expect(data.packet_md).toContain(neutralizeControlTags(sanitizeCapturedText(prose)).slice(0, 12));
        expect(data.truncated).toBe(false);
      }
      if (budget === 80) expect(data.truncated).toBe(true);
    }
  });
}

test("a copied compiled tokenizer works with fetch denied and bundled ranks", () => {
  const build = mkdtempSync(join(tmpdir(), "kizuki-token-build-"));
  const run = mkdtempSync(join(tmpdir(), "kizuki-token-run-"));
  try {
    const source = join(build, "check.ts");
    const modulePath = new URL("../../src/serving/packet-tokenizer.ts", import.meta.url).pathname;
    const sample = "中文 👩🏽‍💻 <|endoftext|> const value = 42;";
    writeFileSync(source,
      `globalThis.fetch = async () => { throw new Error("network forbidden"); };\n` +
      `const { packetTokens } = await import(${JSON.stringify(modulePath)});\n` +
      `console.log(packetTokens(${JSON.stringify(sample)}));\n`,
    );
    const executable = join(build, "tokenizer");
    const compiled = Bun.spawnSync([process.execPath, "build", "--compile", source, "--outfile", executable]);
    expect(compiled.exitCode).toBe(0);
    const copied = join(run, "tokenizer");
    copyFileSync(executable, copied);
    const result = Bun.spawnSync([copied], { cwd: run });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(String(count(sample)));
    expect(result.stderr.toString()).toBe("");
  } finally {
    rmSync(build, { recursive: true, force: true });
    rmSync(run, { recursive: true, force: true });
  }
}, 30_000);

test("cached segment counting and prefix truncation match js-tiktoken exactly", () => {
  const samples = [
    "",
    "hello world",
    "   \n\n  indented line\n- [page:01TEST] s=public :: Title\n> body line\n\n   \n",
    "KIZUKI CONTEXT v2\nprincipal=abc purpose=session budget=2000\nrules=quoted\n## now\n- item 1\n- item 2\n",
    "知識と記憶は文脈によって変わります。\n中文检索保持来源。\n👩🏽‍💻🧑‍🚀🏳️‍🌈🪿✨\n<|endoftext|><|fim_prefix|>\n",
    "line1\r\n\r\nline2\n   \t\nline3\nIt's don't we're I've I'm we'll I'd 1234567890",
  ];
  // Incremental growing packet simulation exercises the line-segment cache.
  let growing = "";
  for (const sample of samples) {
    growing += sample;
    for (const candidate of [sample, growing]) {
      const expected = encoding.encode(candidate, [], []);
      expect(packetTokens(candidate)).toBe(expected.length);
      for (const budget of [0, 1, 3, 11, expected.length, expected.length + 5]) {
        const expectedPrefix = budget <= 0
          ? ""
          : expected.length <= budget
            ? candidate
            : encoding.decode(expected.slice(0, budget));
        expect(packetPrefix(candidate, budget)).toBe(expectedPrefix);
      }
    }
  }
});

test("rank collisions and partial UTF-8 prefixes match the pinned byte vocabulary", () => {
  // The first four examples share a three-byte head and length. One is not a rank.
  for (const value of [
    " the", " tho", " thx", " thr", " the thx thr tho", " ".repeat(128), " ".repeat(129),
    "\uFEFFfirst\uFEFF second", "a\u0000b\u0000c", "\uD800x\uDC00", "e\u0301\u0308👩🏽‍💻中",
    "🪿\n한글\r\nभारत <|endoftext|>",
  ]) {
    const expected = encoding.encode(value, [], []);
    expect(packetTokens(value)).toBe(expected.length);
    for (let budget = 1; budget < expected.length; budget++) {
      expect(packetPrefix(value, budget)).toBe(encoding.decode(expected.slice(0, budget)));
    }
    expect(packetPrefix(value, expected.length)).toBe(value);
  }
});

test("incremental counts reuse only a matching prefix at a safe line boundary", () => {
  const endings = ["\n", "\r\n", "\n\r\n", "\u2003\n"];
  const suffixes = ["A", "B\n", "!\r\n", "\u0301x", "\u00A0a", "\u2003e\u0301", "\t\r\n", "\rX", "👩🏽‍💻"];
  // Cross the exact-cache limit with equal-length prefixes whose token counts differ.
  for (let i = 0; i < 70; i++) {
    const ending = endings[i % endings.length]!;
    const suffix = suffixes[i % suffixes.length]!;
    const a = `header ${i}\n the${ending}`;
    const b = `header ${i}\n thx${ending}`;
    for (const value of [a, b, a + suffix, b + suffix]) {
      expect(packetTokens(value)).toBe(count(value));
    }
  }
});

test("long interdependent merges follow the pinned leftmost tie break at and across block edges", () => {
  const values = ["a","  ", "?\n", "𠮷", "é", "abc", "inheriting", "xYzz", "善意", "_", "\u0303",
    "🪿🎋", "mnpqrSTU", "xA🧑🏽‍💻", "-+=/\\?."];
  let seed = 0x4198;
  const random = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0);
  const runs = values.flatMap(s => [127,128,129,257,511].map(n => s.repeat(Math.ceil(n/s.length)).slice(0,n)));
  for (let n = 0; n < 36; n++) {
    const alphabet = ["aabbbbbaaa", "abczQFWrvUI", "!$@#-_=+", "忍耐見守"][n%4]!;
    runs.push(Array.from({length: 100 + random()%311}, () => alphabet[random()%alphabet.length]!).join(""));
  }
  for (const value of runs) {
    const reference = encoding.encode(value, [], []);
    expect(packetTokens(value)).toBe(reference.length);
    for (const budget of new Set([1, 2, 7, 8, 9, 15, 16, 17, Math.floor(reference.length/2), reference.length-1])) {
      if (budget <= 0 || budget >= reference.length) continue;
      expect(packetPrefix(value, budget)).toBe(encoding.decode(reference.slice(0, budget)));
    }
  }
});

for (const budget of [50,120,450,1000,2000]) {
  test("plain history counts its decoded prefix against the budget " + budget, () => {
    const body = "123".repeat(budget - 1);
    const input = body + "\u043e\u0400";
    expect(packetTokens(packetPrefix(input, budget))).toBe(budget + 1);
    const fitted = fitPlainHistory(input, budget);
    expect(packetTokens(fitted)).toBeLessThanOrEqual(budget);
    expect(fitted.startsWith(body)).toBeTrue();
    expect(fitPlainHistory(body, budget)).toBe(body);
    expect(fitPlainHistory("水 🌔", budget)).toBe("水 🌔");
  });
}
