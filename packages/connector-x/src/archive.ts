import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { mapPost } from "./map";
import { ARCHIVE_USERNAME, NATIVE_ID, archiveError, nativeId, parseYtd, requiredObject } from "./ytd";

export const MAX_ACCOUNT_BYTES = 1024 * 1024;
export const MAX_PART_BYTES = 16 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_TWEET_PARTS = 64;
export const MAX_POSTS = 100_000;
export const MAX_MEDIA_ENTRIES = 10_000;
export const MAX_DATA_ENTRIES = 1024;

const STATIC_COVERAGE = {
  media_bytes: "not_supported", likes: "not_inspected", bookmarks: "not_supported",
  direct_messages: "not_supported", deletions: "not_supported", zip: "not_supported",
} as const;
export interface FileIdentity { dev: string; ino: string; size: number; mtime_ns: string; ctime_ns: string; }
interface PathRef { path: string; identity: FileIdentity; }
export interface FileDescriptor extends PathRef { name: string; sha256: string; }
export interface MediaEntry extends PathRef { filename: string; byte_size: number; media_type: string; }
export interface XArchiveIdentity { account_id: string; username: string | null; }
export interface TweetPart { part: number; records: number; file: FileDescriptor; }
export type XArchiveCoverage = { posts: number; tweet_parts: number; media_references: number } & typeof STATIC_COVERAGE;
export interface XArchiveSnapshot {
  root: PathRef; data: PathRef; account: FileDescriptor; identity: XArchiveIdentity; parts: TweetPart[];
  media: ReadonlyMap<string, readonly MediaEntry[]>; mediaDirectory: PathRef | null; sha256: string; total_posts: number; coverage: XArchiveCoverage;
}

const TWEETS = /^tweets(?:-part([1-9][0-9]*))?\.js$/;
const UNSUPPORTED_LIKES = /^like(?:-part[1-9][0-9]*)?\.js$/;
const UNSUPPORTED_DMS = /^direct-messages?(?:-group)?(?:-part[1-9][0-9]*)?\.js$/;
const PORTABLE_MEDIA_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const CHANGED = "archive changed while it was being imported; retry";
const MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".gif": "image/gif", ".webp": "image/webp", ".mp4": "video/mp4", ".mov": "video/quicktime",
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const digest = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const sameIdentity = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtime_ns === b.mtime_ns && a.ctime_ns === b.ctime_ns;

function identityOf(info: BigIntStats): FileIdentity {
  if (info.size > BigInt(Number.MAX_SAFE_INTEGER)) throw archiveError("misconfigured", "archive file size cannot be represented safely");
  return { dev: String(info.dev), ino: String(info.ino), size: Number(info.size), mtime_ns: String(info.mtimeNs), ctime_ns: String(info.ctimeNs) };
}
function decodeUtf8(bytes: Uint8Array, label: string): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw archiveError("parse_error", `${label} is not valid UTF-8`); }
}
function feed(hasher: Bun.CryptoHasher, label: string, bytes: Uint8Array | string): void {
  const size = typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength;
  hasher.update(`${label.length}:${label}:${size}:`);
  hasher.update(bytes);
}
async function assertCanonicalRoot(root: string, code: "misconfigured" | "unavailable", resolveMessage: string, symlinkMessage: string): Promise<void> {
  let canonical: string;
  try { canonical = await realpath(root); } catch { throw archiveError(code, resolveMessage); }
  if (canonical !== root) throw archiveError(code, symlinkMessage);
}
async function inspectDirectory(directory: string, label: string): Promise<FileIdentity>;
async function inspectDirectory(directory: string, label: string, allowMissing: true): Promise<FileIdentity | null>;
async function inspectDirectory(directory: string, label: string, allowMissing = false): Promise<FileIdentity | null> {
  let info: BigIntStats;
  try { info = await lstat(directory, { bigint: true }); }
  catch (error) {
    if (allowMissing && (error as { code?: unknown }).code === "ENOENT") return null;
    throw archiveError("misconfigured", `cannot inspect ${label}`);
  }
  if (info.isSymbolicLink()) throw archiveError("misconfigured", `refusing symlink ${label}`);
  if (info.isFile()) throw archiveError("not_supported", "ZIP archives are not supported; unzip the archive and pass its directory");
  if (!info.isDirectory()) throw archiveError("misconfigured", `${label} is not a directory`);
  return identityOf(info);
}
async function readRegularFile(filePath: string, maximum: number, label: string): Promise<{ bytes: Buffer; identity: FileIdentity }> {
  let handle;
  try { handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw archiveError("misconfigured", `cannot open ${label}`); }
  try {
    let info: BigIntStats;
    try { info = await handle.stat({ bigint: true }); } catch { throw archiveError("misconfigured", `cannot inspect ${label}`); }
    if (!info.isFile()) throw archiveError("misconfigured", `${label} is not a regular file`);
    const before = identityOf(info);
    const oversized = () => archiveError("misconfigured", `${label} exceeds ${maximum} bytes; split or reduce the archive export`);
    if (before.size > maximum) throw oversized();
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maximum) throw oversized();
    if (!sameIdentity(before, identityOf(await handle.stat({ bigint: true }))) || offset !== before.size) {
      throw archiveError("unavailable", "archive changed while it was being read; retry the import");
    }
    return { bytes: bytes.subarray(0, offset), identity: before };
  } finally { await handle.close().catch(() => undefined); }
}
async function forEachEntry(directory: string, max: number, overflowMessage: string, visit: (name: string) => Promise<void> | void): Promise<void> {
  let count = 0;
  const stream = await opendir(directory);
  try {
    for await (const entry of stream) {
      if (++count > max) throw archiveError("misconfigured", overflowMessage);
      await visit(entry.name);
    }
  } finally {
    try { await stream.close(); } catch (error) { if ((error as { code?: unknown }).code !== "ERR_DIR_CLOSED") throw error; }
  }
}
function parseAccount(source: string): XArchiveIdentity {
  const records = parseYtd(source, "account", 0);
  if (records.length !== 1) throw archiveError("parse_error", "account part 0 must contain exactly one account");
  const account = requiredObject(requiredObject(records[0], "account record")["account"], "account record.account");
  const accountId = nativeId(account["accountId"], "account id"), username = account["username"];
  if (username !== undefined && (typeof username !== "string" || !ARCHIVE_USERNAME.test(username))) throw archiveError("parse_error", "account username is invalid");
  return { account_id: accountId, username: username ?? null };
}
async function scanMedia(directory: string): Promise<{ directory: PathRef | null; byPost: ReadonlyMap<string, readonly MediaEntry[]> }> {
  const directoryIdentity = await inspectDirectory(directory, "tweets_media", true);
  if (directoryIdentity === null) return { directory: null, byPost: new Map() };
  const mutable = new Map<string, MediaEntry[]>();
  await forEachEntry(directory, MAX_MEDIA_ENTRIES, `tweets_media exceeds ${MAX_MEDIA_ENTRIES} entries; media references were not imported`, async (name) => {
    if (!PORTABLE_MEDIA_NAME.test(name)) throw archiveError("misconfigured", "tweets_media contains a non-portable filename");
    const itemPath = path.join(directory, name);
    const info = await lstat(itemPath, { bigint: true });
    if (info.isSymbolicLink()) throw archiveError("misconfigured", "refusing symlink in tweets_media");
    if (!info.isFile()) return;
    const sep = name.indexOf("-"), prefix = sep > 0 ? name.slice(0, sep) : "";
    if (!NATIVE_ID.test(prefix)) return;
    const identity = identityOf(info), found = mutable.get(prefix) ?? [];
    if (found.length >= 256) throw archiveError("parse_error", "one post has more than 256 media references");
    found.push({ filename: name, byte_size: identity.size, media_type: MEDIA_TYPES[path.extname(name).toLowerCase()] ?? "application/octet-stream", path: itemPath, identity });
    mutable.set(prefix, found);
  });
  for (const items of mutable.values()) items.sort((a, b) => cmp(a.filename, b.filename));
  // Directory enumeration order must not change snapshot identity on replay.
  return { directory: { path: directory, identity: directoryIdentity }, byPost: new Map([...mutable].sort(([a], [b]) => cmp(a, b))) };
}

export async function scanArchive(rootPath: string): Promise<XArchiveSnapshot> {
  const root = path.resolve(rootPath);
  await assertCanonicalRoot(root, "misconfigured", "cannot resolve archive root", "refusing archive path with a symlink component");
  const rootIdentity = await inspectDirectory(root, "archive root");
  const dataPath = path.join(root, "data"), dataIdentity = await inspectDirectory(dataPath, "archive data directory");
  let accountPath: string | null = null, likesPresent = false, directMessagesPresent = false;
  const tweetPaths = new Map<number, string>();
  await forEachEntry(dataPath, MAX_DATA_ENTRIES, `archive data directory exceeds ${MAX_DATA_ENTRIES} entries`, (name) => {
    if (name === "account.js") accountPath = path.join(dataPath, name);
    const tweets = TWEETS.exec(name);
    if (tweets !== null) {
      const part = tweets[1] === undefined ? 0 : Number(tweets[1]);
      if (!Number.isSafeInteger(part) || part >= MAX_TWEET_PARTS || tweetPaths.has(part)) {
        throw archiveError("misconfigured", `tweet parts must be unique and numbered 0 through ${MAX_TWEET_PARTS - 1}`);
      }
      tweetPaths.set(part, path.join(dataPath, name));
    }
    if (UNSUPPORTED_LIKES.test(name)) likesPresent = true;
    if (UNSUPPORTED_DMS.test(name)) directMessagesPresent = true;
  });
  if (accountPath === null) throw archiveError("misconfigured", "archive has no data/account.js; posts cannot be attributed to an account");
  if (tweetPaths.size === 0) throw archiveError("misconfigured", "archive has no data/tweets.js");
  const ordered = [...tweetPaths.entries()].sort(([a], [b]) => a - b);
  if (ordered.some(([part], ordinal) => part !== ordinal)) throw archiveError("misconfigured", "tweet parts are not contiguous from data/tweets.js");

  const hasher = new Bun.CryptoHasher("sha256");
  const readHashed = async (filePath: string, max: number, label: string) => {
    const read = await readRegularFile(filePath, max, label);
    return { bytes: read.bytes, file: { name: label, path: filePath, identity: read.identity, sha256: digest(read.bytes) } };
  };
  const accountRead = await readHashed(accountPath, MAX_ACCOUNT_BYTES, "data/account.js");
  feed(hasher, "data/account.js", accountRead.bytes);
  const identity = parseAccount(decodeUtf8(accountRead.bytes, "data/account.js"));
  const media = await scanMedia(path.join(dataPath, "tweets_media"));
  for (const items of media.byPost.values()) for (const item of items) feed(hasher, `media:${item.filename}`, String(item.byte_size));
  feed(hasher, "unsupported:likes", String(likesPresent));
  feed(hasher, "unsupported:direct_messages", String(directMessagesPresent));

  const seen = new Set<string>(), parts: TweetPart[] = [];
  let aggregateBytes = accountRead.bytes.byteLength, totalPosts = 0, mediaReferences = 0;
  for (const [part, partPath] of ordered) {
    const label = part === 0 ? "data/tweets.js" : `data/tweets-part${part}.js`;
    const read = await readHashed(partPath, MAX_PART_BYTES, label);
    if ((aggregateBytes += read.bytes.byteLength) > MAX_ARCHIVE_BYTES) {
      throw archiveError("misconfigured", `selected archive JSON exceeds ${MAX_ARCHIVE_BYTES} bytes; split the import or wait for streaming support`);
    }
    feed(hasher, label, read.bytes);
    const records = parseYtd(decodeUtf8(read.bytes, label), "tweets", part);
    if ((totalPosts += records.length) > MAX_POSTS) {
      throw archiveError("misconfigured", `archive has more than ${MAX_POSTS} posts; split the import or wait for streaming support`);
    }
    records.forEach((record, index) => {
      const { event } = mapPost(record, part, index, identity, media.byPost, null);
      if (seen.has(event.source_record_id)) throw archiveError("parse_error", "archive contains a duplicate native post id");
      seen.add(event.source_record_id);
      mediaReferences += event.attachments.length;
    });
    parts.push({ part, records: records.length, file: read.file });
  }
  const snapshot: XArchiveSnapshot = {
    root: { path: root, identity: rootIdentity }, data: { path: dataPath, identity: dataIdentity },
    account: accountRead.file, identity, parts, media: media.byPost, mediaDirectory: media.directory,
    sha256: hasher.digest("hex"), total_posts: totalPosts,
    coverage: { posts: totalPosts, tweet_parts: parts.length, media_references: mediaReferences, ...STATIC_COVERAGE },
  };
  await assertSnapshotStable(snapshot);
  return snapshot;
}

async function assertPathIdentity({ path: pathname, identity: expected }: PathRef): Promise<void> {
  let current: BigIntStats;
  try { current = await lstat(pathname, { bigint: true }); } catch { throw archiveError("unavailable", CHANGED); }
  if (current.isSymbolicLink() || !sameIdentity(identityOf(current), expected)) throw archiveError("unavailable", CHANGED);
}
export async function readTweetPart(snapshot: XArchiveSnapshot, ordinal: number): Promise<unknown[]> {
  const descriptor = snapshot.parts[ordinal];
  if (descriptor === undefined) throw archiveError("parse_error", "cursor points outside the archive");
  await assertSnapshotStable(snapshot);
  const read = await readRegularFile(descriptor.file.path, MAX_PART_BYTES, descriptor.file.name);
  if (!sameIdentity(read.identity, descriptor.file.identity) || digest(read.bytes) !== descriptor.file.sha256) throw archiveError("unavailable", CHANGED);
  return parseYtd(decodeUtf8(read.bytes, descriptor.file.name), "tweets", descriptor.part);
}
export async function assertSnapshotStable(snapshot: XArchiveSnapshot): Promise<void> {
  await assertCanonicalRoot(snapshot.root.path, "unavailable", CHANGED, CHANGED);
  for (const ref of [snapshot.root, snapshot.data, snapshot.account, ...snapshot.parts.map((p) => p.file), ...(snapshot.mediaDirectory ? [snapshot.mediaDirectory] : [])]) {
    await assertPathIdentity(ref);
  }
  for (const entries of snapshot.media.values()) await assertMediaStable(entries);
}
export async function assertMediaStable(entries: readonly MediaEntry[]): Promise<void> { for (const entry of entries) await assertPathIdentity(entry); }
export function coverageDetail(c: XArchiveCoverage): string {
  return `posts=${c.posts}; parts=${c.tweet_parts}; media_refs=${c.media_references}; media_bytes=${c.media_bytes}; likes=${c.likes}; bookmarks=${c.bookmarks}; direct_messages=${c.direct_messages}; deletions=${c.deletions}; zip=${c.zip}`;
}
