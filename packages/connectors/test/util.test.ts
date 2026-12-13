import { expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  open,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KizukiError } from "../src/errors";
import {
  readBoundedBytes,
  readBoundedUtf8,
  readBoundedUtf8File,
  readFirstLine,
  statRegularFile,
} from "../src/read";
import {
  isoToRfc3339,
  mediaTypeFor,
  numberRepeats,
  probeHealth,
  requireKnownKeys,
  safeFilename,
  sanitizeHealthDetail,
  subjectSlug,
  unixSecondsToIso,
} from "../src/util";
import { importHealthReport, misconfiguredHealth } from "../src/import-report";

async function withTempRoot<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(os.tmpdir(), "kizuki-util-"));
  try {
    return await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function thrown(body: () => unknown): KizukiError {
  try {
    body();
  } catch (error) {
    if (error instanceof KizukiError) return error;
    throw error;
  }
  throw new Error("expected a KizukiError");
}

async function rejected(body: () => Promise<unknown>): Promise<KizukiError> {
  try {
    await body();
  } catch (error) {
    if (error instanceof KizukiError) return error;
    throw error;
  }
  throw new Error("expected a KizukiError");
}

test("unixSecondsToIso accepts seconds as a number or a digit string", () => {
  expect(unixSecondsToIso(1_767_225_600, "row 1")).toBe(
    "2026-01-01T00:00:00.000Z",
  );
  expect(unixSecondsToIso("1767225600", "row 1")).toBe(
    "2026-01-01T00:00:00.000Z",
  );
  expect(unixSecondsToIso(1_767_225_600.25, "row 1")).toBe(
    "2026-01-01T00:00:00.250Z",
  );
});

test("unixSecondsToIso refuses anything outside the seconds range", () => {
  for (const value of [0, -1, 2 ** 41, "", "12x", "1.5", null, undefined]) {
    const error = thrown(() =>
      unixSecondsToIso(value, "part_000000.csv row 7"),
    );
    expect(error.code).toBe("parse_error");
    expect(error.message).toBe("part_000000.csv row 7: invalid unix timestamp");
  }
});

test("isoToRfc3339 normalizes an offset timestamp to UTC", () => {
  expect(isoToRfc3339("2026-01-02T10:00:00+02:00", "item 0")).toBe(
    "2026-01-02T08:00:00.000Z",
  );
  const error = thrown(() => isoToRfc3339("not-a-date", "item 0"));
  expect(error.code).toBe("parse_error");
  expect(error.message).toBe("item 0: invalid timestamp");
});

test("readBoundedUtf8 strips a leading BOM and normalizes newlines", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "export.txt");
    await writeFile(file, "﻿one\r\ntwo\rthree\n");
    expect(await readBoundedUtf8(file, "kizuki.test")).toBe(
      "one\ntwo\nthree\n",
    );
  });
});

test("readBoundedUtf8 refuses an oversize file before reading it", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "export.txt");
    await writeFile(file, "x".repeat(64));
    const error = await rejected(() =>
      readBoundedUtf8(file, "kizuki.test", 16),
    );
    expect(error.code).toBe("misconfigured");
    expect(error.message).toContain("exceeds the 16 byte import limit");
  });
});

test("readBoundedUtf8 refuses a symlink and a directory", async () => {
  await withTempRoot(async (root) => {
    const target = path.join(root, "target.txt");
    const link = path.join(root, "link.txt");
    const directory = path.join(root, "sub");
    await writeFile(target, "payload\n");
    await symlink(target, link);
    await mkdir(directory);
    for (const candidate of [link, directory]) {
      const error = await rejected(() =>
        readBoundedUtf8(candidate, "kizuki.test"),
      );
      expect(error.code).toBe("misconfigured");
      expect(error.message).toContain("not a regular file");
    }
  });
});

test("readBoundedUtf8 rejects invalid UTF-8 without quoting the bytes", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "export.txt");
    await writeFile(file, Buffer.from([0x41, 0xff, 0x42]));
    const error = await rejected(() => readBoundedUtf8(file, "kizuki.test"));
    expect(error.code).toBe("parse_error");
    expect(error.message).toBe(`kizuki.test: ${file} is not valid UTF-8`);
  });
});

test("a caller that found a path can refuse under another name", async () => {
  await withTempRoot(async (root) => {
    // Whatever a reader was pointed at, only the label it was handed may be
    // named: an export's own file names are the owner's contacts and titles.
    const found = path.join(root, "chat with a canary.txt");
    await writeFile(found, Buffer.from([0x41, 0xff, 0x42]));
    const invalid = await rejected(() =>
      readBoundedUtf8(found, "kizuki.test", 1024, root),
    );
    expect(invalid.message).toBe(`kizuki.test: ${root} is not valid UTF-8`);
    const oversize = await rejected(() =>
      readBoundedUtf8(found, "kizuki.test", 1, root),
    );
    expect(oversize.message).toContain(root);
    for (const error of [invalid, oversize]) {
      expect(error.message).not.toContain("canary");
    }
  });
});

test("readFirstLine reads one line without paying for the file", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "part_000000.csv");
    await writeFile(file, "\ufefftitle,url\r\nrow,two\n");
    expect(await readFirstLine(file, "kizuki.test")).toBe("title,url");

    await writeFile(file, "no line break here");
    expect(await readFirstLine(file, "kizuki.test")).toBe("no line break here");
    const unbroken = await rejected(() =>
      readFirstLine(file, "kizuki.test", 4),
    );
    expect(unbroken.code).toBe("parse_error");
    expect(unbroken.message).toContain("no line break");

    await symlink(file, path.join(root, "link.csv"));
    const linked = await rejected(() =>
      readFirstLine(path.join(root, "link.csv"), "kizuki.test"),
    );
    expect(linked.code).toBe("misconfigured");
    expect(linked.message).toContain("not a regular file");
  });
});

test("statRegularFile sizes plain files and ignores everything else", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "photo.jpg");
    await writeFile(file, "0123456789");
    await symlink(file, path.join(root, "link.jpg"));
    await mkdir(path.join(root, "sub"));
    expect(await statRegularFile(file)).toEqual({ byte_size: 10 });
    expect(await statRegularFile(path.join(root, "link.jpg"))).toBeNull();
    expect(await statRegularFile(path.join(root, "sub"))).toBeNull();
    expect(await statRegularFile(path.join(root, "missing.jpg"))).toBeNull();
  });
});

test("safeFilename accepts bare names only", () => {
  expect(safeFilename("IMG-20260104-WA0001.jpg")).toBe(
    "IMG-20260104-WA0001.jpg",
  );
  for (const name of [
    "",
    ".",
    "..",
    "../../etc/passwd",
    "a/b.jpg",
    "a\\b.jpg",
    "-rf.jpg",
    "bad\u0000name.jpg",
    "bad\u001bname.jpg",
    "x".repeat(256),
  ]) {
    expect(safeFilename(name)).toBeNull();
  }
});

test("subjectSlug folds a display name into one readable segment", () => {
  expect(subjectSlug("Ada")).toBe("ada");
  expect(subjectSlug("  Acme Planning  ")).toBe("acme-planning");
  expect(subjectSlug("‮ada‬")).toBe("ada");
  expect(subjectSlug("+1 (555) 010-9999")).toBe("1-555-010-9999");
  expect(subjectSlug("!!!")).toBe("unknown");
  expect(subjectSlug("a".repeat(200))).toBe("a".repeat(128));
});

test("requireKnownKeys names the offending key", () => {
  expect(() =>
    requireKnownKeys({ path: "/x" }, "kizuki.test", ["path"]),
  ).not.toThrow();
  const error = thrown(() =>
    requireKnownKeys({ path: "/x", tz: "+02:00" }, "kizuki.test", ["path"]),
  );
  expect(error.code).toBe("misconfigured");
  expect(error.message).toBe("kizuki.test: unknown config key tz");
});

test("mediaTypeFor declares a type from the extension alone", () => {
  expect(mediaTypeFor("IMG-20260104-WA0001.jpg")).toBe("image/jpeg");
  expect(mediaTypeFor("clip.MP4")).toBe("video/mp4");
  expect(mediaTypeFor("voice.opus")).toBe("audio/ogg");
  expect(mediaTypeFor("card.vcf")).toBe("text/vcard");
  expect(mediaTypeFor("notes")).toBe("application/octet-stream");
  expect(mediaTypeFor("archive.tar.zst")).toBe("application/octet-stream");
  // Object.prototype property names must never leak through extension lookup.
  expect(mediaTypeFor("evil.constructor")).toBe("application/octet-stream");
  expect(mediaTypeFor("evil.toString")).toBe("application/octet-stream");
  expect(mediaTypeFor("evil.__proto__")).toBe("application/octet-stream");
  expect(mediaTypeFor("evil.valueOf")).toBe("application/octet-stream");
});

test("health detail helpers strip control characters and bound detail length to 256", async () => {
  const hostile = `bad\u0000\u0007\u001b\u007f${"x".repeat(400)}`;
  const sanitized = sanitizeHealthDetail(hostile);
  expect(sanitized.length).toBe(256);
  expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(sanitized)).toBe(false);

  const probed = await probeHealth(async () => {
    throw new Error(hostile);
  });
  expect(probed.state).toBe("misconfigured");
  expect(probed.detail?.length).toBe(256);
  expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(probed.detail ?? "")).toBe(false);

  const mis = misconfiguredHealth("2026-01-01T00:00:00.000Z", hostile);
  expect(mis.detail?.length).toBe(256);

  const report = importHealthReport({
    checked_at: "2026-01-01T00:00:00.000Z",
    events: 1,
    errors: [{ location: "a", code: `err\u0000${"y".repeat(300)}`, reason: "bad" }],
  });
  expect(report.detail?.length).toBeLessThanOrEqual(256);
  expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(report.detail ?? "")).toBe(false);
});

test("a bounded read reports the bytes it cost, not the bytes it kept", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "crlf.csv");
    const raw = "\ufeffa,b\r\nc,d\r\n";
    await writeFile(file, raw);
    const read = await readBoundedUtf8File(file, "kizuki.test");
    expect(read.text).toBe("a,b\nc,d\n");
    expect(read.byte_size).toBe(Buffer.byteLength(raw, "utf8"));
    expect(read.byte_size).toBeGreaterThan(
      Buffer.byteLength(read.text, "utf8"),
    );
  });
});

test("a repeated id takes the first number the export left free", () => {
  expect(numberRepeats(["a", "a", "a"])).toEqual(["a", "a#2", "a#3"]);
  // A record already named `a#2` keeps that name, so the repeat moves past it.
  expect(numberRepeats(["a", "a#2", "a", "a"])).toEqual([
    "a",
    "a#2",
    "a#3",
    "a#4",
  ]);
});

test("a dense run of numbered ids costs one pass, not one per repeat", () => {
  // An export that saved one url beside its whole `#n` run, and then saved it
  // once more per run entry. Resuming the search where the last repeat left
  // off keeps this linear; restarting it walks the run again per repeat,
  // which at this size is seconds rather than milliseconds.
  const run = 8000;
  const ids = ["u"];
  for (let n = 2; n <= run; n += 1) ids.push(`u#${n}`);
  for (let n = 0; n < run; n += 1) ids.push("u");

  const started = performance.now();
  const numbered = numberRepeats(ids);
  const elapsed = performance.now() - started;

  expect(numbered).toHaveLength(ids.length);
  expect(new Set(numbered).size).toBe(ids.length);
  expect(numbered[run]).toBe(`u#${run + 1}`);
  expect(elapsed).toBeLessThan(1500);
});

test("a bounded read stops at the bound, whatever the file's size said", async () => {
  await withTempRoot(async (root) => {
    // The public reader refuses a file whose reported size is already over the
    // bound, so what it delivers is proved here: a size is a claim made before
    // the read, and a file that reports less than it holds — or grows after it
    // was measured — must still not spend more than the bound.
    const file = path.join(root, "long.txt");
    await writeFile(file, "x".repeat(64));
    const handle = await open(file, "r");
    try {
      const error = await rejected(() =>
        readBoundedBytes(handle, 16, "kizuki.test", "long.txt"),
      );
      expect(error.code).toBe("misconfigured");
      expect(error.message).toBe(
        "kizuki.test: long.txt exceeds the 16 byte import limit",
      );
    } finally {
      await handle.close();
    }
  });
});

test("a bounded read returns a whole file its size understated", async () => {
  await withTempRoot(async (root) => {
    const file = path.join(root, "grown.txt");
    const contents = "abcdefghij".repeat(500);
    await writeFile(file, contents);
    const handle = await open(file, "r");
    try {
      // `expected` is the size a stat reported; nothing is truncated when the
      // file turns out to hold more, and the bound is still what refuses.
      const bytes = await readBoundedBytes(
        handle,
        1024 * 1024,
        "kizuki.test",
        "grown.txt",
      );
      expect(bytes.toString("utf8")).toBe(contents);
      const exact = await readBoundedBytes(
        handle,
        contents.length,
        "kizuki.test",
        "grown.txt",
      );
      expect(exact.byteLength).toBe(contents.length);
    } finally {
      await handle.close();
    }
  });
});
