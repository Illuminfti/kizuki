import { expect, spyOn, test } from "bun:test";
import { parseFrontmatter, serializePage } from "../../src/vault/frontmatter";

test("a serialized array is parsed once with ordinary mutable fields and exact escapes", () => {
  const sources = Array.from({length:100}, (_,i)=>i + ' \u0000 "𝄞 \\\', \n' + String.fromCharCode(0xd800));
  const read = spyOn(JSON, "parse");
  try {
    const page = parseFrontmatter("---\nsources: " + JSON.stringify(sources) + "\n---\nbody");
    const calls = read.mock.calls.length;
    expect(page.data.sources).toEqual(sources);
    expect(page.body).toBe("body");
    expect(calls).toBe(1);
  } finally { read.mockRestore(); }
});

test("frontmatter preserves inherited names, mixed arrays, item diagnostics and writer bytes", () => {
  const header = (x:string) => "---\r\nconstructor: one\r\ntoString: two\r\nlabels: " + x + "\r\n---\r\nbody";
  const page = parseFrontmatter(header("[\"a, b\", 'c''d', three, \"🌞\", \"\\u0000\", \"\"]"));
  expect(page.data.labels).toEqual(["a, b","c'd","three","🌞","\u0000",""]);
  expect(Object.keys(page.data)).toEqual(["constructor","toString","labels"]);
  expect(Object.getPrototypeOf(page.data)).toBe(Object.prototype);
  for (const key of Object.keys(page.data)) {
    expect(Object.getOwnPropertyDescriptor(page.data,key)).toEqual({
      value: page.data[key], writable:true, enumerable:true, configurable:true,
    });
  }
  expect(parseFrontmatter(serializePage(page))).toEqual(page);
  for (const [raw,error] of [
    ['["a", 1]',"arrays may contain only strings"],
    ['["a",]',"array items must be non-empty strings"],
    [String.raw`["\z"]`,"invalid double-quoted string"],
    ['["a]',"unterminated quoted array item"],
  ] as const) {
    expect(()=>parseFrontmatter(header(raw))).toThrow("labels: "+error);
  }
  expect(()=>parseFrontmatter("---\nconstructor: a\nconstructor: b\n---\n")).toThrow("duplicate frontmatter key");
  expect(()=>parseFrontmatter("---\n__proto__: a\n---\n")).toThrow("invalid key");
});
