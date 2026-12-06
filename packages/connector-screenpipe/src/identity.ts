import type { Database } from "bun:sqlite";
import { requireRowId } from "./read";

export interface DatabaseIdentity {
  path: string;
  fingerprint: string;
  max_frame_id: number;
  max_transcription_id: number;
}

export function inspectIdentity(db: Database, resolvedPath: string): DatabaseIdentity {
  return {
    path: resolvedPath,
    fingerprint: schemaFingerprint(db),
    max_frame_id: tableMaxId(db, "frames"),
    max_transcription_id: tableMaxId(db, "audio_transcriptions"),
  };
}

export function schemaFingerprint(db: Database): string {
  const first = db
    .query<{ version: unknown; installed_on: unknown }, []>(
      "SELECT version, installed_on FROM _sqlx_migrations WHERE success = 1 ORDER BY version LIMIT 1",
    )
    .get();
  const payload = first == null ? "none" : `${String(first.version)}\0${String(first.installed_on)}`;
  return new Bun.CryptoHasher("sha256").update(payload).digest("hex");
}

export function tableMaxId(db: Database, table: "frames" | "audio_transcriptions"): number {
  const row = db.query<{ id: unknown }, []>(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get();
  return requireRowId(row?.id, true);
}
