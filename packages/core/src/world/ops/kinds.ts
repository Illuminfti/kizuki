import {
  DEFAULT_EXTRACTION_PROFILE,
  parseExtractionProfile,
  type ExtractionProfileName,
} from "../extraction-profile";

export type WorldKindPopulation =
  | "typed_extraction"
  | "extraction_off"
  | "supplied_subject"
  | "connector_metadata"
  | "propose"
  | "none";

export interface WorldKindEntry {
  readonly id: string;
  readonly population: WorldKindPopulation;
}

/**
 * The kinds this build can serve. A kind not listed here does not exist for
 * `describe`, so no agent is pointed at data nothing can produce.
 */
export const WORLD_KINDS: readonly WorldKindEntry[] = Object.freeze([
  { id: "concept", population: "typed_extraction" },
  { id: "situation", population: "typed_extraction" },
  { id: "question", population: "extraction_off" },
  { id: "skill", population: "extraction_off" },
  { id: "framework", population: "extraction_off" },
  { id: "procedure", population: "extraction_off" },
  { id: "outcome", population: "propose" },
  { id: "artifact_version", population: "connector_metadata" },
]);

const FRONTIER_WORLD_KINDS: readonly WorldKindEntry[] = Object.freeze([
  { id: "concept", population: "typed_extraction" },
  { id: "situation", population: "typed_extraction" },
  { id: "commitment", population: "typed_extraction" },
  { id: "decision", population: "typed_extraction" },
  { id: "person", population: "typed_extraction" },
  { id: "procedure", population: "typed_extraction" },
  { id: "question", population: "typed_extraction" },
  { id: "skill", population: "extraction_off" },
  { id: "framework", population: "extraction_off" },
  { id: "outcome", population: "propose" },
  { id: "artifact_version", population: "connector_metadata" },
]);

/**
 * Returns the kind population table for an extraction profile.
 * `"qualified"` returns the unchanged default `WORLD_KINDS` baseline.
 */
export function worldKindsForProfile(
  profile: ExtractionProfileName = DEFAULT_EXTRACTION_PROFILE,
): readonly WorldKindEntry[] {
  return parseExtractionProfile(profile) === "frontier"
    ? FRONTIER_WORLD_KINDS
    : WORLD_KINDS;
}

/** Shipped means the build has a way to fill the kind; dark means it has none turned on. */
export function worldKindState(
  population: WorldKindPopulation,
): "shipped" | "dark" {
  return population === "extraction_off" || population === "none"
    ? "dark"
    : "shipped";
}
