import { expect, test } from "bun:test";
import { PortError } from "@kizuki/core";
import { chunkDocument, ChunkLimitError } from "../src/store";
import { SYNTHETIC_DOCS } from "./helpers";

const reference = (text: string) => Buffer.byteLength(text, "utf8");

function same(text: string, size: number, overlap: number, limit: number) {
  function run(counter: (text: string) => number) {
    try {
      return chunkDocument({ ...SYNTHETIC_DOCS[0]!, text }, size, overlap, counter, limit);
    } catch (error) {
      if (!(error instanceof PortError)) throw error;
      return { code: error.code, detail: error.message, limit: error instanceof ChunkLimitError ? error.limit : null };
    }
  }
  const actual = run(Buffer.byteLength);
  const expected = run(reference);
  expect(actual).toEqual(expected);
  if (Array.isArray(actual)) {
    for (const piece of actual) expect(reference(piece.text)).toBeLessThanOrEqual(Math.max(1, size));
  }
}

test("byte cuts preserve scalar boundaries, whitespace choices and both refusal paths", () => {
  for (const text of [
    "", " ", "a  b", " abcdef", "  abcdef", "abcde f", "x\ny\r\nz\t", "A𐀀B", "a\ud800b\udfff",
    "😀 😀 😀😇", "\ufeffabcdefgh", " \ud800\udc00\udfffz", "中👩🏿‍💻\u2000e\u0301🤿th",
    "three   four\nfive", "\0\u00a0aaa\u2028b\u2029c", "a".repeat(300), "😇".repeat(101),
  ]) {
    for (const size of [1,2,3,4,5,8,13,56,384]) {
      for (const overlap of [0,1,size-1,size,size+1]) {
        same(text,size,overlap,64);
        same(text,size,overlap,0);
      }
    }
  }
});

test("a lone surrogate next to a word boundary keeps the runtime's original byte count", () => {
  same("\ud800\ufeff👩\ud800xa ", 11, 9, 114);
  same("\ud800\ufffdc\u00a0xa ", 11, 9, 114);
  same("\ud800\ufeff😇👩\ud800\u2028\ud800", 17, 9, 82);
});

test("differential UTF-8 cuts, including arbitrary unpaired UTF-16 halves", () => {
  let state = 0x142141;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const alphabet = Array.from(" a\tb\nc\v \u00a0\u1680\u2000\u200a\u200b\u2028\u2029\u202f\u205f\u3000\ufeffā\u07ff\u0800猫\ud800 \udfffx\ud800\ud800😇👩🏿‍💻");
  for (let n = 0; n < 1800; ++n) {
    const length = next() % 160;
    const count = n % 2 === 0 ? 8 : alphabet.length;
    const text = Array.from({ length }, () => alphabet[(next() >>> 8) % count]!).join("");
    const size = 1 + (next() >>> 16) % 70;
    const overlap = (next() >>> 8) % (size + 1), limit = 1 + (next() % 128);
    same(text, size, overlap, limit);
    if (count > 8) {
      const scalars = Array.from(text, c => {
        const point = c.codePointAt(0)!;
        return point >= 0xd800 && point <= 0xdfff ? "\ufffd" : c;
      });
      same(scalars.join(""), size, overlap, limit);
    }
  }
}, 30_000);

test("custom counters keep measuring complete spans with their own vocabulary", () => {
  const text = "the the the";
  const spans = new Set<string>();
  const custom = (s: string) => {
    spans.add(s);
    return Math.ceil(s.length / 2);
  };
  const doc = { ...SYNTHETIC_DOCS[0]!, text };
  const result = chunkDocument(doc, 4, 0, custom);
  expect(spans.has("the th")).toBe(true);
  expect(result.map((piece) => piece.text)).toEqual(["the the", "the"]);
  expect(result).not.toEqual(chunkDocument(doc, 4, 0, Buffer.byteLength));
});
