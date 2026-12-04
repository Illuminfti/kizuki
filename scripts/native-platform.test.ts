import { expect, test, setDefaultTimeout } from "bun:test";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { launchdLabel, renderLaunchdPlist, SERVICE_RESTART_SECONDS } from "../packages/core/src/serve/units";
import { DEFAULT_SERVE_CONFIG } from "../packages/core/src/serve/types";

// These tests spawn real processes; bound them for a loaded host.
setDefaultTimeout(30_000);

interface InodeIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

const isNonRootPosix =
  typeof process.getuid === "function" &&
  process.getuid() !== 0 &&
  (typeof process.geteuid !== "function" || process.geteuid() !== 0);

function inodeOf(stat: { readonly dev: bigint; readonly ino: bigint }): InodeIdentity {
  return { dev: stat.dev, ino: stat.ino };
}

function modeOf(stat: { readonly mode: bigint }): number {
  return Number(stat.mode & 0o777n);
}

function withTempDir(prefix: string, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectErrno(action: () => unknown, allowedCodes: readonly string[]): string {
  try {
    action();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    expect(typeof code).toBe("string");
    expect(allowedCodes).toContain(code as string);
    return code as string;
  }
  throw new Error(`expected syscall failure (${allowedCodes.join(" | ")})`);
}

function readFdUtf8(fd: number): string {
  const chunks: Buffer[] = [];
  let position = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(256);
    const bytesRead = readSync(fd, chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return Buffer.concat(chunks).toString("utf8");
}

test("native host preserves private modes, atomic replacement, and directory fsync with spaces", () => {
  const root = mkdtempSync(join(tmpdir(), "native filesystem "));
  try {
    const pending = join(root, "pending"), target = join(root, "target");
    writeFileSync(pending, "new synthetic state", { mode: 0o600 });
    const fd = openSync(pending, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    writeFileSync(target, "old synthetic state", { mode: 0o600 }); renameSync(pending, target);
    const directory = openSync(root, "r"); try { fsyncSync(directory); } finally { closeSync(directory); }
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readFileSync(target, "utf8")).toBe("new synthetic state");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("atomic rename over a relative symlink to a file replaces the entry without mutating the referent", () => {
  withTempDir("native symlink file ", (root) => {
    const referent = join(root, "referent file.txt");
    const target = join(root, "target link");
    const pending = join(root, "pending state.tmp");

    writeFileSync(referent, "referent original bytes", { mode: 0o640 });
    chmodSync(referent, 0o640);
    const referentBefore = lstatSync(referent, { bigint: true });

    symlinkSync("referent file.txt", target);
    expect(lstatSync(target, { bigint: true }).isSymbolicLink()).toBe(true);
    expect(readlinkSync(target)).toBe("referent file.txt");
    expect(inodeOf(statSync(target, { bigint: true }))).toEqual(inodeOf(referentBefore));

    writeFileSync(pending, "atomic replacement bytes", { mode: 0o600 });
    const pendingBefore = lstatSync(pending, { bigint: true });
    expect(pendingBefore.isFile()).toBe(true);
    expect(modeOf(pendingBefore)).toBe(0o600);

    renameSync(pending, target);

    expectErrno(() => lstatSync(pending), ["ENOENT"]);

    const targetAfter = lstatSync(target, { bigint: true });
    expect(targetAfter.isSymbolicLink()).toBe(false);
    expect(targetAfter.isFile()).toBe(true);
    expect(inodeOf(targetAfter)).toEqual(inodeOf(pendingBefore));
    expect(targetAfter.ino).not.toBe(referentBefore.ino);
    expect(modeOf(targetAfter)).toBe(0o600);
    expect(targetAfter.nlink).toBe(1n);
    expect(readFileSync(target, "utf8")).toBe("atomic replacement bytes");

    const referentAfter = lstatSync(referent, { bigint: true });
    expect(referentAfter.isFile()).toBe(true);
    expect(inodeOf(referentAfter)).toEqual(inodeOf(referentBefore));
    expect(modeOf(referentAfter)).toBe(0o640);
    expect(referentAfter.nlink).toBe(1n);
    expect(readFileSync(referent, "utf8")).toBe("referent original bytes");
  });
});

test("atomic rename over a symlink to a populated directory replaces only the symlink", () => {
  withTempDir("native symlink dir ", (root) => {
    const referentDir = join(root, "populated dir");
    const childPrivate = join(referentDir, "private child.txt");
    const childShared = join(referentDir, "shared child.txt");
    const dirLink = join(root, "dir link");
    const pending = join(root, "replacement file.tmp");

    mkdirSync(referentDir, { mode: 0o700 });
    chmodSync(referentDir, 0o700);
    writeFileSync(childPrivate, "private child bytes", { mode: 0o600 });
    writeFileSync(childShared, "shared child bytes", { mode: 0o640 });
    chmodSync(childShared, 0o640);

    const dirBefore = lstatSync(referentDir, { bigint: true });
    const childPrivateBefore = lstatSync(childPrivate, { bigint: true });
    const childSharedBefore = lstatSync(childShared, { bigint: true });

    symlinkSync("populated dir", dirLink);
    expect(lstatSync(dirLink, { bigint: true }).isSymbolicLink()).toBe(true);
    expect(statSync(dirLink, { bigint: true }).isDirectory()).toBe(true);
    expect(inodeOf(statSync(dirLink, { bigint: true }))).toEqual(inodeOf(dirBefore));

    writeFileSync(pending, "regular file replacing dir symlink", { mode: 0o600 });
    const pendingBefore = lstatSync(pending, { bigint: true });

    renameSync(pending, dirLink);

    expectErrno(() => lstatSync(pending), ["ENOENT"]);

    const linkAfter = lstatSync(dirLink, { bigint: true });
    expect(linkAfter.isSymbolicLink()).toBe(false);
    expect(linkAfter.isFile()).toBe(true);
    expect(inodeOf(linkAfter)).toEqual(inodeOf(pendingBefore));
    expect(modeOf(linkAfter)).toBe(0o600);
    expect(linkAfter.nlink).toBe(1n);
    expect(readFileSync(dirLink, "utf8")).toBe("regular file replacing dir symlink");

    const dirAfter = lstatSync(referentDir, { bigint: true });
    expect(dirAfter.isDirectory()).toBe(true);
    expect(inodeOf(dirAfter)).toEqual(inodeOf(dirBefore));
    expect(modeOf(dirAfter)).toBe(0o700);
    expect(readdirSync(referentDir).sort()).toEqual(["private child.txt", "shared child.txt"]);

    const childPrivateAfter = lstatSync(childPrivate, { bigint: true });
    expect(inodeOf(childPrivateAfter)).toEqual(inodeOf(childPrivateBefore));
    expect(modeOf(childPrivateAfter)).toBe(0o600);
    expect(childPrivateAfter.nlink).toBe(1n);
    expect(readFileSync(childPrivate, "utf8")).toBe("private child bytes");

    const childSharedAfter = lstatSync(childShared, { bigint: true });
    expect(inodeOf(childSharedAfter)).toEqual(inodeOf(childSharedBefore));
    expect(modeOf(childSharedAfter)).toBe(0o640);
    expect(childSharedAfter.nlink).toBe(1n);
    expect(readFileSync(childShared, "utf8")).toBe("shared child bytes");
  });
});

test("renaming relative vs absolute symlinks across sibling subdirectories preserves link identity and resolution semantics", () => {
  withTempDir("native symlink move ", (root) => {
    const dirA = join(root, "sibling alpha");
    const dirB = join(root, "sibling beta");
    mkdirSync(dirA, { mode: 0o700 });
    mkdirSync(dirB, { mode: 0o700 });

    const fileA = join(dirA, "shared name.txt");
    const fileB = join(dirB, "shared name.txt");
    const onlyA = join(dirA, "alpha only.txt");
    const absTarget = join(dirA, "absolute anchor.txt");

    writeFileSync(fileA, "alpha target", { mode: 0o600 });
    writeFileSync(fileB, "beta target", { mode: 0o600 });
    writeFileSync(onlyA, "alpha exclusive", { mode: 0o600 });
    writeFileSync(absTarget, "pinned absolute target", { mode: 0o600 });

    const fileAStat = lstatSync(fileA, { bigint: true });
    const fileBStat = lstatSync(fileB, { bigint: true });
    const absTargetStat = lstatSync(absTarget, { bigint: true });

    const relA = join(dirA, "relative link");
    const relB = join(dirB, "relative link");
    symlinkSync("shared name.txt", relA);
    const relBefore = lstatSync(relA, { bigint: true });
    expect(relBefore.isSymbolicLink()).toBe(true);
    expect(readlinkSync(relA)).toBe("shared name.txt");
    expect(inodeOf(statSync(relA, { bigint: true }))).toEqual(inodeOf(fileAStat));
    expect(readFileSync(relA, "utf8")).toBe("alpha target");

    renameSync(relA, relB);

    expectErrno(() => lstatSync(relA), ["ENOENT"]);
    const relAfter = lstatSync(relB, { bigint: true });
    expect(relAfter.isSymbolicLink()).toBe(true);
    expect(inodeOf(relAfter)).toEqual(inodeOf(relBefore));
    expect(readlinkSync(relB)).toBe("shared name.txt");
    expect(inodeOf(statSync(relB, { bigint: true }))).toEqual(inodeOf(fileBStat));
    expect(realpathSync(relB)).toBe(realpathSync(fileB));
    expect(readFileSync(relB, "utf8")).toBe("beta target");

    const danglingA = join(dirA, "alpha only link");
    const danglingB = join(dirB, "alpha only link");
    symlinkSync("alpha only.txt", danglingA);
    const danglingBefore = lstatSync(danglingA, { bigint: true });
    expect(readFileSync(danglingA, "utf8")).toBe("alpha exclusive");

    renameSync(danglingA, danglingB);

    expectErrno(() => lstatSync(danglingA), ["ENOENT"]);
    const danglingAfter = lstatSync(danglingB, { bigint: true });
    expect(danglingAfter.isSymbolicLink()).toBe(true);
    expect(inodeOf(danglingAfter)).toEqual(inodeOf(danglingBefore));
    expect(readlinkSync(danglingB)).toBe("alpha only.txt");
    expectErrno(() => statSync(danglingB), ["ENOENT"]);

    const absA = join(dirA, "absolute link");
    const absB = join(dirB, "absolute link");
    symlinkSync(absTarget, absA);
    const absBefore = lstatSync(absA, { bigint: true });
    expect(absBefore.isSymbolicLink()).toBe(true);
    expect(readlinkSync(absA)).toBe(absTarget);
    expect(inodeOf(statSync(absA, { bigint: true }))).toEqual(inodeOf(absTargetStat));

    renameSync(absA, absB);

    expectErrno(() => lstatSync(absA), ["ENOENT"]);
    const absAfter = lstatSync(absB, { bigint: true });
    expect(absAfter.isSymbolicLink()).toBe(true);
    expect(inodeOf(absAfter)).toEqual(inodeOf(absBefore));
    expect(readlinkSync(absB)).toBe(absTarget);
    expect(inodeOf(statSync(absB, { bigint: true }))).toEqual(inodeOf(absTargetStat));
    expect(realpathSync(absB)).toBe(realpathSync(absTarget));
    expect(readFileSync(absB, "utf8")).toBe("pinned absolute target");
  });
});

test("open file and directory descriptors retain inode semantics across atomic rename", () => {
  withTempDir("native open descriptors ", (root) => {
    const target = join(root, "live state.txt");
    const pending = join(root, "pending state.tmp");

    writeFileSync(target, "old descriptor bytes", { mode: 0o640 });
    chmodSync(target, 0o640);

    const oldFd = openSync(target, "r");
    try {
      const oldBefore = fstatSync(oldFd, { bigint: true });
      expect(modeOf(oldBefore)).toBe(0o640);

      writeFileSync(pending, "fresh private bytes", { mode: 0o600 });
      const pendingBefore = lstatSync(pending, { bigint: true });
      expect(pendingBefore.ino).not.toBe(oldBefore.ino);

      renameSync(pending, target);

      const oldAfter = fstatSync(oldFd, { bigint: true });
      expect(inodeOf(oldAfter)).toEqual(inodeOf(oldBefore));
      expect(modeOf(oldAfter)).toBe(0o640);
      expect(oldAfter.nlink).toBe(0n);
      expect(readFdUtf8(oldFd)).toBe("old descriptor bytes");

      const newFd = openSync(target, "r");
      try {
        const newStat = fstatSync(newFd, { bigint: true });
        expect(inodeOf(newStat)).toEqual(inodeOf(pendingBefore));
        expect(newStat.ino).not.toBe(oldBefore.ino);
        expect(modeOf(newStat)).toBe(0o600);
        expect(newStat.nlink).toBe(1n);
        expect(readFdUtf8(newFd)).toBe("fresh private bytes");
      } finally {
        closeSync(newFd);
      }
    } finally {
      closeSync(oldFd);
    }

    const dirOld = join(root, "staging dir");
    const dirNew = join(root, "published dir");
    mkdirSync(dirOld, { mode: 0o700 });
    chmodSync(dirOld, 0o700);
    writeFileSync(join(dirOld, "entry.txt"), "directory child payload", { mode: 0o600 });

    const dirFd = openSync(dirOld, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const dirBefore = fstatSync(dirFd, { bigint: true });
      expect(dirBefore.isDirectory()).toBe(true);

      renameSync(dirOld, dirNew);

      expectErrno(() => lstatSync(dirOld), ["ENOENT"]);
      const dirAfterFd = fstatSync(dirFd, { bigint: true });
      expect(dirAfterFd.isDirectory()).toBe(true);
      expect(inodeOf(dirAfterFd)).toEqual(inodeOf(dirBefore));
      expect(modeOf(dirAfterFd)).toBe(0o700);

      const dirAfterPath = lstatSync(dirNew, { bigint: true });
      expect(inodeOf(dirAfterPath)).toEqual(inodeOf(dirBefore));
      expect(() => fsyncSync(dirFd)).not.toThrow();
      expect(readFileSync(join(dirNew, "entry.txt"), "utf8")).toBe("directory child payload");
    } finally {
      closeSync(dirFd);
    }
  });
});

test("exclusive create fails with EEXIST against existing files, live symlinks, and dangling symlinks", () => {
  withTempDir("native exclusive create ", (root) => {
    const exclusiveFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

    const existing = join(root, "private existing.txt");
    writeFileSync(existing, "original private content", { mode: 0o600 });
    const existingBefore = lstatSync(existing, { bigint: true });

    expectErrno(() => openSync(existing, exclusiveFlags, 0o600), ["EEXIST"]);
    expectErrno(() => writeFileSync(existing, "truncated", { flag: "wx", mode: 0o600 }), ["EEXIST"]);

    const existingAfter = lstatSync(existing, { bigint: true });
    expect(inodeOf(existingAfter)).toEqual(inodeOf(existingBefore));
    expect(modeOf(existingAfter)).toBe(0o600);
    expect(existingAfter.size).toBe(existingBefore.size);
    expect(readFileSync(existing, "utf8")).toBe("original private content");

    const liveReferent = join(root, "live referent.txt");
    const liveLink = join(root, "live symlink");
    writeFileSync(liveReferent, "live referent content", { mode: 0o600 });
    const liveReferentBefore = lstatSync(liveReferent, { bigint: true });
    symlinkSync("live referent.txt", liveLink);
    const liveLinkBefore = lstatSync(liveLink, { bigint: true });

    expectErrno(() => openSync(liveLink, exclusiveFlags, 0o600), ["EEXIST"]);
    expectErrno(() => writeFileSync(liveLink, "clobbered via link", { flag: "wx", mode: 0o600 }), ["EEXIST"]);

    const liveLinkAfter = lstatSync(liveLink, { bigint: true });
    expect(liveLinkAfter.isSymbolicLink()).toBe(true);
    expect(inodeOf(liveLinkAfter)).toEqual(inodeOf(liveLinkBefore));
    expect(readlinkSync(liveLink)).toBe("live referent.txt");

    const liveReferentAfter = lstatSync(liveReferent, { bigint: true });
    expect(inodeOf(liveReferentAfter)).toEqual(inodeOf(liveReferentBefore));
    expect(modeOf(liveReferentAfter)).toBe(0o600);
    expect(liveReferentAfter.size).toBe(liveReferentBefore.size);
    expect(readFileSync(liveReferent, "utf8")).toBe("live referent content");

    const missingReferent = join(root, "absent referent.txt");
    const danglingLink = join(root, "dangling symlink");
    symlinkSync("absent referent.txt", danglingLink);
    const danglingBefore = lstatSync(danglingLink, { bigint: true });

    expectErrno(() => openSync(danglingLink, exclusiveFlags, 0o600), ["EEXIST"]);
    expectErrno(() => writeFileSync(danglingLink, "must not materialize", { flag: "wx", mode: 0o600 }), ["EEXIST"]);

    const danglingAfter = lstatSync(danglingLink, { bigint: true });
    expect(danglingAfter.isSymbolicLink()).toBe(true);
    expect(inodeOf(danglingAfter)).toEqual(inodeOf(danglingBefore));
    expect(readlinkSync(danglingLink)).toBe("absent referent.txt");
    expectErrno(() => lstatSync(missingReferent), ["ENOENT"]);

    const fresh = join(root, "fresh exclusive.txt");
    writeFileSync(fresh, "created exclusively", { flag: "wx", mode: 0o600 });
    expect(modeOf(lstatSync(fresh, { bigint: true }))).toBe(0o600);
    expect(readFileSync(fresh, "utf8")).toBe("created exclusively");
  });
});

test("hard-link atomic replacement decrements alias nlink and same-inode self-rename is a safe no-op", () => {
  withTempDir("native hardlink rename ", (root) => {
    const primary = join(root, "primary state.txt");
    const alias = join(root, "alias state.txt");
    const replacement = join(root, "replacement state.tmp");

    writeFileSync(primary, "original hardlinked state", { mode: 0o640 });
    chmodSync(primary, 0o640);
    linkSync(primary, alias);

    const primaryBefore = lstatSync(primary, { bigint: true });
    const aliasBefore = lstatSync(alias, { bigint: true });
    expect(inodeOf(primaryBefore)).toEqual(inodeOf(aliasBefore));
    expect(primaryBefore.nlink).toBe(2n);
    expect(aliasBefore.nlink).toBe(2n);

    renameSync(primary, alias);
    const primaryAfterAliasNoop = lstatSync(primary, { bigint: true });
    const aliasAfterAliasNoop = lstatSync(alias, { bigint: true });
    expect(inodeOf(primaryAfterAliasNoop)).toEqual(inodeOf(primaryBefore));
    expect(inodeOf(aliasAfterAliasNoop)).toEqual(inodeOf(aliasBefore));
    expect(primaryAfterAliasNoop.nlink).toBe(2n);
    expect(aliasAfterAliasNoop.nlink).toBe(2n);
    expect(readFileSync(primary, "utf8")).toBe("original hardlinked state");
    expect(readFileSync(alias, "utf8")).toBe("original hardlinked state");

    writeFileSync(replacement, "published private state", { mode: 0o600 });
    const replacementBefore = lstatSync(replacement, { bigint: true });
    expect(replacementBefore.ino).not.toBe(primaryBefore.ino);

    renameSync(replacement, primary);

    expectErrno(() => lstatSync(replacement), ["ENOENT"]);

    const primaryAfter = lstatSync(primary, { bigint: true });
    expect(inodeOf(primaryAfter)).toEqual(inodeOf(replacementBefore));
    expect(primaryAfter.ino).not.toBe(aliasBefore.ino);
    expect(modeOf(primaryAfter)).toBe(0o600);
    expect(primaryAfter.nlink).toBe(1n);
    expect(readFileSync(primary, "utf8")).toBe("published private state");

    const aliasAfter = lstatSync(alias, { bigint: true });
    expect(inodeOf(aliasAfter)).toEqual(inodeOf(aliasBefore));
    expect(modeOf(aliasAfter)).toBe(0o640);
    expect(aliasAfter.nlink).toBe(1n);
    expect(readFileSync(alias, "utf8")).toBe("original hardlinked state");

    renameSync(primary, primary);
    const selfAfter = lstatSync(primary, { bigint: true });
    expect(inodeOf(selfAfter)).toEqual(inodeOf(primaryAfter));
    expect(modeOf(selfAfter)).toBe(0o600);
    expect(selfAfter.nlink).toBe(1n);
    expect(readFileSync(primary, "utf8")).toBe("published private state");
  });
});

test("rename refusals preserve source and destination entries across POSIX error cases", () => {
  withTempDir("native rename refusals ", (root) => {
    const srcFile = join(root, "source file.txt");
    const destFile = join(root, "destination file.txt");
    const emptyDir = join(root, "empty dir");
    const populatedDirA = join(root, "populated alpha");
    const populatedDirB = join(root, "populated beta");
    const ancestorDir = join(root, "ancestor dir");
    const nestedDir = join(ancestorDir, "nested child");

    writeFileSync(srcFile, "source file bytes", { mode: 0o600 });
    writeFileSync(destFile, "destination file bytes", { mode: 0o640 });
    chmodSync(destFile, 0o640);

    mkdirSync(emptyDir, { mode: 0o700 });
    chmodSync(emptyDir, 0o700);

    mkdirSync(populatedDirA, { mode: 0o700 });
    chmodSync(populatedDirA, 0o700);
    const childA = join(populatedDirA, "alpha child.txt");
    writeFileSync(childA, "alpha child bytes", { mode: 0o600 });

    mkdirSync(populatedDirB, { mode: 0o700 });
    chmodSync(populatedDirB, 0o700);
    const childB = join(populatedDirB, "beta child.txt");
    writeFileSync(childB, "beta child bytes", { mode: 0o600 });

    mkdirSync(nestedDir, { recursive: true, mode: 0o700 });
    chmodSync(ancestorDir, 0o700);
    chmodSync(nestedDir, 0o700);
    const nestedLeaf = join(nestedDir, "leaf.txt");
    writeFileSync(nestedLeaf, "nested leaf bytes", { mode: 0o600 });

    const srcFileBefore = lstatSync(srcFile, { bigint: true });
    const destFileBefore = lstatSync(destFile, { bigint: true });
    const emptyDirBefore = lstatSync(emptyDir, { bigint: true });
    const populatedABefore = lstatSync(populatedDirA, { bigint: true });
    const childABefore = lstatSync(childA, { bigint: true });
    const populatedBBefore = lstatSync(populatedDirB, { bigint: true });
    const childBBefore = lstatSync(childB, { bigint: true });
    const ancestorBefore = lstatSync(ancestorDir, { bigint: true });
    const nestedBefore = lstatSync(nestedDir, { bigint: true });
    const nestedLeafBefore = lstatSync(nestedLeaf, { bigint: true });

    expectErrno(() => renameSync(srcFile, emptyDir), ["EISDIR"]);
    expect(inodeOf(lstatSync(srcFile, { bigint: true }))).toEqual(inodeOf(srcFileBefore));
    expect(readFileSync(srcFile, "utf8")).toBe("source file bytes");
    expect(inodeOf(lstatSync(emptyDir, { bigint: true }))).toEqual(inodeOf(emptyDirBefore));
    expect(readdirSync(emptyDir)).toEqual([]);

    expectErrno(() => renameSync(srcFile, populatedDirB), ["EISDIR"]);
    expect(inodeOf(lstatSync(srcFile, { bigint: true }))).toEqual(inodeOf(srcFileBefore));
    expect(inodeOf(lstatSync(populatedDirB, { bigint: true }))).toEqual(inodeOf(populatedBBefore));
    expect(inodeOf(lstatSync(childB, { bigint: true }))).toEqual(inodeOf(childBBefore));
    expect(readFileSync(childB, "utf8")).toBe("beta child bytes");

    expectErrno(() => renameSync(populatedDirA, populatedDirB), ["EEXIST", "ENOTEMPTY"]);
    expect(inodeOf(lstatSync(populatedDirA, { bigint: true }))).toEqual(inodeOf(populatedABefore));
    expect(inodeOf(lstatSync(childA, { bigint: true }))).toEqual(inodeOf(childABefore));
    expect(readFileSync(childA, "utf8")).toBe("alpha child bytes");
    expect(inodeOf(lstatSync(populatedDirB, { bigint: true }))).toEqual(inodeOf(populatedBBefore));
    expect(inodeOf(lstatSync(childB, { bigint: true }))).toEqual(inodeOf(childBBefore));
    expect(readFileSync(childB, "utf8")).toBe("beta child bytes");

    expectErrno(() => renameSync(populatedDirA, destFile), ["ENOTDIR"]);
    expect(inodeOf(lstatSync(populatedDirA, { bigint: true }))).toEqual(inodeOf(populatedABefore));
    expect(inodeOf(lstatSync(childA, { bigint: true }))).toEqual(inodeOf(childABefore));
    expect(inodeOf(lstatSync(destFile, { bigint: true }))).toEqual(inodeOf(destFileBefore));
    expect(modeOf(lstatSync(destFile, { bigint: true }))).toBe(0o640);
    expect(readFileSync(destFile, "utf8")).toBe("destination file bytes");

    expectErrno(() => renameSync(ancestorDir, join(ancestorDir, "moved self")), ["EINVAL"]);
    expectErrno(() => renameSync(ancestorDir, join(nestedDir, "moved deeper")), ["EINVAL"]);
    expect(inodeOf(lstatSync(ancestorDir, { bigint: true }))).toEqual(inodeOf(ancestorBefore));
    expect(inodeOf(lstatSync(nestedDir, { bigint: true }))).toEqual(inodeOf(nestedBefore));
    expect(inodeOf(lstatSync(nestedLeaf, { bigint: true }))).toEqual(inodeOf(nestedLeafBefore));
    expect(readFileSync(nestedLeaf, "utf8")).toBe("nested leaf bytes");
    expectErrno(() => lstatSync(join(ancestorDir, "moved self")), ["ENOENT"]);
    expectErrno(() => lstatSync(join(nestedDir, "moved deeper")), ["ENOENT"]);

    expectErrno(() => renameSync(join(root, "missing source.txt"), destFile), ["ENOENT"]);
    expect(inodeOf(lstatSync(destFile, { bigint: true }))).toEqual(inodeOf(destFileBefore));
    expect(readFileSync(destFile, "utf8")).toBe("destination file bytes");

    expectErrno(() => renameSync(srcFile, join(root, "missing parent", "target.txt")), ["ENOENT"]);
    expect(inodeOf(lstatSync(srcFile, { bigint: true }))).toEqual(inodeOf(srcFileBefore));
    expect(readFileSync(srcFile, "utf8")).toBe("source file bytes");
    expectErrno(() => lstatSync(join(root, "missing parent")), ["ENOENT"]);
  });
});

test.if(isNonRootPosix)("rename and exclusive create fail with EACCES on a 0o500 directory while preserving entries", () => {
  withTempDir("native permission denial ", (root) => {
    const lockedDir = join(root, "readonly dir");
    const insideFile = join(lockedDir, "inside state.txt");
    const outsideFile = join(root, "outside state.txt");

    mkdirSync(lockedDir, { mode: 0o700 });
    writeFileSync(insideFile, "locked inside bytes", { mode: 0o600 });
    writeFileSync(outsideFile, "outside source bytes", { mode: 0o600 });

    const insideBefore = lstatSync(insideFile, { bigint: true });
    const outsideBefore = lstatSync(outsideFile, { bigint: true });

    chmodSync(lockedDir, 0o500);
    try {
      expect(modeOf(lstatSync(lockedDir, { bigint: true }))).toBe(0o500);

      expectErrno(() => renameSync(outsideFile, join(lockedDir, "new target.txt")), ["EACCES"]);
      expectErrno(() => renameSync(outsideFile, insideFile), ["EACCES"]);
      expectErrno(() => renameSync(insideFile, join(root, "escaped.txt")), ["EACCES"]);
      expectErrno(
        () => openSync(join(lockedDir, "created.txt"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600),
        ["EACCES"],
      );

      const outsideAfter = lstatSync(outsideFile, { bigint: true });
      expect(inodeOf(outsideAfter)).toEqual(inodeOf(outsideBefore));
      expect(modeOf(outsideAfter)).toBe(0o600);
      expect(readFileSync(outsideFile, "utf8")).toBe("outside source bytes");

      const insideAfter = lstatSync(insideFile, { bigint: true });
      expect(inodeOf(insideAfter)).toEqual(inodeOf(insideBefore));
      expect(modeOf(insideAfter)).toBe(0o600);
      expect(readFileSync(insideFile, "utf8")).toBe("locked inside bytes");

      expect(readdirSync(lockedDir)).toEqual(["inside state.txt"]);
      expectErrno(() => lstatSync(join(root, "escaped.txt")), ["ENOENT"]);
    } finally {
      chmodSync(lockedDir, 0o700);
    }
  });
});

test.if(process.platform === "darwin")("native plutil validates launchd rendering without loading a service", () => {
  const root = mkdtempSync(join(tmpdir(), "native launchd "));
  try {
    const path = join(root, "synthetic.plist");
    writeFileSync(path, renderLaunchdPlist({ vaultPath: join(root, "vault"), vaultId: "synthetic", execStart: [join(root, "kizuki"), "serve", "--vault", join(root, "vault")], config: DEFAULT_SERVE_CONFIG }), { mode: 0o600 });
    const result = Bun.spawnSync(["/usr/bin/plutil", "-lint", path], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.if(process.platform === "darwin")("native plutil JSON round-trip preserves launchd paths with spaces and XML metacharacters", () => {
  withTempDir("native launchd roundtrip ", (root) => {
    const vaultId = "synthetic_roundtrip-1";
    const vaultPath = join(root, 'vault & <meta> \'single\' "double" dir');
    const execStart = [
      join(root, 'bin & <exec> \'arg\' "quoted"', "kizuki"),
      "serve",
      "--vault",
      vaultPath,
    ];
    const plistPath = join(root, "synthetic roundtrip.plist");
    const plist = renderLaunchdPlist({
      vaultPath,
      vaultId,
      execStart,
      config: DEFAULT_SERVE_CONFIG,
    });
    writeFileSync(plistPath, plist, { mode: 0o600 });

    const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", plistPath], { stdout: "pipe", stderr: "pipe" });
    expect(lint.exitCode, lint.stderr.toString("utf8")).toBe(0);

    const converted = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", plistPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(converted.exitCode, converted.stderr.toString("utf8")).toBe(0);

    const parsed = JSON.parse(converted.stdout.toString("utf8")) as {
      Label: string;
      ProgramArguments: string[];
      WorkingDirectory: string;
      Umask: number;
      RunAtLoad: boolean;
      KeepAlive: boolean;
      ThrottleInterval: number;
      Nice: number;
    };
    expect(parsed.Label).toBe(launchdLabel(vaultId));
    expect(parsed.ProgramArguments).toEqual(execStart);
    expect(parsed.WorkingDirectory).toBe(vaultPath);
    expect(parsed.Umask).toBe(0o077);
    expect(parsed.RunAtLoad).toBe(true);
    expect(parsed.KeepAlive).toBe(true);
    expect(parsed.ThrottleInterval).toBe(SERVICE_RESTART_SECONDS);
    expect(parsed.Nice).toBe(DEFAULT_SERVE_CONFIG.nice);
  });
});
