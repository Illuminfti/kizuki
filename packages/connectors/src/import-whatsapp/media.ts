import { exportFolder, statFolderFile } from "../folder";
import type { ExportFolder } from "../folder";
import { utf8Bytes } from "../util";

export type MediaLookup = (filename: string) => Promise<{ byte_size: number } | null>;
export interface MediaRef { kind: "file" | "omitted"; filename: string | null; }

const IOS_ATTACHED = /^<[^<>:]{1,40}:\s*([^\s<>/\\]+\.[A-Za-z0-9]{1,5})>$/;
const ANDROID_ATTACHED = /^([^\s<>/\\]+\.[A-Za-z0-9]{1,5})\s\([^()]{1,40}\)$/;
const OMITTED_BRACKETED = /^<[^<>]{1,40}>$/;
const OMITTED_SUFFIXED = /^\S{1,20} omitted$/;
const LEADING_MARKS = /^[\u200e\u200f]+/;

export function detectMedia(text: string): MediaRef | null {
  const first = (text.split("\n")[0] ?? "").replace(LEADING_MARKS, "").trim();
  const attached = IOS_ATTACHED.exec(first) ?? ANDROID_ATTACHED.exec(first);
  if (attached !== null) return { kind: "file", filename: attached[1] ?? null };
  if (OMITTED_BRACKETED.test(first) || OMITTED_SUFFIXED.test(first)) return { kind: "omitted", filename: null };
  return null;
}

export function fsMediaLookup(mediaDir: string): MediaLookup {
  let folder: Promise<ExportFolder | null> | undefined;
  return async (filename) => {
    const beside = await (folder ??= exportFolder(mediaDir));
    return beside === null ? null : statFolderFile(beside, filename);
  };
}

export function mapMediaLookup(files: Readonly<Record<string, string>>): MediaLookup {
  return async (filename) => {
    const content = files[filename];
    return content === undefined ? null : { byte_size: utf8Bytes(content) };
  };
}
