import { registryIdentity, withRegistrySnapshot } from "./registry-reader";
export { registryIdentity } from "./registry-reader";
import {
  ExperienceBank, HARNESS_EXPERIMENT_DOMAIN,
  type ExperienceSearchHit, type SearchExperiencesInput,
} from "./experience";
import type { EvidenceCheck } from "./evidence";
import { fuseHybridRecall, type System2EvidenceHit } from "./hybrid";

export function withReadOnlyBank<T>(path: string, read: (bank: ExperienceBank) => T): T {
  return withRegistrySnapshot(path, db => read(new ExperienceBank({ db })));
}

/** Only explicitly injected or in-memory banks outlive a read. */
function readHits(
  source: string | ExperienceBank,
  read: (bank: ExperienceBank) => ExperienceSearchHit[],
): ExperienceSearchHit[] {
  if (typeof source !== "string") return read(source);
  if (source === ":memory:" || source === "" || registryIdentity(source) === null) return [];
  return withReadOnlyBank(source, read);
}

export function searchExperienceRegistry(
  source: string | ExperienceBank, input: SearchExperiencesInput, allow?: EvidenceCheck,
): ExperienceSearchHit[] {
  return readHits(source, (bank) => {
    const hits = bank.searchExperiences(allow === undefined ? input : { ...input, allowEvidence:allow });
    return allow === undefined ? hits : hits.filter(hit => allow(hit.experience));
  });
}

/** Rank, expand and retain the traces from one admitted snapshot. A read
 * checks live citations without invoking the engine's purge or synthesis. */
export function recallExperiments(
  source: string | ExperienceBank,
  input: Pick<SearchExperiencesInput, "query" | "scopeKey" | "sensitivityCeiling"> & {
    system2Hits: readonly System2EvidenceHit[];
    limit: number;
    rrfK: number;
    allow: EvidenceCheck;
  },
) {
  const { query, scopeKey, sensitivityCeiling, system2Hits, limit, rrfK, allow } = input;
  const filters = {
    domain: HARNESS_EXPERIMENT_DOMAIN, sensitivityCeiling,
    ...(scopeKey === undefined ? {} : { scopeKey }),
  };
  const experienceHits = readHits(source, (bank) => {
    const hits = searchExperienceRegistry(bank, { ...filters, query, limit, rrfK }, allow);
    return bank.spreadActivation({ ...filters, hits, allowEvidence:allow }).filter(hit => allow(hit.experience));
  });
  const result = fuseHybridRecall({ system2Hits, experienceHits, sensitivityCeiling, limit, rrfK });
  const traces = new Map(experienceHits.map(hit => [hit.experience.id, hit.trace]));
  return { result, traces };
}
