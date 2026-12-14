import { createWorldRegistry, type WorldRegistry, type WorldVocabularyModule } from "../contracts/world-kinds";
import { SITUATION_V2_VOCABULARY } from "../contracts/world-vocab/situation-v2";
import {
  WORLD_REGISTRY,
  WORLD_VOCABULARY_MODULES,
  activeWorldRegistry,
} from "../contracts/world-vocabulary";
import { canonicalJson, sha256Hex } from "../util/hash";

/**
 * Supported world-model extraction profiles.
 * - `qualified`: default baseline offering `concept` and `situation` (plus `learning.*`).
 * - `frontier`: explicit opt-in unlocking the full frontier world-model vocabulary
 *   (`concept`, `situation`, `commitment`, `decision`, `person`, `procedure`, `question`)
 *   along with Situation v2 link predicates (`situation.has_commitment`, `situation.has_decision`,
 *   and dependency edges) while keeping all grounding, sensitivity, and grant checks intact.
 */
export const EXTRACTION_PROFILES = Object.freeze(["qualified", "frontier"] as const);
export type ExtractionProfileName = (typeof EXTRACTION_PROFILES)[number];

export const DEFAULT_EXTRACTION_PROFILE: ExtractionProfileName = "qualified";
export const EXTRACTION_PROFILE_ENV = "KIZUKI_EXTRACTION_PROFILE" as const;

export const QUALIFIED_EXTRACTION_KINDS = Object.freeze(["concept", "situation"] as const);
export const FRONTIER_EXTRACTION_KINDS = Object.freeze([
  "concept",
  "situation",
  "commitment",
  "decision",
  "person",
  "procedure",
  "question",
] as const);

export interface ExtractionProfileSpec {
  readonly id: ExtractionProfileName;
  readonly description: string;
  readonly offeredKinds: readonly string[];
  readonly includeSituationV2Links: boolean;
}

export const EXTRACTION_PROFILE_SPECS: Readonly<Record<ExtractionProfileName, ExtractionProfileSpec>> = Object.freeze({
  qualified: Object.freeze({
    id: "qualified",
    description: "Default qualified baseline offering Concept and Situation typed extraction.",
    offeredKinds: QUALIFIED_EXTRACTION_KINDS,
    includeSituationV2Links: false,
  }),
  frontier: Object.freeze({
    id: "frontier",
    description:
      "Opt-in frontier extraction unlocking Concept, Situation, Commitment, Decision, Person, Procedure, Question, and Situation v2 links.",
    offeredKinds: FRONTIER_EXTRACTION_KINDS,
    includeSituationV2Links: true,
  }),
});

export function isExtractionProfile(value: unknown): value is ExtractionProfileName {
  return typeof value === "string" && (value === "qualified" || value === "frontier");
}

export function parseExtractionProfile(value: unknown): ExtractionProfileName {
  if (isExtractionProfile(value)) return value;
  throw new RangeError(
    `invalid extraction profile: expected one of ${EXTRACTION_PROFILES.join(", ")}`,
  );
}

/**
 * Resolve an extraction profile from an explicit value or optional environment map.
 * Never reads ambient process state unless `env` is explicitly passed; defaults to `qualified`.
 */
export function resolveExtractionProfile(options?: {
  readonly profile?: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ExtractionProfileName {
  if (options?.profile !== undefined && options.profile !== null && options.profile !== "") {
    return parseExtractionProfile(options.profile);
  }
  const fromEnv = options?.env?.[EXTRACTION_PROFILE_ENV]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return parseExtractionProfile(fromEnv);
  }
  return DEFAULT_EXTRACTION_PROFILE;
}

const FRONTIER_KIND_SET: ReadonlySet<string> = new Set(FRONTIER_EXTRACTION_KINDS);

/** Vocabulary modules with `offeredToProducer` configured for `profile`. */
export function extractionProfileModules(
  profile: ExtractionProfileName = DEFAULT_EXTRACTION_PROFILE,
): readonly WorldVocabularyModule[] {
  const resolved = parseExtractionProfile(profile);
  if (resolved === "qualified") return WORLD_VOCABULARY_MODULES;
  return Object.freeze(
    WORLD_VOCABULARY_MODULES.map((module): WorldVocabularyModule => {
      if (module.kind !== null) {
        const offer = FRONTIER_KIND_SET.has(module.kind.id) && module.kind.population.includes("extraction");
        return offer === module.kind.offeredToProducer
          ? module
          : Object.freeze({
              ...module,
              kind: Object.freeze({ ...module.kind, offeredToProducer: offer }),
            });
      }
      if (module === SITUATION_V2_VOCABULARY) {
        return Object.freeze({ ...module, offeredToProducer: true });
      }
      return module;
    }),
  );
}

/** Pre-built frozen world registry for the opt-in `frontier` extraction profile. */
export const FRONTIER_WORLD_REGISTRY: WorldRegistry = createWorldRegistry(
  extractionProfileModules("frontier"),
);

/**
 * Returns the frozen `WorldRegistry` for `profile`.
 * `"qualified"` returns the canonical `WORLD_REGISTRY` reference unchanged.
 */
export function worldRegistryForProfile(
  profile: ExtractionProfileName = DEFAULT_EXTRACTION_PROFILE,
): WorldRegistry {
  return parseExtractionProfile(profile) === "frontier" ? FRONTIER_WORLD_REGISTRY : WORLD_REGISTRY;
}

export function isKindOfferedInProfile(
  kindId: string,
  profile: ExtractionProfileName = DEFAULT_EXTRACTION_PROFILE,
): boolean {
  return worldRegistryForProfile(profile).kind(kindId)?.offeredToProducer === true;
}

export interface ExtractionProfileSummary {
  readonly profile: ExtractionProfileName;
  readonly description: string;
  readonly offeredKinds: readonly string[];
  readonly darkKinds: readonly string[];
  readonly offeredPredicates: readonly string[];
  readonly offeredVocabularyRefs: readonly string[];
  readonly situationV2Enabled: boolean;
  readonly fingerprint: string;
}

const PROFILE_SUMMARIES = new Map<ExtractionProfileName, ExtractionProfileSummary>();

export function extractionProfileSummary(
  profile: ExtractionProfileName = DEFAULT_EXTRACTION_PROFILE,
): ExtractionProfileSummary {
  const resolved = parseExtractionProfile(profile);
  const cached = PROFILE_SUMMARIES.get(resolved);
  if (cached !== undefined) return cached;
  const spec = EXTRACTION_PROFILE_SPECS[resolved];
  const registry = worldRegistryForProfile(resolved);
  const offeredKinds = Object.freeze(
    registry.kinds.filter((kind) => kind.offeredToProducer).map((kind) => kind.id).sort(),
  );
  const darkKinds = Object.freeze(
    registry.kinds
      .filter((kind) => !kind.population.some((path) => path !== "extraction" || kind.offeredToProducer))
      .map((kind) => kind.id)
      .sort(),
  );
  const offeredPredicates = Object.freeze(
    registry.offered.vocabulary.map((row) => row.predicate),
  );
  const offeredVocabularyRefs = registry.offered.refs;
  const fingerprint = sha256Hex(
    canonicalJson({
      profile: resolved,
      offeredKinds,
      offeredPredicates,
      offeredVocabularyRefs,
    }),
  );
  const summary: ExtractionProfileSummary = Object.freeze({
    profile: resolved,
    description: spec.description,
    offeredKinds,
    darkKinds,
    offeredPredicates,
    offeredVocabularyRefs,
    situationV2Enabled: spec.includeSituationV2Links,
    fingerprint,
  });
  PROFILE_SUMMARIES.set(resolved, summary);
  return summary;
}

/** Identifies which extraction profile is currently active on `activeWorldRegistry()`. */
export function activeExtractionProfile(): ExtractionProfileName | "custom" {
  const current = activeWorldRegistry();
  if (current === WORLD_REGISTRY) return "qualified";
  if (current === FRONTIER_WORLD_REGISTRY) return "frontier";
  return "custom";
}
