import { describe, expect, test } from "bun:test";
import {
  ChunkBudgetError,
  ChunkEmbeddingCache,
  chunkContentHash,
  chunkDocumentDeterministic,
  chunkTextHash,
  decodeFloat32Blob,
  detectChunkMode,
  encodeFloat32Blob,
} from "../../src/retrieval/chunker";

describe("deterministic content-addressed chunker and sidecar cache", () => {
  test("detects markdown, code, conversation, and plain modes accurately", () => {
    expect(detectChunkMode("# Intro\nHello world\n## Details\nMore text")).toBe("markdown");
    expect(
      detectChunkMode("export function alpha() {\n  return 1;\n}\nexport class Beta {\n  run() {}\n}"),
    ).toBe("code");
    expect(detectChunkMode("User: Hello there\nAssistant: Hi, how can I help?\nUser: Thanks")).toBe(
      "conversation",
    );
    expect(detectChunkMode("Just an ordinary paragraph of plain prose without markers.")).toBe(
      "plain",
    );
  });

  test("heading-aware markdown chunker preserves heading breadcrumbs and keeps fenced code blocks intact", () => {
    const md = [
      "# Architecture",
      "High-level overview of the storage layer.",
      "",
      "## Indexing",
      "```ts",
      "# not a heading inside fence",
      "export function buildIndex() { return 42; }",
      "```",
      "Details about FTS5 and normalized vector slabs.",
      "",
      "## Erasure",
      "Provenance erasure runs VACUUM with secure_delete enabled.",
    ].join("\n");

    const chunks = chunkDocumentDeterministic(
      { doc_id: "page:arch", title: "Arch", text: md },
      { tokens: 30, overlap: 4, mode: "markdown" },
    );
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.every((c) => c.mode === "markdown")).toBe(true);
    expect(chunks[0]!.heading).toBe("Architecture");
    expect(chunks.some((c) => c.heading === "Architecture > Indexing")).toBe(true);
    expect(chunks.some((c) => c.heading === "Architecture > Erasure")).toBe(true);
    // Fenced hash comment must not spawn a bogus heading.
    expect(chunks.some((c) => c.heading?.includes("not a heading"))).toBe(false);
    // Deterministic across repeated runs.
    const repeat = chunkDocumentDeterministic(
      { doc_id: "page:arch", title: "Arch", text: md },
      { tokens: 30, overlap: 4, mode: "markdown" },
    );
    expect(repeat).toEqual(chunks);
  });

  test("code-symbol chunker splits at top-level symbol boundaries and keeps doc comments attached", () => {
    const code = [
      "// Computes dot product for normalized slabs.",
      "export function dotProduct(a: Float32Array, b: Float32Array): number {",
      "  let s = 0;",
      "  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;",
      "  return s;",
      "}",
      "",
      "// Normalizes vectors to unit length.",
      "export function normalize(v: Float32Array): Float32Array {",
      "  const len = Math.sqrt(dotProduct(v, v));",
      "  return v.map((x) => x / len);",
      "}",
    ].join("\n");

    const chunks = chunkDocumentDeterministic(
      { doc_id: "page:math", title: "math.ts", text: code },
      { tokens: 40, overlap: 2, mode: "code" },
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.text).toContain("dotProduct");
    expect(chunks[1]!.text).toContain("// Normalizes vectors");
    expect(chunks[1]!.text).toContain("export function normalize");
  });

  test("conversation chunker keeps speaker turns coherent", () => {
    const transcript = [
      "User: What did we decide about PGlite?",
      "Assistant: We replaced it with native SQLite plus a Float32Array vector slab.",
      "User: How fast is hybrid retrieval now?",
      "Assistant: Under two milliseconds for ten thousand documents.",
    ].join("\n");

    const chunks = chunkDocumentDeterministic(
      { doc_id: "event:chat", title: "chat", text: transcript },
      { tokens: 18, overlap: 0, mode: "conversation" },
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c.mode === "conversation")).toBe(true);
    expect(chunks[0]!.text.startsWith("User:")).toBe(true);
  });

  test("enforces maxChunks budget early and supports custom Unicode-safe countTokens", () => {
    expect(() =>
      chunkDocumentDeterministic(
        { doc_id: "page:huge", title: "Huge", text: "alpha ".repeat(500) },
        { tokens: 2, overlap: 0, mode: "plain", maxChunks: 5 },
      ),
    ).toThrow(ChunkBudgetError);

    const emojiText = "🙂".repeat(12);
    const chunks = chunkDocumentDeterministic(
      { doc_id: "page:emoji", title: "Emoji", text: emojiText },
      { tokens: 12, overlap: 0, mode: "plain", countTokens: (s) => Buffer.byteLength(s) },
    );
    expect(chunks.every((c) => Buffer.byteLength(c.text) <= 12)).toBe(true);
    expect(chunks.map((c) => c.text).join("")).toBe(emojiText);
  });

  test("content-addressed hashes distinguish title/text changes and Float32 BLOB roundtrip is bit-exact", () => {
    const h1 = chunkContentHash("hello world", "Title A");
    const h2 = chunkContentHash("hello world", "Title A");
    const h3 = chunkContentHash("hello world", "Title B");
    const t1 = chunkTextHash("hello world");
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(t1).toHaveLength(64);

    const vec = new Float32Array([0.125, -0.5, 3.25, 0, -1e-4]);
    const blob = encodeFloat32Blob(vec);
    const decoded = decodeFloat32Blob(blob, vec.length);
    expect(decoded).toEqual(vec);

    const cache = new ChunkEmbeddingCache(2);
    expect(cache.get("s1", h1)).toBeUndefined();
    cache.set("s1", h1, vec);
    cache.set("s1", "h2", new Float32Array([1, 2, 3, 4, 5]));
    expect(cache.get("s1", h1)).toEqual(vec); // refreshes h1 so h2 becomes LRU
    cache.set("s1", "h3", new Float32Array([5, 4, 3, 2, 1])); // evicts h2
    expect(cache.size).toBe(2);
    expect(cache.get("s1", h1)).toEqual(vec);
    expect(cache.get("s1", "h2")).toBeUndefined();
    expect(cache.hits).toBe(2);
    expect(cache.misses).toBe(2);
  });
});
