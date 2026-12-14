import type { CaptureEventInput } from "@kizuki/core";

/** Source record ids retained per subject before the oldest are dropped. */
export const MAX_PLAN_IDS = 10_000;

/** Tracks emitted source record ids per subject since the latest from-null sweep. */
export class PurgeIndex {
  readonly #bySubject = new Map<string, Set<string>>();
  readonly #truncated = new Set<string>();

  reset(): void {
    this.#bySubject.clear();
    this.#truncated.clear();
  }

  truncated(subject_id: string): boolean {
    return this.#truncated.has(subject_id);
  }

  record(event: CaptureEventInput): void {
    for (const { subject_id } of event.subjects) {
      let ids = this.#bySubject.get(subject_id);
      if (ids === undefined) {
        ids = new Set();
        this.#bySubject.set(subject_id, ids);
      }
      ids.delete(event.source_record_id);
      ids.add(event.source_record_id);
      // Retain newest ids and record truncation so purge plans stay honest.
      for (const oldest of ids) {
        if (ids.size <= MAX_PLAN_IDS) break;
        ids.delete(oldest);
        this.#truncated.add(subject_id);
      }
    }
  }

  forSubject(subject_id: string): string[] {
    const ids = this.#bySubject.get(subject_id);
    return ids === undefined ? [] : [...ids].sort();
  }
}
