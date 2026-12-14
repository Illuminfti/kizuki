import {
  type AxisBound,
  CORE_TASTE_AXES,
  DEFAULT_DOMAIN_AXIS_WEIGHTS,
  TASTE_DOMAINS,
  type TasteDomain,
  TasteEngineError,
  type TasteManifold,
  assertAxisName,
  assertFiniteInRange,
  assertIdentifier,
  assertNonEmptyString,
  assertTasteDomain,
  canonicalTimestamp,
  clamp,
  createSafeRecord,
  getDomainSlopSignatures,
  getDomainTasteVector,
  isSafeObjectKey,
  normalizeSlug,
  normalizeTag,
  round6,
  sanitizeAxisScores,
  sanitizeStringList,
  weightedCosineSimilarity,
} from "./manifold";

export const STYLE_MASTERY_GRAPH_SCHEMA = "kizuki.style-mastery-graph/v1" as const;

export const STYLE_FIXATION_LEVELS = Object.freeze([
  "emerging",
  "active",
  "deep_mastery",
  "canonical",
] as const);
export type StyleFixationLevel = (typeof STYLE_FIXATION_LEVELS)[number];

export type StyleLineageRelation =
  | "descends_from"
  | "reacts_against"
  | "synthesizes"
  | "parallel_to";

export interface StyleGrammarRule {
  readonly id: string;
  readonly principle: string;
  readonly mechanism: string;
  readonly axisAffinities: Readonly<Record<string, number>>;
  readonly priority: "foundational" | "structural" | "accent";
}

export interface StyleLineageEdge {
  readonly fromStyle: string;
  readonly relation: StyleLineageRelation;
  readonly era: string;
  readonly contribution: string;
}

export interface StyleMaster {
  readonly name: string;
  readonly role: string;
  readonly signatureWorks: readonly string[];
  readonly whatToStudy: string;
}

export interface StyleTechnicalInvariant {
  readonly id: string;
  readonly rule: string;
  readonly metricOrCheck: string;
  readonly tolerance: string;
  readonly severity: "hard" | "soft";
  readonly axisBounds: Readonly<Record<string, AxisBound>>;
}

export interface StyleCounterExample {
  readonly id: string;
  readonly failureMode: string;
  readonly whyItRuinsIt: string;
  readonly triggerTags: readonly string[];
  readonly slopSignatureId: string | null;
  readonly remediation: string;
}

export interface CrossDomainBridge {
  readonly id: string;
  readonly sourceStyleId: string;
  readonly sourceDomain: TasteDomain;
  readonly targetDomain: TasteDomain;
  readonly targetStyleName: string;
  readonly targetStyleId: string | null;
  readonly sharedPrinciples: readonly string[];
  readonly axisTransferMap: Readonly<Record<string, number>>;
  readonly bridgeStrength: number;
  readonly rationale: string;
}

export interface StyleMasteryDossier {
  readonly id: string;
  readonly name: string;
  readonly domain: TasteDomain;
  readonly summary: string;
  readonly aliases: readonly string[];
  readonly fixationLevel: StyleFixationLevel;
  readonly fixationScore: number;
  readonly signatureVector: Readonly<Record<string, number>>;
  readonly coreGrammar: readonly StyleGrammarRule[];
  readonly lineage: readonly StyleLineageEdge[];
  readonly canonicalMasters: readonly StyleMaster[];
  readonly technicalInvariants: readonly StyleTechnicalInvariant[];
  readonly counterExamples: readonly StyleCounterExample[];
  readonly crossDomainBridges: readonly CrossDomainBridge[];
  readonly evidenceVerdictIds: readonly string[];
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StyleMasteryGraph {
  readonly schema: typeof STYLE_MASTERY_GRAPH_SCHEMA;
  readonly dossiers: Readonly<Record<string, StyleMasteryDossier>>;
  readonly aliasIndex: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}

export interface FixateOnStyleRequest {
  readonly styleName: string;
  readonly id?: string;
  readonly domain?: TasteDomain;
  readonly summary?: string;
  readonly aliases?: readonly string[];
  readonly intensity?: number;
  readonly signatureVector?: Readonly<Record<string, number>>;
  readonly coreGrammar?: readonly StyleGrammarRule[];
  readonly lineage?: readonly StyleLineageEdge[];
  readonly canonicalMasters?: readonly StyleMaster[];
  readonly technicalInvariants?: readonly StyleTechnicalInvariant[];
  readonly counterExamples?: readonly StyleCounterExample[];
  readonly crossDomainBridges?: readonly Omit<CrossDomainBridge, "sourceStyleId" | "sourceDomain">[];
  readonly evidenceVerdictIds?: readonly string[];
  readonly tags?: readonly string[];
  readonly observedAt?: string;
}

export interface FixateOnStyleResult {
  readonly graph: StyleMasteryGraph;
  readonly dossier: StyleMasteryDossier;
  readonly isNew: boolean;
  readonly matchedBuiltinTemplate: string | null;
  readonly previousLevel: StyleFixationLevel | null;
  readonly discoveredBridges: readonly CrossDomainBridge[];
}

export interface DetectedStyleFixation {
  readonly styleId: string;
  readonly domain: TasteDomain;
  readonly positiveCount: number;
  readonly totalMentions: number;
  readonly fixationScore: number;
  readonly suggestedLevel: StyleFixationLevel;
  readonly evidenceVerdictIds: readonly string[];
  readonly centroidVector: Readonly<Record<string, number>>;
}

export interface DossierEvaluationCandidate {
  readonly axisScores: Readonly<Record<string, number>>;
  readonly tags?: readonly string[];
}

export interface DossierEvaluationResult {
  readonly dossierId: string;
  readonly adherenceScore: number;
  readonly signatureAlignment: number;
  readonly passedInvariants: readonly string[];
  readonly violatedInvariants: readonly { readonly id: string; readonly rule: string; readonly severity: "hard" | "soft" }[];
  readonly triggeredCounterExamples: readonly { readonly id: string; readonly failureMode: string; readonly whyItRuinsIt: string }[];
}

export interface BridgeTransferProjection {
  readonly bridgeId: string;
  readonly sourceDomain: TasteDomain;
  readonly targetDomain: TasteDomain;
  readonly targetStyleName: string;
  readonly transferStrength: number;
  readonly projectedVector: Readonly<Record<string, number>>;
  readonly sharedPrinciples: readonly string[];
  readonly rationale: string;
}

interface BuiltinStyleTemplate {
  readonly id: string;
  readonly name: string;
  readonly domain: TasteDomain;
  readonly summary: string;
  readonly aliases: readonly string[];
  readonly signatureVector: Readonly<Record<string, number>>;
  readonly coreGrammar: readonly StyleGrammarRule[];
  readonly lineage: readonly StyleLineageEdge[];
  readonly canonicalMasters: readonly StyleMaster[];
  readonly technicalInvariants: readonly StyleTechnicalInvariant[];
  readonly counterExamples: readonly StyleCounterExample[];
  readonly crossDomainBridges: readonly CrossDomainBridge[];
  readonly tags: readonly string[];
}

function freezeBound(bounds: Record<string, AxisBound>): Readonly<Record<string, AxisBound>> {
  const entries: Array<readonly [string, AxisBound]> = [];
  for (const key of Object.keys(bounds).sort()) {
    const b = bounds[key];
    if (b !== undefined) entries.push([key, Object.freeze({ ...b })]);
  }
  return createSafeRecord(entries);
}

const RAW_BUILTIN_TEMPLATES: readonly BuiltinStyleTemplate[] = [
  {
    id: "linear-dark-mode-ui",
    name: "Linear dark-mode UI",
    domain: "ui",
    summary:
      "Precision dark-surface productivity interface anchored on subtle luminance stepping, 1px hairline borders, crisp tabular typography, and instant zero-bloat keyboard ergonomics.",
    aliases: ["linear ui", "linear dark mode", "linear dark-mode", "linear aesthetic", "obsidian hairline ui"],
    signatureVector: createSafeRecord([
      ["contrast", 0.72],
      ["density", 0.58],
      ["material_fidelity", 0.88],
      ["novelty", 0.35],
      ["restraint", 0.92],
      ["rhythm", 0.82],
      ["slop_aversion", 0.95],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "luminance_elevation",
        principle: "Surface hierarchy through 3-5% luminance steps rather than drop shadows",
        mechanism: "Layer near-black obsidian neutrals (#0b0c0f -> #12141a -> #181b22) separated by 6-10% alpha hairlines.",
        axisAffinities: createSafeRecord([["restraint", 0.9], ["material_fidelity", 0.85]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "chromatic_scarcity",
        principle: "Reserve saturated accent color strictly for active state and semantic status",
        mechanism: "95% neutral chrome; single calibrated indigo/violet or status glyph carries focus without gradient soup.",
        axisAffinities: createSafeRecord([["restraint", 0.95], ["contrast", 0.7]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "keyboard_cadence",
        principle: "Spatial alignment and sub-150ms crisp transitions reinforce tool velocity",
        mechanism: "4px/8px grid lock, tabular numerals, command-palette first interaction with zero bouncy spring overshoot.",
        axisAffinities: createSafeRecord([["rhythm", 0.88], ["density", 0.65]]),
        priority: "structural",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "International Typographic Style (Swiss Grid)",
        relation: "descends_from",
        era: "1950s-1970s",
        contribution: "Mathematical grid rhythm, asymmetric balance, and grotesque typographic clarity.",
      }),
      Object.freeze({
        fromStyle: "Braun Functional Minimalism",
        relation: "descends_from",
        era: "1960s-1980s",
        contribution: "Less-but-better hardware restraint and tactile micro-detail on functional controls.",
      }),
      Object.freeze({
        fromStyle: "Bloatware Enterprise SaaS & Neon Glassmorphism",
        relation: "reacts_against",
        era: "2018-2024",
        contribution: "Rejects glowing blobs, nested cards-in-cards, and sluggish marketing animations inside work tools.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "Karri Saarinen & Linear Design Team",
        role: "Originators of modern dark-mode issue-tracker craft",
        signatureWorks: Object.freeze(["Linear App", "Linear Method", "Linear Dark Theme System"]),
        whatToStudy: "Border contrast ratios, icon optical weight matching 13px body copy, and command menu speed.",
      }),
      Object.freeze({
        name: "Dieter Rams",
        role: "Industrial minimalist canon",
        signatureWorks: Object.freeze(["Braun T3", "Braun SK 4", "Ten Principles for Good Design"]),
        whatToStudy: "How functional affordances stand out via micro-contrast without decorative chrome.",
      }),
      Object.freeze({
        name: "Rauno Freiberg",
        role: "Interaction & micro-craft specialist",
        signatureWorks: Object.freeze(["Vercel UI Craft", "cmdk", "Devouring Details"]),
        whatToStudy: "Sub-pixel alignment, crisp easing curves, and tactile keyboard interaction polish.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "hairline_border_discipline",
        rule: "Borders remain 1px low-alpha luminance hairlines, never heavy opaque outlines",
        metricOrCheck: "border-alpha in [0.05, 0.14] and border-width <= 1px",
        tolerance: "Max 1px physical stroke; accent focus ring <= 2px",
        severity: "hard",
        axisBounds: freezeBound({ restraint: { min: 0.55 }, material_fidelity: { min: 0.5 } }),
      }),
      Object.freeze({
        id: "neutral_contrast_floor",
        rule: "Body text avoids pure #FFFFFF glare while preserving >= 7:1 primary legibility",
        metricOrCheck: "Primary text luminance 88-93% on 4-8% background",
        tolerance: "WCAG AA+ (>= 4.5:1 muted, >= 7:1 primary)",
        severity: "hard",
        axisBounds: freezeBound({ contrast: { min: 0.35, max: 0.92 } }),
      }),
      Object.freeze({
        id: "motion_latency_ceiling",
        rule: "Interactive micro-transitions finish within 120-180ms with crisp ease-out",
        metricOrCheck: "transition-duration <= 180ms; no elastic overshoot",
        tolerance: "+/- 20ms",
        severity: "soft",
        axisBounds: freezeBound({ rhythm: { min: 0.45 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "ai_glow_blob_slop",
        failureMode: "Ambient purple/cyan radial glow blobs behind every card",
        whyItRuinsIt: "Destroys neutral luminance discipline and signals generic AI-generated SaaS template slop.",
        triggerTags: Object.freeze(["glow_blobs", "neon_cyberpunk_glow", "purple_gradient_soup"]),
        slopSignatureId: "ai_glow_blob_slop",
        remediation: "Delete radial ambient blobs; separate surfaces with 4% neutral step + 8% alpha hairline.",
      }),
      Object.freeze({
        id: "pill_badge_soup",
        failureMode: "Rainbow rounded pill badges cluttering dense list rows",
        whyItRuinsIt: "Breaks visual rhythm and chromatic scarcity; turns a focused instrument into confetti.",
        triggerTags: Object.freeze(["pill_badge_soup", "confetti_tags", "rainbow_badges"]),
        slopSignatureId: "pill_badge_soup",
        remediation: "Use monochrome muted micro-icons or 6px semantic status dots on tabular columns.",
      }),
      Object.freeze({
        id: "harsh_pure_black_white",
        failureMode: "Unmodulated #000000 canvas with #FFFFFF borders and heavy drop shadows",
        whyItRuinsIt: "Causes halation fatigue and eliminates depth hierarchy between recessed and raised planes.",
        triggerTags: Object.freeze(["pure_black_glare", "heavy_drop_shadow"]),
        slopSignatureId: "harsh_pure_black_white",
        remediation: "Lift base canvas to tinted charcoal (#0b0c10) and step surfaces in perceptual LCH space.",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "linear_ui_to_japanese_brutalism",
        sourceStyleId: "linear-dark-mode-ui",
        sourceDomain: "ui",
        targetDomain: "architecture",
        targetStyleName: "Tactile Japanese Brutalism",
        targetStyleId: "tactile-japanese-brutalism",
        sharedPrinciples: Object.freeze(["monochrome surface hierarchy", "precision seams", "restraint over ornament"]),
        axisTransferMap: createSafeRecord([["restraint", 0.9], ["material_fidelity", 0.85], ["contrast", 0.75]]),
        bridgeStrength: 0.86,
        rationale: "Both sculpt quiet monochrome planes where 1px/1mm light seams carry all structural drama.",
      }),
      Object.freeze({
        id: "linear_ui_to_swiss_typo",
        sourceStyleId: "linear-dark-mode-ui",
        sourceDomain: "ui",
        targetDomain: "writing",
        targetStyleName: "Brutalist Swiss typography",
        targetStyleId: "brutalist-swiss-typography",
        sharedPrinciples: Object.freeze(["strict modular grid", "zero decorative fluff", "scannable hierarchy"]),
        axisTransferMap: createSafeRecord([["restraint", 0.85], ["density", 0.7], ["rhythm", 0.8]]),
        bridgeStrength: 0.82,
        rationale: "Linear's dense scannable lists translate Swiss editorial grid rigor into interactive software.",
      }),
      Object.freeze({
        id: "linear_ui_to_bare_metal_code",
        sourceStyleId: "linear-dark-mode-ui",
        sourceDomain: "ui",
        targetDomain: "code",
        targetStyleName: "Bare-metal systems craft",
        targetStyleId: "bare-metal-systems-craft",
        sharedPrinciples: Object.freeze(["sub-frame responsiveness", "zero ceremony", "mechanical honesty"]),
        axisTransferMap: createSafeRecord([["restraint", 0.85], ["slop_aversion", 0.9]]),
        bridgeStrength: 0.78,
        rationale: "The visual restraint is an outward reflection of low-latency, single-path systems engineering.",
      }),
    ]),
    tags: Object.freeze(["dark_mode", "hairline_borders", "high_craft_ui", "keyboard_first", "minimalist"]),
  },
  {
    id: "90s-cel-shaded-anime-satsuei",
    name: "90s cel-shaded anime satsuei",
    domain: "film_anime",
    summary:
      "Photochemical 35mm anime compositing era combining hand-inked cels, tactile gouache backgrounds, optical halation bloom, multi-plane parallax, and deliberate limited-animation cadence.",
    aliases: [
      "90s anime satsuei",
      "90s cel anime",
      "cel-shaded anime satsuei",
      "cel anime compositing",
      "vintage 35mm anime",
    ],
    signatureVector: createSafeRecord([
      ["contrast", 0.84],
      ["density", 0.74],
      ["material_fidelity", 0.96],
      ["novelty", 0.55],
      ["restraint", 0.48],
      ["rhythm", 0.9],
      ["slop_aversion", 0.94],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "cel_to_gouache_separation",
        principle: "Crisp 2-3 value stepped cel foregrounds integrated into painterly gouache backgrounds via shared optical grain",
        mechanism: "Match shadow temperature between cel paint and BG art, then unify through 35mm optical diffusion and subtle cel drop-shadow.",
        axisAffinities: createSafeRecord([["material_fidelity", 0.95], ["contrast", 0.82]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "selective_optical_halation",
        principle: "Transmission backlighting and red-orange halation bloom exclusively on high-energy speculars and practical light sources",
        mechanism: "Physical slit-mask backlight pass (touka-kou) creates luminous glow without washing out deep crushed blacks.",
        axisAffinities: createSafeRecord([["contrast", 0.88], ["material_fidelity", 0.9]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "intentional_timing_cadence",
        principle: "Rhythmic animation on twos/threes with explosive sakuga impact frames and still pillow shots",
        mechanism: "Contrast taut architectural stillness against hand-drawn smears, impact frames, and heavy mechanical inertia.",
        axisAffinities: createSafeRecord([["rhythm", 0.95], ["density", 0.72]]),
        priority: "structural",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "1980s OVA Theatrical Sakuga (Akira / Royal Space Force)",
        relation: "descends_from",
        era: "1985-1992",
        contribution: "Ultra-dense mechanical detailing, optical multi-pass photography, and nocturnal neon-in-rain color scripts.",
      }),
      Object.freeze({
        fromStyle: "Japanese Woodblock Print & Cinematographic Pillow Shots (Ozu)",
        relation: "synthesizes",
        era: "1950s-1990s",
        contribution: "Bold flat graphic framing, graphic silhouette clarity, and contemplative environmental pacing.",
      }),
      Object.freeze({
        fromStyle: "Sterile Digital Airbrush & 60fps AI Interpolation",
        relation: "reacts_against",
        era: "2010s-2026",
        contribution: "Rejects clinical vector outlines, plastic CG speculars, and interpolated frame-blending that ruins hand-drawn timing.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "Mamoru Oshii & Hiromasa Ogura",
        role: "Director & Art Director (atmospheric urban satsuei)",
        signatureWorks: Object.freeze(["Ghost in the Shell (1995)", "Patlabor 2 (1993)"]),
        whatToStudy: "Sodium-vapor reflection palettes, rain-soaked atmospheric depth, and quiet architectural framing.",
      }),
      Object.freeze({
        name: "Hideaki Anno & Yoichi Kuroda",
        role: "Director & Director of Photography",
        signatureWorks: Object.freeze(["Neon Genesis Evangelion (1995-1997)", "End of Evangelion"]),
        whatToStudy: "Brutal shadow-to-highlight graphic contrast, static tension holds, and optical backlight passes.",
      }),
      Object.freeze({
        name: "Katsuhiro Otomo & Satoshi Kon",
        role: "Theatrical kinetic & psychological masters",
        signatureWorks: Object.freeze(["Akira (1988)", "Perfect Blue (1997)", "Memories: Magnetic Rose"]),
        whatToStudy: "Physical light-trail photography, match-cut spatial rhythm, and tactile city density.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "stepped_cel_shading",
        rule: "Character lighting uses hard 2-3 tone cel shadow bands, never soft 3D Phong/airbrush gradients",
        metricOrCheck: "Hard luminance discontinuity at shadow terminator; crisp organic ink line weight",
        tolerance: "Subtle optical blur only on backlit rim pass",
        severity: "hard",
        axisBounds: freezeBound({ material_fidelity: { min: 0.6 }, contrast: { min: 0.45 } }),
      }),
      Object.freeze({
        id: "cadence_preservation",
        rule: "Preserve stepped 8fps/12fps/24fps intentional timing; zero optical-flow 60fps smoothing",
        metricOrCheck: "Keyframe hold integrity matches authored timing sheet (twos/threes)",
        tolerance: "0 interpolated synthetic mid-frames",
        severity: "hard",
        axisBounds: freezeBound({ rhythm: { min: 0.55 } }),
      }),
      Object.freeze({
        id: "film_gate_materiality",
        rule: "Subtle 35mm organic grain, minor gate weave, and chromatic edge softening tie cels to backgrounds",
        metricOrCheck: "Non-repeating fine grain floor without heavy fake VHS scanline caricature",
        tolerance: "Organic micro-texture, never digital sharpness filter",
        severity: "soft",
        axisBounds: freezeBound({ material_fidelity: { min: 0.5 }, slop_aversion: { min: 0.4 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "60fps_ai_interpolation_slop",
        failureMode: "Running classic anime clips through 60fps AI frame interpolation",
        whyItRuinsIt: "Obliterates carefully timed holds, turns impact frames into Vaseline morphs, and destroys weight.",
        triggerTags: Object.freeze(["60fps_interpolation", "ai_frame_smoothing", "vaseline_morph"]),
        slopSignatureId: "60fps_ai_interpolation_slop",
        remediation: "Keep native 24fps cadence with authored twos/threes timing.",
      }),
      Object.freeze({
        id: "plastic_cg_airbrush",
        failureMode: "Glossy airbrushed plastic skin gradients and unlit flat vector outlines",
        whyItRuinsIt: "Breaks the physical ink-on-acetate optical reality and flattens shadow graphic power.",
        triggerTags: Object.freeze(["plastic_cg_shading", "flat_digital_vector", "airbrush_slop"]),
        slopSignatureId: "plastic_cg_airbrush",
        remediation: "Quantize shadow zones into decisive hard cel masks with optical halation only at true emitters.",
      }),
      Object.freeze({
        id: "fake_vhs_meme_overlay",
        failureMode: "Heavy synthetic VHS tracking bars and rainbow RGB split slapped over modern renders",
        whyItRuinsIt: "Confuses theatrical 35mm film craft with degraded consumer tape gimmickry.",
        triggerTags: Object.freeze(["fake_vhs_overlay", "heavy_rgb_glitch"]),
        slopSignatureId: "fake_vhs_meme_overlay",
        remediation: "Use subtle photochemical film halation, calibrated print LUT, and fine organic grain.",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "satsuei_to_analog_dub",
        sourceStyleId: "90s-cel-shaded-anime-satsuei",
        sourceDomain: "film_anime",
        targetDomain: "music",
        targetStyleName: "Analog tape ambient dub",
        targetStyleId: "analog-tape-ambient-dub",
        sharedPrinciples: Object.freeze(["photochemical/magnetic saturation", "spatial depth planes", "decisive negative space"]),
        axisTransferMap: createSafeRecord([["material_fidelity", 0.92], ["rhythm", 0.85], ["contrast", 0.72]]),
        bridgeStrength: 0.88,
        rationale: "Tape hiss + spring reverb depth mirror 35mm film grain + multi-plane cel optical compositing.",
      }),
      Object.freeze({
        id: "satsuei_to_linear_ui",
        sourceStyleId: "90s-cel-shaded-anime-satsuei",
        sourceDomain: "film_anime",
        targetDomain: "ui",
        targetStyleName: "Linear dark-mode UI",
        targetStyleId: "linear-dark-mode-ui",
        sharedPrinciples: Object.freeze(["selective luminous highlights in deep shadow", "crisp edge discipline"]),
        axisTransferMap: createSafeRecord([["contrast", 0.8], ["material_fidelity", 0.78]]),
        bridgeStrength: 0.68,
        rationale: "Restrained specular backlight accents in nocturnal dark environments share visual grammar.",
      }),
    ]),
    tags: Object.freeze(["90s_anime", "cel_shading", "satsuei", "35mm_film", "halation", "sakuga"]),
  },
  {
    id: "brutalist-swiss-typography",
    name: "Brutalist Swiss typography",
    domain: "writing",
    summary:
      "Uncompromising editorial and typographic system built on mathematical baseline grids, stark grotesque type hierarchy, honest structural exposure, and zero rhetorical or decorative filler.",
    aliases: [
      "swiss brutalist typography",
      "swiss typography",
      "international typographic brutalism",
      "brutalist swiss",
    ],
    signatureVector: createSafeRecord([
      ["contrast", 0.88],
      ["density", 0.45],
      ["material_fidelity", 0.82],
      ["novelty", 0.42],
      ["restraint", 0.95],
      ["rhythm", 0.92],
      ["slop_aversion", 0.96],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "modular_grid_iron_law",
        principle: "Every headline, column, caption, and margin locks onto an explicit mathematical grid",
        mechanism: "Asymmetric multi-column layout using strict modular ratios (1.25 / 1.414) and flush-left rag-right alignment.",
        axisAffinities: createSafeRecord([["rhythm", 0.95], ["restraint", 0.9]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "typographic_scale_contrast",
        principle: "Hierarchy derives from stark scale, weight, and negative space jumps rather than ornament",
        mechanism: "Pair monumental tight-tracked grotesque headlines with crisp utilitarian micro-metadata and generous open voids.",
        axisAffinities: createSafeRecord([["contrast", 0.9], ["restraint", 0.92]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "antislop_editorial_voice",
        principle: "Copy carries the same ruthless economy as the grid: zero throat-clearing, buzzwords, or filler",
        mechanism: "Direct declarative sentences, concrete nouns, exposed metadata coordinates, zero marketing fluff.",
        axisAffinities: createSafeRecord([["slop_aversion", 0.96], ["restraint", 0.88]]),
        priority: "structural",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "Basel & Zurich International Typographic Style",
        relation: "descends_from",
        era: "1950s-1970s",
        contribution: "Grid systems, Akzidenz-Grotesk / Neue Haas Grotesk discipline, objective visual clarity.",
      }),
      Object.freeze({
        fromStyle: "New Brutalism (Architectural & Print)",
        relation: "synthesizes",
        era: "1955-1975",
        contribution: "Unvarnished honesty of structural materials, exposed rules, raw high-contrast black ink on paper.",
      }),
      Object.freeze({
        fromStyle: "Corporate Editorial Cream-and-Serif AI Slop",
        relation: "reacts_against",
        era: "2022-2026",
        contribution: "Rejects warm-cream defaults, italic serif accent words, 01/02/03 boilerplate cards, and em-dash fluff.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "Josef Müller-Brockmann",
        role: "Architect of Swiss Grid Systems",
        signatureWorks: Object.freeze(["Grid Systems in Graphic Design", "Musica Viva Posters"]),
        whatToStudy: "How strict mathematical proportion generates dynamic tension without a single decorative flourish.",
      }),
      Object.freeze({
        name: "Armin Hofmann & Wolfgang Weingart",
        role: "Basel School craft & expressive brutalist tension",
        signatureWorks: Object.freeze(["Graphic Design Manual", "Giselle Poster"]),
        whatToStudy: "Extreme figure-ground contrast and raw typographic materiality.",
      }),
      Object.freeze({
        name: "Massimo Vignelli",
        role: "Canonical modernist information systems",
        signatureWorks: Object.freeze(["NYC Subway Signage", "Unigrid NPS System"]),
        whatToStudy: "Disciplined limitation to 1-2 typefaces scaled with unwavering consistency.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "typeface_cap",
        rule: "Maximum two typeface families (one grotesque/neo-grotesque + one optional tabular mono)",
        metricOrCheck: "distinct_font_families <= 2",
        tolerance: "0 decorative display/script additions",
        severity: "hard",
        axisBounds: freezeBound({ restraint: { min: 0.65 }, slop_aversion: { min: 0.55 } }),
      }),
      Object.freeze({
        id: "flush_left_baseline_lock",
        rule: "Flush-left alignment with locked baseline grid rhythm and strong scale jump (>= 2.5x display/body)",
        metricOrCheck: "display_size / body_size >= 2.5 and baseline_step consistent",
        tolerance: "Strict baseline multiples",
        severity: "hard",
        axisBounds: freezeBound({ rhythm: { min: 0.6 }, contrast: { min: 0.5 } }),
      }),
      Object.freeze({
        id: "zero_decorative_chrome",
        rule: "No drop shadows, rounded bubbly stickers, or ornamental dividers",
        metricOrCheck: "Only hairline 1px structural rules and crisp ink/paper fields",
        tolerance: "0 purely decorative elements",
        severity: "soft",
        axisBounds: freezeBound({ restraint: { min: 0.6 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "cream_italic_serif_slop",
        failureMode: "Warm cream canvas with mixed italic serif accent words and 01/02/03 section numbers",
        whyItRuinsIt: "Substitutes trendy AI-generated editorial cliches for genuine structural Swiss rigor.",
        triggerTags: Object.freeze(["cream_default_bg", "italic_accent_headings", "numbered_slop_cards"]),
        slopSignatureId: "cream_italic_serif_slop",
        remediation: "Commit to stark ink-on-stock polarity, neo-grotesque scale hierarchy, and asymmetric structural rules.",
      }),
      Object.freeze({
        id: "centered_wall_of_text",
        failureMode: "Center-aligned long paragraphs with cramped leading and arbitrary margins",
        whyItRuinsIt: "Destroys optical entry anchors and flattens the asymmetric tension of the Swiss grid.",
        triggerTags: Object.freeze(["centered_body_copy", "cramped_leading"]),
        slopSignatureId: "centered_wall_of_text",
        remediation: "Set flush-left on a clear 4/6/12-column grid with disciplined line measure (45-70ch).",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "swiss_typo_to_japanese_brutalism",
        sourceStyleId: "brutalist-swiss-typography",
        sourceDomain: "writing",
        targetDomain: "architecture",
        targetStyleName: "Tactile Japanese Brutalism",
        targetStyleId: "tactile-japanese-brutalism",
        sharedPrinciples: Object.freeze(["exposed structure", "strict geometric rhythm", "negative-space tension"]),
        axisTransferMap: createSafeRecord([["restraint", 0.92], ["rhythm", 0.88], ["contrast", 0.84]]),
        bridgeStrength: 0.9,
        rationale: "Formwork tie-hole grids in cast concrete are the architectural twin of the Swiss typographic baseline grid.",
      }),
      Object.freeze({
        id: "swiss_typo_to_linear_ui",
        sourceStyleId: "brutalist-swiss-typography",
        sourceDomain: "writing",
        targetDomain: "ui",
        targetStyleName: "Linear dark-mode UI",
        targetStyleId: "linear-dark-mode-ui",
        sharedPrinciples: Object.freeze(["grid lock", "typographic hierarchy over chrome", "high slop aversion"]),
        axisTransferMap: createSafeRecord([["restraint", 0.88], ["rhythm", 0.82], ["slop_aversion", 0.9]]),
        bridgeStrength: 0.84,
        rationale: "Both treat information clarity as a geometric craft problem rather than a decoration problem.",
      }),
    ]),
    tags: Object.freeze(["swiss_grid", "brutalist", "typography", "editorial", "neo_grotesque", "anti_slop"]),
  },
  {
    id: "analog-tape-ambient-dub",
    name: "Analog tape ambient dub",
    domain: "music",
    summary:
      "Spacious, physically textured electronic/dub soundscape sculpted from warm magnetic tape saturation, dub-delay negative space, sub-bass restraint, and organic harmonic decay.",
    aliases: ["ambient dub", "tape dub techno", "minimal dub techno", "analog ambient"],
    signatureVector: createSafeRecord([
      ["contrast", 0.65],
      ["density", -0.35],
      ["material_fidelity", 0.94],
      ["novelty", 0.58],
      ["restraint", 0.86],
      ["rhythm", 0.88],
      ["slop_aversion", 0.9],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "negative_space_as_instrument",
        principle: "Silence and decaying echo tails carry as much groove as the dry transient",
        mechanism: "Leave wide spectral headroom so spring reverb and tape delay blooms breathe without mud.",
        axisAffinities: createSafeRecord([["restraint", 0.9], ["rhythm", 0.85]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "magnetic_harmonic_warmth",
        principle: "Subtle tape saturation and mechanical flutter give digital minimalism physical body",
        mechanism: "Gentle high-frequency roll-off with rich mid-low transient weight and uncrushed dynamic range.",
        axisAffinities: createSafeRecord([["material_fidelity", 0.95]]),
        priority: "foundational",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "King Tubby / Jamaican Studio Dub",
        relation: "descends_from",
        era: "1970s",
        contribution: "Mixing console as spatial subtractive instrument.",
      }),
      Object.freeze({
        fromStyle: "Basic Channel / Chain Reaction (Berlin)",
        relation: "synthesizes",
        era: "1993-1998",
        contribution: "Hypnotic minimal techno pulse merged with oceanic dub chords and vinyl/tape crackle.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "Basic Channel (Moritz von Oswald & Mark Ernestus)",
        role: "Architects of minimal dub techno",
        signatureWorks: Object.freeze(["Phylyps Trak", "Quadrant Dub", "Rhythm & Sound"]),
        whatToStudy: "Sub-bass weight paired with hypnotic micro-modulation of a single filtered chord.",
      }),
      Object.freeze({
        name: "Ryuichi Sakamoto & Alva Noto",
        role: "Micro-precision acoustic/electronic minimalism",
        signatureWorks: Object.freeze(["Insen", "Vrioon"]),
        whatToStudy: "Crystalline acoustic space colliding with surgical sub-clicks and tonal restraint.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "dynamic_range_headroom",
        rule: "Preserve real dynamic crest factor; reject brickwall loudness-war clipping",
        metricOrCheck: "Integrated loudness <= -11 LUFS with intact transient crest",
        tolerance: "Natural tape soft-clipping only",
        severity: "hard",
        axisBounds: freezeBound({ material_fidelity: { min: 0.6 }, restraint: { min: 0.45 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "overcompressed_edm_drop",
        failureMode: "Brickwall-limited supersaw drops and busy maximalist riser clichés",
        whyItRuinsIt: "Collapses spatial depth and destroys hypnotic negative space.",
        triggerTags: Object.freeze(["loudness_war_clipping", "generic_edm_riser"]),
        slopSignatureId: "overcompressed_edm_drop",
        remediation: "Subtract 40% of layers and let low-end groove + delay space carry momentum.",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "analog_dub_to_satsuei",
        sourceStyleId: "analog-tape-ambient-dub",
        sourceDomain: "music",
        targetDomain: "film_anime",
        targetStyleName: "90s cel-shaded anime satsuei",
        targetStyleId: "90s-cel-shaded-anime-satsuei",
        sharedPrinciples: Object.freeze(["physical medium texture", "atmospheric layering", "patient pacing"]),
        axisTransferMap: createSafeRecord([["material_fidelity", 0.9], ["rhythm", 0.8]]),
        bridgeStrength: 0.87,
        rationale: "Magnetic saturation and spatial echo echo 35mm grain and nocturnal anime atmosphere.",
      }),
    ]),
    tags: Object.freeze(["dub_techno", "analog_tape", "ambient", "negative_space", "dynamic_range"]),
  },
  {
    id: "tactile-japanese-brutalism",
    name: "Tactile Japanese Brutalism",
    domain: "architecture",
    summary:
      "Cast-in-place silk-smooth concrete geometry sculpted by razor-sharp natural daylight slits, raw timber warmth, and monastic structural honesty.",
    aliases: ["japanese brutalism", "tadao ando concrete", "monastic brutalist architecture"],
    signatureVector: createSafeRecord([
      ["contrast", 0.8],
      ["density", -0.45],
      ["material_fidelity", 0.96],
      ["novelty", 0.4],
      ["restraint", 0.94],
      ["rhythm", 0.86],
      ["slop_aversion", 0.92],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "light_as_structural_material",
        principle: "Carve deliberate apertures so daylight draws shifting geometric blades across shadow",
        mechanism: "Use bare board-formed or phenolic-panel concrete as a neutral canvas for sun angle and water reflection.",
        axisAffinities: createSafeRecord([["contrast", 0.85], ["restraint", 0.92]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "material_truth",
        principle: "Leave concrete seams, tie-bolt grids, and untreated cedar joints fully exposed",
        mechanism: "No drywall veneer or faux cladding; joint tolerances are the ornament.",
        axisAffinities: createSafeRecord([["material_fidelity", 0.96], ["rhythm", 0.84]]),
        priority: "foundational",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "Traditional Japanese Timber Joinery & Ma (Negative Space)",
        relation: "synthesizes",
        era: "Edo-Modern",
        contribution: "Proportional tatami rhythm, threshold transitions, and poetic emptiness.",
      }),
      Object.freeze({
        fromStyle: "Le Corbusier Béton Brut",
        relation: "descends_from",
        era: "1950s",
        contribution: "Monumental cast concrete honesty and sculptural light wells.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "Tadao Ando",
        role: "Master of concrete and light",
        signatureWorks: Object.freeze(["Church of the Light", "Chichu Art Museum", "Koshino House"]),
        whatToStudy: "Tie-hole rhythm, razor daylight cuts, and emotional stillness from minimal materials.",
      }),
      Object.freeze({
        name: "Kenzo Tange & Peter Zumthor",
        role: "Monumental concrete and tactile phenomenology",
        signatureWorks: Object.freeze(["St. Mary's Cathedral Tokyo", "Therme Vals"]),
        whatToStudy: "Acoustic silence, thermal mass, and honest stone/concrete joint craft.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "zero_faux_veneer",
        rule: "Structural surfaces remain honest raw materials without plastic cladding or drywall disguise",
        metricOrCheck: "Exposed load-bearing or honest joinery materiality",
        tolerance: "Aligned formwork seam tolerances <= 2mm",
        severity: "hard",
        axisBounds: freezeBound({ material_fidelity: { min: 0.7 }, restraint: { min: 0.65 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "faux_concrete_wallpaper",
        failureMode: "Printed concrete-look vinyl or LED neon strips glued onto generic drywall",
        whyItRuinsIt: "Counterfeits mass and light craft with weightless decorative fakery.",
        triggerTags: Object.freeze(["faux_veneer", "rgb_led_strip_clutter"]),
        slopSignatureId: "faux_concrete_wallpaper",
        remediation: "Use authentic honest materials at smaller scale rather than fake monumental veneers.",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "japanese_brutalism_to_linear_ui",
        sourceStyleId: "tactile-japanese-brutalism",
        sourceDomain: "architecture",
        targetDomain: "ui",
        targetStyleName: "Linear dark-mode UI",
        targetStyleId: "linear-dark-mode-ui",
        sharedPrinciples: Object.freeze(["monochrome surface hierarchy", "precision seams", "restraint"]),
        axisTransferMap: createSafeRecord([["restraint", 0.9], ["material_fidelity", 0.85], ["contrast", 0.75]]),
        bridgeStrength: 0.86,
        rationale: "Formwork seams and shadow planes translate directly to obsidian surface stepping and 1px hairlines.",
      }),
    ]),
    tags: Object.freeze(["brutalism", "cast_concrete", "daylight_geometry", "tadao_ando", "material_honesty"]),
  },
  {
    id: "bare-metal-systems-craft",
    name: "Bare-metal systems craft",
    domain: "code",
    summary:
      "Deep, mechanical-sympathy software architecture with single canonical ownership, zero abstraction theater, explicit invariants, and verifiable deterministic performance.",
    aliases: ["systems craft", "day-1 architecture", "rust maxi craft", "bare-metal code"],
    signatureVector: createSafeRecord([
      ["contrast", 0.55],
      ["density", 0.78],
      ["material_fidelity", 0.92],
      ["novelty", 0.45],
      ["restraint", 0.94],
      ["rhythm", 0.76],
      ["slop_aversion", 0.98],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "deep_modules_single_owner",
        principle: "Hide rich complexity behind narrow, unmistakable interfaces with one canonical owner",
        mechanism: "Delete parallel wrappers and shadow paths in the same batch; make invalid states unrepresentable.",
        axisAffinities: createSafeRecord([["restraint", 0.95], ["slop_aversion", 0.98]]),
        priority: "foundational",
      }),
      Object.freeze({
        id: "mechanical_sympathy",
        principle: "Data layout and algorithmic complexity match actual hardware and domain invariants",
        mechanism: "Contiguous data, explicit bounds, deterministic state transitions, and benchmarked hot paths.",
        axisAffinities: createSafeRecord([["material_fidelity", 0.94], ["density", 0.8]]),
        priority: "foundational",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "Unix Philosophy & Ousterhout Deep Modules",
        relation: "descends_from",
        era: "1970s-2018",
        contribution: "Composable primitives, minimal surface area, and zero unnecessary indirection.",
      }),
      Object.freeze({
        fromStyle: "Enterprise Abstraction-Factory Wrapper Bloat",
        relation: "reacts_against",
        era: "2005-2026",
        contribution: "Rejects pass-through layers, dead compatibility shims, and cargo-cult boilerplate.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "John Ousterhout & Jeff Dean",
        role: "Deep module design & high-throughput systems engineering",
        signatureWorks: Object.freeze(["A Philosophy of Software Design", "LevelDB / MapReduce"]),
        whatToStudy: "Interface simplicity relative to hidden depth and ruthless latency budgets.",
      }),
      Object.freeze({
        name: "BurntSushi (Andrew Gallant) & TigerBeetle Team",
        role: "Modern deterministic bare-metal craft",
        signatureWorks: Object.freeze(["ripgrep", "TigerStyle"]),
        whatToStudy: "Zero-allocation loops, strict invariant assertions, and simulation-tested reliability.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "single_canonical_owner",
        rule: "Every concept has exactly one canonical implementation; replaced paths are deleted immediately",
        metricOrCheck: "0 duplicate shadow implementations or dead pass-through wrappers",
        tolerance: "Strict",
        severity: "hard",
        axisBounds: freezeBound({ restraint: { min: 0.65 }, slop_aversion: { min: 0.7 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "abstraction_theater_slop",
        failureMode: "Five-layer ServiceFactoryManagerAdapter wrappers with narrating AI comments",
        whyItRuinsIt: "Inflates cognitive load while hiding zero real complexity.",
        triggerTags: Object.freeze(["wrapper_bloat", "narrating_comments", "abstraction_theater"]),
        slopSignatureId: "abstraction_theater_slop",
        remediation: "Collapse into one deep module with typed invariants and self-evident names.",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "bare_metal_code_to_linear_ui",
        sourceStyleId: "bare-metal-systems-craft",
        sourceDomain: "code",
        targetDomain: "ui",
        targetStyleName: "Linear dark-mode UI",
        targetStyleId: "linear-dark-mode-ui",
        sharedPrinciples: Object.freeze(["zero ceremony", "crisp responsiveness", "ruthless subtraction"]),
        axisTransferMap: createSafeRecord([["restraint", 0.88], ["slop_aversion", 0.92]]),
        bridgeStrength: 0.8,
        rationale: "Subtractive engineering discipline yields interfaces that feel instantaneous and honest.",
      }),
    ]),
    tags: Object.freeze(["systems_craft", "deep_modules", "zero_bloat", "deterministic", "mechanical_sympathy"]),
  },
  {
    id: "architectural-monochrome-tailoring",
    name: "Architectural monochrome tailoring",
    domain: "fashion",
    summary:
      "Sculptural dark-palette tailoring defined by disciplined drape, natural heavy-weight textile fidelity, razor shoulder geometry, and zero loud branding.",
    aliases: ["avant-garde monochrome", "japanese architectural fashion", "monochrome tailoring"],
    signatureVector: createSafeRecord([
      ["contrast", 0.76],
      ["density", -0.2],
      ["material_fidelity", 0.95],
      ["novelty", 0.65],
      ["restraint", 0.88],
      ["rhythm", 0.75],
      ["slop_aversion", 0.92],
    ]),
    coreGrammar: Object.freeze([
      Object.freeze({
        id: "silhouette_and_drape_first",
        principle: "Proportion, seam architecture, and fabric movement replace color and graphics",
        mechanism: "Layer matte wool, crisp technical cotton, and raw silk in tonal black/charcoal/bone.",
        axisAffinities: createSafeRecord([["material_fidelity", 0.95], ["restraint", 0.9]]),
        priority: "foundational",
      }),
    ]),
    lineage: Object.freeze([
      Object.freeze({
        fromStyle: "1980s Japanese Avant-Garde (Paris Debut)",
        relation: "descends_from",
        era: "1981-1995",
        contribution: "Deconstructed tailoring, sculptural volume, and poetic monochrome depth.",
      }),
    ]),
    canonicalMasters: Object.freeze([
      Object.freeze({
        name: "Yohji Yamamoto & Rei Kawakubo",
        role: "Pioneers of architectural monochrome silhouette",
        signatureWorks: Object.freeze(["Yohji Yamamoto Pour Homme", "Comme des Garçons"]),
        whatToStudy: "Fabric gravity, matte light absorption, and deliberate asymmetric tension.",
      }),
    ]),
    technicalInvariants: Object.freeze([
      Object.freeze({
        id: "zero_loud_logos",
        rule: "Identity reads from cut and textile hand-feel alone; zero external billboard logos",
        metricOrCheck: "Zero visible graphic branding",
        tolerance: "Strict",
        severity: "hard",
        axisBounds: freezeBound({ restraint: { min: 0.6 }, material_fidelity: { min: 0.65 } }),
      }),
    ]),
    counterExamples: Object.freeze([
      Object.freeze({
        id: "logo_monogram_hype_slop",
        failureMode: "All-over synthetic monogram prints on cheap polyester shells",
        whyItRuinsIt: "Replaces tactile craft and silhouette with loud status signaling.",
        triggerTags: Object.freeze(["loud_logo_monogram", "cheap_polyester_sheen"]),
        slopSignatureId: "logo_monogram_hype_slop",
        remediation: "Invest in dense natural weave, clean seam construction, and tonal texture contrast.",
      }),
    ]),
    crossDomainBridges: Object.freeze([
      Object.freeze({
        id: "monochrome_tailoring_to_japanese_brutalism",
        sourceStyleId: "architectural-monochrome-tailoring",
        sourceDomain: "fashion",
        targetDomain: "architecture",
        targetStyleName: "Tactile Japanese Brutalism",
        targetStyleId: "tactile-japanese-brutalism",
        sharedPrinciples: Object.freeze(["sculptural shadow", "raw material honesty", "monochrome poise"]),
        axisTransferMap: createSafeRecord([["material_fidelity", 0.94], ["restraint", 0.88], ["contrast", 0.78]]),
        bridgeStrength: 0.88,
        rationale: "Matte wool pleats and cast concrete surfaces both use shadow and texture rather than pigment.",
      }),
    ]),
    tags: Object.freeze(["monochrome", "tailoring", "drape", "natural_textiles", "quiet_craft"]),
  },
];

export const BUILTIN_STYLE_TEMPLATES: Readonly<Record<string, BuiltinStyleTemplate>> = createSafeRecord(
  RAW_BUILTIN_TEMPLATES.map((t) => [t.id, Object.freeze(t)] as const),
);

function normalizeLookupKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const BUILTIN_ALIAS_LOOKUP: ReadonlyMap<string, BuiltinStyleTemplate> = (() => {
  const map = new Map<string, BuiltinStyleTemplate>();
  for (const tpl of RAW_BUILTIN_TEMPLATES) {
    map.set(tpl.id, tpl);
    map.set(normalizeLookupKey(tpl.id), tpl);
    map.set(normalizeLookupKey(tpl.name), tpl);
    for (const alias of tpl.aliases) {
      map.set(normalizeLookupKey(alias), tpl);
    }
  }
  return map;
})();

export function lookupBuiltinStyleTemplate(
  nameOrId: string,
  domain?: TasteDomain,
): StyleMasteryDossier | null {
  const key = normalizeLookupKey(nameOrId);
  const direct = BUILTIN_ALIAS_LOOKUP.get(key) ?? BUILTIN_ALIAS_LOOKUP.get(normalizeSlug(nameOrId));
  let matched = direct ?? null;
  if (matched === null) {
    // Token-overlap match for phrasing variations like "Linear dark-mode UI" vs "dark mode linear ui"
    const queryTokens = new Set(key.split(" ").filter((t) => t.length >= 2));
    if (queryTokens.size >= 2) {
      let bestScore = 0;
      for (const tpl of RAW_BUILTIN_TEMPLATES) {
        if (domain !== undefined && tpl.domain !== domain) continue;
        const tplTokens = new Set(normalizeLookupKey(`${tpl.name} ${tpl.aliases.join(" ")}`).split(" "));
        let overlap = 0;
        for (const t of queryTokens) {
          if (tplTokens.has(t)) overlap += 1;
        }
        const ratio = overlap / queryTokens.size;
        if (ratio >= 0.75 && ratio > bestScore) {
          bestScore = ratio;
          matched = tpl;
        }
      }
    }
  }
  if (matched === null) return null;
  if (domain !== undefined && matched.domain !== domain) return null;
  const now = canonicalTimestamp(undefined);
  return Object.freeze({
    ...matched,
    fixationLevel: "emerging",
    fixationScore: 0.35,
    evidenceVerdictIds: Object.freeze([]),
    createdAt: now,
    updatedAt: now,
  });
}

export function fixationLevelForScore(score: number): StyleFixationLevel {
  if (score >= 0.85) return "canonical";
  if (score >= 0.65) return "deep_mastery";
  if (score >= 0.4) return "active";
  return "emerging";
}

export function createStyleMasteryGraph(options: { readonly now?: string } = {}): StyleMasteryGraph {
  return Object.freeze({
    schema: STYLE_MASTERY_GRAPH_SCHEMA,
    dossiers: createSafeRecord<StyleMasteryDossier>([]),
    aliasIndex: createSafeRecord<string>([]),
    updatedAt: canonicalTimestamp(options.now),
  });
}

function validateGrammarRules(rules: readonly StyleGrammarRule[]): readonly StyleGrammarRule[] {
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.coreGrammar must contain at least one rule");
  }
  if (rules.length > 32) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.coreGrammar exceeds max 32 rules");
  }
  return Object.freeze(
    rules.map((r) =>
      Object.freeze({
        id: assertIdentifier(normalizeSlug(r.id), "coreGrammar.id"),
        principle: assertNonEmptyString(r.principle, "coreGrammar.principle", 320),
        mechanism: assertNonEmptyString(r.mechanism, "coreGrammar.mechanism", 640),
        axisAffinities: sanitizeAxisScores(r.axisAffinities, "coreGrammar.axisAffinities", true),
        priority:
          r.priority === "foundational" || r.priority === "structural" || r.priority === "accent"
            ? r.priority
            : (() => {
                throw new TasteEngineError("INVALID_INPUT", "invalid coreGrammar.priority");
              })(),
      }),
    ),
  );
}

function validateLineage(edges: readonly StyleLineageEdge[]): readonly StyleLineageEdge[] {
  if (!Array.isArray(edges)) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.lineage must be an array");
  }
  if (edges.length > 32) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.lineage exceeds max 32 edges");
  }
  return Object.freeze(
    edges.map((e) => {
      if (
        e.relation !== "descends_from" &&
        e.relation !== "reacts_against" &&
        e.relation !== "synthesizes" &&
        e.relation !== "parallel_to"
      ) {
        throw new TasteEngineError("INVALID_INPUT", "invalid lineage.relation");
      }
      return Object.freeze({
        fromStyle: assertNonEmptyString(e.fromStyle, "lineage.fromStyle", 200),
        relation: e.relation,
        era: assertNonEmptyString(e.era, "lineage.era", 80),
        contribution: assertNonEmptyString(e.contribution, "lineage.contribution", 512),
      });
    }),
  );
}

function validateMasters(masters: readonly StyleMaster[]): readonly StyleMaster[] {
  if (!Array.isArray(masters)) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.canonicalMasters must be an array");
  }
  if (masters.length > 32) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.canonicalMasters exceeds max 32 masters");
  }
  return Object.freeze(
    masters.map((m) =>
      Object.freeze({
        name: assertNonEmptyString(m.name, "canonicalMasters.name", 160),
        role: assertNonEmptyString(m.role, "canonicalMasters.role", 200),
        signatureWorks: sanitizeStringList(m.signatureWorks, "canonicalMasters.signatureWorks", 16, 200),
        whatToStudy: assertNonEmptyString(m.whatToStudy, "canonicalMasters.whatToStudy", 512),
      }),
    ),
  );
}

function validateTechnicalInvariants(
  invariants: readonly StyleTechnicalInvariant[],
): readonly StyleTechnicalInvariant[] {
  if (!Array.isArray(invariants)) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.technicalInvariants must be an array");
  }
  if (invariants.length > 32) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.technicalInvariants exceeds max 32 items");
  }
  return Object.freeze(
    invariants.map((inv) => {
      if (inv.severity !== "hard" && inv.severity !== "soft") {
        throw new TasteEngineError("INVALID_INPUT", "invalid technicalInvariant.severity");
      }
      const boundEntries: Array<readonly [string, AxisBound]> = [];
      for (const rawAxis of Object.keys(inv.axisBounds ?? {}).sort()) {
        const axis = assertAxisName(rawAxis);
        const b = inv.axisBounds[rawAxis];
        if (b === undefined) continue;
        const min = b.min === undefined ? undefined : assertFiniteInRange(b.min, -1, 1, `invariant.${axis}.min`);
        const max = b.max === undefined ? undefined : assertFiniteInRange(b.max, -1, 1, `invariant.${axis}.max`);
        if (min !== undefined && max !== undefined && min > max) {
          throw new TasteEngineError("INVALID_INPUT", `invariant.${axis}.min cannot exceed max`);
        }
        boundEntries.push([
          axis,
          Object.freeze({
            ...(min === undefined ? {} : { min }),
            ...(max === undefined ? {} : { max }),
          }),
        ]);
      }
      return Object.freeze({
        id: assertIdentifier(normalizeSlug(inv.id), "technicalInvariants.id"),
        rule: assertNonEmptyString(inv.rule, "technicalInvariants.rule", 400),
        metricOrCheck: assertNonEmptyString(inv.metricOrCheck, "technicalInvariants.metricOrCheck", 320),
        tolerance: assertNonEmptyString(inv.tolerance, "technicalInvariants.tolerance", 200),
        severity: inv.severity,
        axisBounds: createSafeRecord(boundEntries),
      });
    }),
  );
}

function validateCounterExamples(
  counterExamples: readonly StyleCounterExample[],
): readonly StyleCounterExample[] {
  if (!Array.isArray(counterExamples)) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.counterExamples must be an array");
  }
  if (counterExamples.length > 32) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.counterExamples exceeds max 32 items");
  }
  return Object.freeze(
    counterExamples.map((ce) =>
      Object.freeze({
        id: assertIdentifier(normalizeSlug(ce.id), "counterExamples.id"),
        failureMode: assertNonEmptyString(ce.failureMode, "counterExamples.failureMode", 256),
        whyItRuinsIt: assertNonEmptyString(ce.whyItRuinsIt, "counterExamples.whyItRuinsIt", 512),
        triggerTags: sanitizeStringList(ce.triggerTags, "counterExamples.triggerTags", 32, 80, normalizeTag),
        slopSignatureId:
          ce.slopSignatureId === null ? null : assertIdentifier(normalizeSlug(ce.slopSignatureId), "slopSignatureId"),
        remediation: assertNonEmptyString(ce.remediation, "counterExamples.remediation", 512),
      }),
    ),
  );
}

function validateCrossDomainBridges(
  bridges: readonly CrossDomainBridge[],
  sourceStyleId: string,
  sourceDomain: TasteDomain,
): readonly CrossDomainBridge[] {
  if (!Array.isArray(bridges)) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.crossDomainBridges must be an array");
  }
  if (bridges.length > 24) {
    throw new TasteEngineError("INVALID_INPUT", "dossier.crossDomainBridges exceeds max 24 bridges");
  }
  const seen = new Set<string>();
  const out: CrossDomainBridge[] = [];
  for (const b of bridges) {
    const targetDomain = assertTasteDomain(b.targetDomain);
    if (targetDomain === sourceDomain) {
      throw new TasteEngineError(
        "INVALID_DOMAIN",
        `crossDomainBridge "${b.id}" must connect two distinct domains (got ${sourceDomain} -> ${targetDomain})`,
      );
    }
    const id = assertIdentifier(normalizeSlug(b.id), "crossDomainBridge.id");
    if (seen.has(id)) continue;
    seen.add(id);
    const axisEntries: Array<readonly [string, number]> = [];
    for (const rawKey of Object.keys(b.axisTransferMap).sort()) {
      const axis = assertAxisName(rawKey);
      const weight = assertFiniteInRange(b.axisTransferMap[rawKey], 0, 1, `bridge.${id}.axisTransferMap.${axis}`);
      axisEntries.push([axis, weight]);
    }
    out.push(
      Object.freeze({
        id,
        sourceStyleId,
        sourceDomain,
        targetDomain,
        targetStyleName: assertNonEmptyString(b.targetStyleName, "bridge.targetStyleName", 200),
        targetStyleId:
          b.targetStyleId === null ? null : assertIdentifier(normalizeSlug(b.targetStyleId), "bridge.targetStyleId"),
        sharedPrinciples: sanitizeStringList(b.sharedPrinciples, "bridge.sharedPrinciples", 16, 200),
        axisTransferMap: createSafeRecord(axisEntries),
        bridgeStrength: assertFiniteInRange(b.bridgeStrength, 0, 1, `bridge.${id}.bridgeStrength`, true),
        rationale: assertNonEmptyString(b.rationale, "bridge.rationale", 512),
      }),
    );
  }
  out.sort((a, b) => b.bridgeStrength - a.bridgeStrength || (a.id < b.id ? -1 : 1));
  return Object.freeze(out);
}

export function registerStyleDossier(
  graph: StyleMasteryGraph,
  dossier: StyleMasteryDossier,
): StyleMasteryGraph {
  const id = assertIdentifier(normalizeSlug(dossier.id), "dossier.id");
  const domain = assertTasteDomain(dossier.domain);
  const name = assertNonEmptyString(dossier.name, "dossier.name", 200);
  const summary = assertNonEmptyString(dossier.summary, "dossier.summary", 1024);
  const fixationScore = assertFiniteInRange(dossier.fixationScore, 0, 1, "dossier.fixationScore");
  const fixationLevel = fixationLevelForScore(fixationScore);
  const signatureVector = sanitizeAxisScores(dossier.signatureVector, "dossier.signatureVector", false);
  const coreGrammar = validateGrammarRules(dossier.coreGrammar);
  const lineage = validateLineage(dossier.lineage);
  const canonicalMasters = validateMasters(dossier.canonicalMasters);
  const technicalInvariants = validateTechnicalInvariants(dossier.technicalInvariants);
  const counterExamples = validateCounterExamples(dossier.counterExamples);
  const crossDomainBridges = validateCrossDomainBridges(dossier.crossDomainBridges, id, domain);
  const aliases = sanitizeStringList(dossier.aliases, "dossier.aliases", 24, 160);
  const evidenceVerdictIds = sanitizeStringList(dossier.evidenceVerdictIds, "dossier.evidenceVerdictIds", 256, 128);
  const tags = sanitizeStringList(dossier.tags, "dossier.tags", 64, 80, normalizeTag);
  const createdAt = canonicalTimestamp(dossier.createdAt);
  const updatedAt = canonicalTimestamp(dossier.updatedAt);

  const normalizedDossier: StyleMasteryDossier = Object.freeze({
    id,
    name,
    domain,
    summary,
    aliases,
    fixationLevel,
    fixationScore,
    signatureVector,
    coreGrammar,
    lineage,
    canonicalMasters,
    technicalInvariants,
    counterExamples,
    crossDomainBridges,
    evidenceVerdictIds,
    tags,
    createdAt,
    updatedAt,
  });

  const dossierEntries: Array<readonly [string, StyleMasteryDossier]> = [];
  for (const key of Object.keys(graph.dossiers)) {
    if (key === id) continue;
    const item = graph.dossiers[key];
    if (item !== undefined) dossierEntries.push([key, item]);
  }
  dossierEntries.push([id, normalizedDossier]);
  dossierEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const aliasMap = new Map<string, string>();
  for (const [, d] of dossierEntries) {
    aliasMap.set(normalizeLookupKey(d.id), d.id);
    aliasMap.set(normalizeLookupKey(d.name), d.id);
    for (const a of d.aliases) {
      const k = normalizeLookupKey(a);
      if (k.length > 0 && isSafeObjectKey(k)) aliasMap.set(k, d.id);
    }
  }
  const aliasEntries = Array.from(aliasMap.entries())
    .filter(([k]) => isSafeObjectKey(k))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  return Object.freeze({
    schema: STYLE_MASTERY_GRAPH_SCHEMA,
    dossiers: createSafeRecord(dossierEntries),
    aliasIndex: createSafeRecord(aliasEntries),
    updatedAt: updatedAt > graph.updatedAt ? updatedAt : graph.updatedAt,
  });
}

function synthesizeAxisSignature(
  manifold: TasteManifold,
  domain: TasteDomain,
  styleSlug: string,
  explicitVector?: Readonly<Record<string, number>>,
  templateVector?: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> {
  if (explicitVector !== undefined) {
    return sanitizeAxisScores(explicitVector, "request.signatureVector", false);
  }
  // Collect matching positive verdicts for this style if any exist in the manifold.
  const domainState = manifold.domains[domain];
  const styleVerdicts = domainState.verdicts.filter(
    (v) =>
      (v.stance === "love" || v.stance === "like") &&
      (v.styleId === styleSlug || v.tags.includes(normalizeTag(styleSlug))),
  );

  const merged = new Map<string, number>();
  if (templateVector !== undefined) {
    for (const [k, v] of Object.entries(templateVector)) merged.set(k, v);
  } else {
    const domainVec = getDomainTasteVector(manifold, domain);
    let hasSignal = false;
    for (const [k, v] of Object.entries(domainVec)) {
      if (Math.abs(v) > 0.01) hasSignal = true;
      merged.set(k, v);
    }
    if (!hasSignal) {
      // Unobserved cold-start custom style: neutral calibrated anchor on core axes.
      for (const axis of CORE_TASTE_AXES) {
        merged.set(axis, axis === "material_fidelity" || axis === "slop_aversion" ? 0.5 : 0.25);
      }
    }
  }

  if (styleVerdicts.length > 0) {
    const sums = new Map<string, number>();
    const counts = new Map<string, number>();
    for (const v of styleVerdicts) {
      for (const [axis, score] of Object.entries(v.axisScores)) {
        sums.set(axis, (sums.get(axis) ?? 0) + score * v.strength);
        counts.set(axis, (counts.get(axis) ?? 0) + v.strength);
      }
    }
    const blend = templateVector !== undefined ? 0.35 : 0.85;
    for (const [axis, total] of sums) {
      const wSum = counts.get(axis) ?? 1;
      const empMean = total / wSum;
      const base = merged.get(axis) ?? empMean;
      merged.set(axis, round6(clamp((1 - blend) * base + blend * empMean, -1, 1)));
    }
  }

  const entries = Array.from(merged.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return createSafeRecord(entries);
}

function synthesizeCustomGrammar(
  styleName: string,
  signatureVector: Readonly<Record<string, number>>,
): readonly StyleGrammarRule[] {
  const rankedAxes = Object.entries(signatureVector)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, 3);

  const rules: StyleGrammarRule[] = rankedAxes.map(([axis, score], idx) => {
    const pole = score >= 0 ? "high" : "low";
    return Object.freeze({
      id: `axis_${axis}_${pole}`,
      principle: `${styleName} anchors on ${pole} ${axis.replace(/_/g, " ")} (${score >= 0 ? "+" : ""}${score.toFixed(2)})`,
      mechanism: `Maintain ${axis.replace(/_/g, " ")} near ${score.toFixed(2)} across primary compositions and detail passes.`,
      axisAffinities: createSafeRecord([[axis, score]]),
      priority: idx === 0 ? "foundational" : idx === 1 ? "structural" : "accent",
    });
  });

  if (rules.length === 0) {
    rules.push(
      Object.freeze({
        id: "cohesive_craft_core",
        principle: `${styleName} prioritizes cohesive structural craft`,
        mechanism: "Enforce consistent proportion, tactile material honesty, and explicit anti-slop boundaries.",
        axisAffinities: createSafeRecord([["material_fidelity", 0.7], ["restraint", 0.6]]),
        priority: "foundational",
      }),
    );
  }
  return Object.freeze(rules);
}

function synthesizeCustomInvariants(
  styleName: string,
  signatureVector: Readonly<Record<string, number>>,
): readonly StyleTechnicalInvariant[] {
  const topAxes = Object.entries(signatureVector)
    .filter(([, val]) => Math.abs(val) >= 0.3)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, 2);

  if (topAxes.length === 0) {
    return Object.freeze([
      Object.freeze({
        id: "baseline_material_fidelity",
        rule: `${styleName} preserves consistent craft execution without generic shortcuts`,
        metricOrCheck: "material_fidelity >= 0.2",
        tolerance: "Verified against domain reference benchmarks",
        severity: "soft",
        axisBounds: freezeBound({ material_fidelity: { min: 0.2 } }),
      }),
    ]);
  }

  return Object.freeze(
    topAxes.map(([axis, val], index) => {
      const bound: AxisBound =
        val >= 0
          ? { min: round6(clamp(val - 0.35, -1, 1)) }
          : { max: round6(clamp(val + 0.35, -1, 1)) };
      return Object.freeze({
        id: `invariant_${axis}`,
        rule: `${styleName} requires ${axis.replace(/_/g, " ")} ${val >= 0 ? ">=" : "<="} ${(bound.min ?? bound.max ?? 0).toFixed(2)}`,
        metricOrCheck: `Evaluate candidate axis "${axis}" against bound`,
        tolerance: "+/- 0.35 axis tolerance from style signature",
        severity: index === 0 ? "hard" : "soft",
        axisBounds: freezeBound({ [axis]: bound }),
      });
    }),
  );
}

function synthesizeCounterExamplesFromManifold(
  manifold: TasteManifold,
  domain: TasteDomain,
  styleName: string,
): readonly StyleCounterExample[] {
  const slops = getDomainSlopSignatures(manifold, domain, true).slice(0, 4);
  if (slops.length === 0) {
    return Object.freeze([
      Object.freeze({
        id: "generic_template_slop",
        failureMode: `Generic uncalibrated clichés bolted onto ${styleName}`,
        whyItRuinsIt: "Dilutes structural grammar and destroys material fidelity.",
        triggerTags: Object.freeze(["generic_slop", "template_cliche"]),
        slopSignatureId: null,
        remediation: "Strip decorative shortcuts and return to core technical invariants.",
      }),
    ]);
  }
  return Object.freeze(
    slops.map((s) =>
      Object.freeze({
        id: `ruin_${s.id}`,
        failureMode: s.label,
        whyItRuinsIt: `Violates ${domain} anti-slop discipline (severity ${s.severity.toFixed(2)}) and collapses ${styleName}'s craft signal.`,
        triggerTags: s.triggerTags,
        slopSignatureId: s.id,
        remediation: `Eliminate ${s.label.toLowerCase()} and verify technical invariants before shipping.`,
      }),
    ),
  );
}

function discoverLatentBridges(
  sourceId: string,
  sourceDomain: TasteDomain,
  sourceVector: Readonly<Record<string, number>>,
  existingDossiers: readonly StyleMasteryDossier[],
  alreadyLinkedTargetIds: ReadonlySet<string>,
): readonly CrossDomainBridge[] {
  const candidates: Array<{
    readonly id: string;
    readonly name: string;
    readonly domain: TasteDomain;
    readonly signatureVector: Readonly<Record<string, number>>;
    readonly tags: readonly string[];
  }> = [];

  const seenIds = new Set<string>([sourceId]);
  for (const d of existingDossiers) {
    if (d.domain === sourceDomain || seenIds.has(d.id) || alreadyLinkedTargetIds.has(d.id)) continue;
    seenIds.add(d.id);
    candidates.push(d);
  }
  for (const tpl of RAW_BUILTIN_TEMPLATES) {
    if (tpl.domain === sourceDomain || seenIds.has(tpl.id) || alreadyLinkedTargetIds.has(tpl.id)) continue;
    seenIds.add(tpl.id);
    candidates.push(tpl);
  }

  const discovered: CrossDomainBridge[] = [];
  for (const target of candidates) {
    const sim = weightedCosineSimilarity(sourceVector, target.signatureVector);
    if (sim < 0.6) continue;

    // Identify strongest shared axes (both same sign and >= 0.4 magnitude).
    const transferEntries: Array<readonly [string, number]> = [];
    const sharedPrinciples: string[] = [];
    for (const axis of CORE_TASTE_AXES) {
      const a = sourceVector[axis];
      const b = target.signatureVector[axis];
      if (a === undefined || b === undefined) continue;
      if (a * b > 0 && Math.abs(a) >= 0.4 && Math.abs(b) >= 0.4) {
        const agreement = round6(clamp(Math.sqrt(Math.abs(a * b)), 0.1, 1));
        transferEntries.push([axis, agreement]);
        sharedPrinciples.push(
          `${a > 0 ? "high" : "low"} ${axis.replace(/_/g, " ")} resonance`,
        );
      }
    }
    if (transferEntries.length === 0) continue;

    const bridgeStrength = round6(clamp(sim * 0.9, 0.1, 0.95));
    discovered.push(
      Object.freeze({
        id: normalizeSlug(`latent_${sourceId}_to_${target.id}`),
        sourceStyleId: sourceId,
        sourceDomain,
        targetDomain: target.domain,
        targetStyleName: target.name,
        targetStyleId: target.id,
        sharedPrinciples: Object.freeze(sharedPrinciples.slice(0, 4)),
        axisTransferMap: createSafeRecord(transferEntries),
        bridgeStrength,
        rationale: `Latent axis isomorphism (${(sim * 100).toFixed(0)}% cosine resonance) linking ${sourceDomain} craft to ${target.domain} "${target.name}".`,
      }),
    );
  }

  discovered.sort((a, b) => b.bridgeStrength - a.bridgeStrength || (a.id < b.id ? -1 : 1));
  return Object.freeze(discovered.slice(0, 3));
}

/**
 * Build or deepen a structured StyleMasteryDossier when the user fixates on a style.
 * Matches canonical archetypes when present, grounds in the user's manifold & verdicts,
 * and computes cross-domain bridges automatically.
 */
export function fixateOnStyle(
  graph: StyleMasteryGraph,
  manifold: TasteManifold,
  request: FixateOnStyleRequest,
): FixateOnStyleResult {
  const styleName = assertNonEmptyString(request.styleName, "request.styleName", 200);
  const observedAt = canonicalTimestamp(request.observedAt);
  const intensity = assertFiniteInRange(request.intensity ?? 0.35, 0, 1, "request.intensity", true);

  const requestedDomain = request.domain === undefined ? undefined : assertTasteDomain(request.domain);
  const builtinMatch = lookupBuiltinStyleTemplate(request.id ?? styleName, requestedDomain);

  // Check if an existing dossier already exists in the graph by explicit ID, builtin ID, or alias.
  const lookupKey = normalizeLookupKey(styleName);
  const existingId =
    (request.id !== undefined ? graph.dossiers[normalizeSlug(request.id)]?.id : undefined) ??
    (builtinMatch !== null ? graph.dossiers[builtinMatch.id]?.id : undefined) ??
    graph.aliasIndex[lookupKey];
  const existing = existingId !== undefined ? graph.dossiers[existingId] : undefined;

  const domain =
    requestedDomain ??
    existing?.domain ??
    builtinMatch?.domain ??
    (() => {
      throw new TasteEngineError(
        "INVALID_DOMAIN",
        `domain is required when fixating on custom style "${styleName}"`,
      );
    })();

  const id =
    existing?.id ??
    (request.id !== undefined ? assertIdentifier(normalizeSlug(request.id), "request.id") : undefined) ??
    builtinMatch?.id ??
    assertIdentifier(normalizeSlug(styleName), "request.styleName");

  const signatureVector = synthesizeAxisSignature(
    manifold,
    domain,
    id,
    request.signatureVector ?? existing?.signatureVector,
    builtinMatch?.signatureVector,
  );

  // Evidence verdict IDs from request + matching manifold verdicts.
  const manifoldMatchingIds = manifold.domains[domain].verdicts
    .filter((v) => v.styleId === id || v.tags.includes(normalizeTag(id)))
    .map((v) => v.id);
  const evidenceVerdictIds = Array.from(
    new Set([
      ...(existing?.evidenceVerdictIds ?? []),
      ...(request.evidenceVerdictIds ?? []),
      ...manifoldMatchingIds,
    ]),
  ).slice(-256);

  const baseScore = existing?.fixationScore ?? 0.25;
  const evidenceBoost = Math.min(0.25, evidenceVerdictIds.length * 0.05);
  const nextScore = round6(
    clamp(
      existing === undefined
        ? Math.max(0.35, intensity + evidenceBoost)
        : baseScore + (1 - baseScore) * (intensity * 0.65 + evidenceBoost * 0.25),
      0.05,
      1.0,
    ),
  );
  const nextLevel = fixationLevelForScore(nextScore);

  const coreGrammar =
    request.coreGrammar ??
    existing?.coreGrammar ??
    builtinMatch?.coreGrammar ??
    synthesizeCustomGrammar(styleName, signatureVector);

  const lineage =
    request.lineage ??
    existing?.lineage ??
    builtinMatch?.lineage ??
    Object.freeze([
      Object.freeze({
        fromStyle: `${domain} craft tradition`,
        relation: "synthesizes" as const,
        era: "contemporary",
        contribution: `Distills user's ${domain} aesthetic DNA around ${styleName}.`,
      }),
    ]);

  const canonicalMasters =
    request.canonicalMasters ??
    existing?.canonicalMasters ??
    builtinMatch?.canonicalMasters ??
    Object.freeze([]);

  const technicalInvariants =
    request.technicalInvariants ??
    existing?.technicalInvariants ??
    builtinMatch?.technicalInvariants ??
    synthesizeCustomInvariants(styleName, signatureVector);

  const counterExamples =
    request.counterExamples ??
    existing?.counterExamples ??
    builtinMatch?.counterExamples ??
    synthesizeCounterExamplesFromManifold(manifold, domain, styleName);

  const explicitBridges: CrossDomainBridge[] = [
    ...(existing?.crossDomainBridges ?? []),
    ...(builtinMatch !== null && existing === undefined ? builtinMatch.crossDomainBridges : []),
    ...(request.crossDomainBridges ?? []).map((b) =>
      Object.freeze({
        ...b,
        sourceStyleId: id,
        sourceDomain: domain,
      }),
    ),
  ];

  const linkedTargets = new Set<string>();
  for (const b of explicitBridges) {
    if (b.targetStyleId !== null) linkedTargets.add(b.targetStyleId);
  }
  const latentBridges = discoverLatentBridges(
    id,
    domain,
    signatureVector,
    Object.values(graph.dossiers),
    linkedTargets,
  );

  // Deduplicate bridges by id, keeping explicit ahead of latent.
  const bridgeById = new Map<string, CrossDomainBridge>();
  for (const b of [...explicitBridges, ...latentBridges]) {
    if (!bridgeById.has(b.id)) bridgeById.set(b.id, b);
  }
  const allBridges = Array.from(bridgeById.values());

  const aliases = Array.from(
    new Set([
      ...(existing?.aliases ?? []),
      ...(builtinMatch?.aliases ?? []),
      ...(request.aliases ?? []),
      styleName,
    ]),
  ).slice(0, 24);

  const tags = Array.from(
    new Set([
      ...(existing?.tags ?? []),
      ...(builtinMatch?.tags ?? []),
      ...(request.tags ?? []),
      normalizeTag(id),
    ]),
  ).filter((t) => t.length > 0);

  const dossier: StyleMasteryDossier = Object.freeze({
    id,
    name: existing?.name ?? builtinMatch?.name ?? styleName,
    domain,
    summary:
      request.summary ??
      existing?.summary ??
      builtinMatch?.summary ??
      `User-fixated ${domain} aesthetic dossier capturing the structural grammar, invariants, and anti-patterns of ${styleName}.`,
    aliases: Object.freeze(aliases),
    fixationLevel: nextLevel,
    fixationScore: nextScore,
    signatureVector,
    coreGrammar,
    lineage,
    canonicalMasters,
    technicalInvariants,
    counterExamples,
    crossDomainBridges: Object.freeze(allBridges),
    evidenceVerdictIds: Object.freeze(evidenceVerdictIds),
    tags: Object.freeze(tags),
    createdAt: existing?.createdAt ?? observedAt,
    updatedAt: observedAt,
  });

  const nextGraph = registerStyleDossier(graph, dossier);
  const stored = nextGraph.dossiers[id]!;
  return Object.freeze({
    graph: nextGraph,
    dossier: stored,
    isNew: existing === undefined,
    matchedBuiltinTemplate: builtinMatch?.id ?? null,
    previousLevel: existing?.fixationLevel ?? null,
    discoveredBridges: latentBridges,
  });
}

/**
 * Scan manifold verdicts to detect emerging or active style fixations automatically.
 */
export function detectStyleFixations(
  manifold: TasteManifold,
  options: { readonly domain?: TasteDomain; readonly minPositiveMentions?: number } = {},
): readonly DetectedStyleFixation[] {
  const minMentions = options.minPositiveMentions ?? 2;
  if (!Number.isSafeInteger(minMentions) || minMentions < 1) {
    throw new TasteEngineError("INVALID_INPUT", "minPositiveMentions must be a positive integer");
  }
  const domainsToScan: readonly TasteDomain[] =
    options.domain !== undefined ? [assertTasteDomain(options.domain)] : TASTE_DOMAINS;

  const detected: DetectedStyleFixation[] = [];
  for (const domain of domainsToScan) {
    const verdicts = manifold.domains[domain].verdicts;
    const clusters = new Map<
      string,
      {
        positiveCount: number;
        totalMentions: number;
        verdictIds: string[];
        axisSums: Map<string, number>;
        axisWeights: Map<string, number>;
      }
    >();

    for (const v of verdicts) {
      const styleKeys = new Set<string>();
      if (v.styleId !== null) styleKeys.add(v.styleId);
      for (const tag of v.tags) {
        if (BUILTIN_ALIAS_LOOKUP.has(normalizeLookupKey(tag)) || tag.startsWith("style:")) {
          styleKeys.add(normalizeSlug(tag.replace(/^style:/, "")));
        }
      }
      const isPositive = v.stance === "love" || v.stance === "like";
      for (const key of styleKeys) {
        if (key.length === 0) continue;
        const entry = clusters.get(key) ?? {
          positiveCount: 0,
          totalMentions: 0,
          verdictIds: [],
          axisSums: new Map<string, number>(),
          axisWeights: new Map<string, number>(),
        };
        entry.totalMentions += 1;
        entry.verdictIds.push(v.id);
        if (isPositive) {
          entry.positiveCount += 1;
          const w = v.stance === "love" ? v.strength : v.strength * 0.65;
          for (const [axis, score] of Object.entries(v.axisScores)) {
            entry.axisSums.set(axis, (entry.axisSums.get(axis) ?? 0) + score * w);
            entry.axisWeights.set(axis, (entry.axisWeights.get(axis) ?? 0) + w);
          }
        }
        clusters.set(key, entry);
      }
    }

    for (const [styleId, c] of clusters) {
      if (c.positiveCount < minMentions) continue;
      const purity = c.positiveCount / Math.max(1, c.totalMentions);
      const fixationScore = round6(clamp(0.25 + 0.16 * c.positiveCount * purity, 0.25, 0.98));
      const centroidEntries: Array<readonly [string, number]> = [];
      for (const [axis, sum] of c.axisSums) {
        const w = c.axisWeights.get(axis) ?? 1;
        centroidEntries.push([axis, round6(clamp(sum / w, -1, 1))]);
      }
      centroidEntries.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      detected.push(
        Object.freeze({
          styleId,
          domain,
          positiveCount: c.positiveCount,
          totalMentions: c.totalMentions,
          fixationScore,
          suggestedLevel: fixationLevelForScore(fixationScore),
          evidenceVerdictIds: Object.freeze(c.verdictIds),
          centroidVector: createSafeRecord(centroidEntries),
        }),
      );
    }
  }

  detected.sort((a, b) => b.fixationScore - a.fixationScore || (a.styleId < b.styleId ? -1 : 1));
  return Object.freeze(detected);
}

/**
 * Evaluate a candidate against a StyleMasteryDossier's signature vector,
 * technical invariants, and ruinous counter-examples.
 */
export function evaluateCandidateAgainstDossier(
  dossier: StyleMasteryDossier,
  candidate: DossierEvaluationCandidate,
): DossierEvaluationResult {
  const axisScores = sanitizeAxisScores(candidate.axisScores, "candidate.axisScores", false);
  const candidateTags = new Set(
    sanitizeStringList(candidate.tags, "candidate.tags", 64, 80, normalizeTag),
  );

  const weights = DEFAULT_DOMAIN_AXIS_WEIGHTS[dossier.domain];
  const signatureAlignment = weightedCosineSimilarity(dossier.signatureVector, axisScores, weights);

  const passedInvariants: string[] = [];
  const violatedInvariants: Array<{ readonly id: string; readonly rule: string; readonly severity: "hard" | "soft" }> =
    [];

  for (const inv of dossier.technicalInvariants) {
    let violated = false;
    for (const [axis, bound] of Object.entries(inv.axisBounds)) {
      const value = Object.hasOwn(axisScores, axis) ? axisScores[axis] : undefined;
      if (value === undefined) continue;
      if (bound.min !== undefined && value < bound.min) violated = true;
      if (bound.max !== undefined && value > bound.max) violated = true;
    }
    if (violated) {
      violatedInvariants.push(Object.freeze({ id: inv.id, rule: inv.rule, severity: inv.severity }));
    } else {
      passedInvariants.push(inv.id);
    }
  }

  const triggeredCounterExamples: Array<{
    readonly id: string;
    readonly failureMode: string;
    readonly whyItRuinsIt: string;
  }> = [];
  for (const ce of dossier.counterExamples) {
    const matched = ce.triggerTags.some((t) => candidateTags.has(t));
    if (matched) {
      triggeredCounterExamples.push(
        Object.freeze({
          id: ce.id,
          failureMode: ce.failureMode,
          whyItRuinsIt: ce.whyItRuinsIt,
        }),
      );
    }
  }

  const baseAlignUnit = (signatureAlignment + 1) / 2;
  const hardViolations = violatedInvariants.filter((v) => v.severity === "hard").length;
  const softViolations = violatedInvariants.filter((v) => v.severity === "soft").length;
  const penalty =
    hardViolations * 0.25 + softViolations * 0.1 + triggeredCounterExamples.length * 0.35;
  const adherenceScore = round6(clamp(baseAlignUnit - penalty, 0, 1));

  return Object.freeze({
    dossierId: dossier.id,
    adherenceScore,
    signatureAlignment,
    passedInvariants: Object.freeze(passedInvariants),
    violatedInvariants: Object.freeze(violatedInvariants),
    triggeredCounterExamples: Object.freeze(triggeredCounterExamples),
  });
}

/**
 * Traverse cross-domain bridges originating from a style ID or domain,
 * optionally filtered to a target domain and minimum strength.
 */
export function findCrossDomainBridges(
  graph: StyleMasteryGraph,
  query: {
    readonly styleId?: string;
    readonly sourceDomain?: TasteDomain;
    readonly targetDomain?: TasteDomain;
    readonly minStrength?: number;
  } = {},
): readonly CrossDomainBridge[] {
  const minStrength = assertFiniteInRange(query.minStrength ?? 0.4, 0, 1, "query.minStrength");
  const targetDomain = query.targetDomain === undefined ? undefined : assertTasteDomain(query.targetDomain);
  const sourceDomain = query.sourceDomain === undefined ? undefined : assertTasteDomain(query.sourceDomain);

  let sourceDossiers: StyleMasteryDossier[];
  if (query.styleId !== undefined) {
    const normalized = normalizeSlug(query.styleId);
    const resolvedId = graph.dossiers[normalized]?.id ?? graph.aliasIndex[normalizeLookupKey(query.styleId)];
    if (resolvedId === undefined) {
      throw new TasteEngineError("STYLE_NOT_FOUND", `style dossier "${query.styleId}" not found in graph`);
    }
    const found = graph.dossiers[resolvedId];
    sourceDossiers = found === undefined ? [] : [found];
  } else {
    sourceDossiers = Object.values(graph.dossiers).filter(
      (d) => sourceDomain === undefined || d.domain === sourceDomain,
    );
  }

  const bridges: CrossDomainBridge[] = [];
  const seen = new Set<string>();
  for (const d of sourceDossiers) {
    for (const b of d.crossDomainBridges) {
      if (targetDomain !== undefined && b.targetDomain !== targetDomain) continue;
      if (b.bridgeStrength < minStrength) continue;
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      bridges.push(b);
    }
  }

  bridges.sort((a, b) => b.bridgeStrength - a.bridgeStrength || (a.id < b.id ? -1 : 1));
  return Object.freeze(bridges);
}

/**
 * Explicitly project aesthetic taste coordinates across a validated cross-domain bridge.
 * Preserves domain isolation: never mutates the manifold; returns an attenuated transfer vector
 * for cold-start discovery or cross-domain curation.
 */
export function projectTasteAcrossBridge(
  manifold: TasteManifold,
  bridge: CrossDomainBridge,
  options: { readonly attenuation?: number } = {},
): BridgeTransferProjection {
  const sourceDomain = assertTasteDomain(bridge.sourceDomain);
  const targetDomain = assertTasteDomain(bridge.targetDomain);
  if (sourceDomain === targetDomain) {
    throw new TasteEngineError("INVALID_DOMAIN", "cross-domain bridge requires distinct source and target domains");
  }
  const attenuation = assertFiniteInRange(options.attenuation ?? 0.65, 0, 1, "options.attenuation", true);
  const transferStrength = round6(clamp(bridge.bridgeStrength * attenuation, 0, 1));
  const sourceVec = getDomainTasteVector(manifold, sourceDomain);

  const entries: Array<readonly [string, number]> = [];
  for (const [axis, transferWeight] of Object.entries(bridge.axisTransferMap).sort((a, b) =>
    a[0] < b[0] ? -1 : 1,
  )) {
    const sourceVal = sourceVec[axis];
    if (sourceVal === undefined) continue;
    const projected = round6(clamp(sourceVal * transferWeight * transferStrength, -1, 1));
    entries.push([axis, projected]);
  }

  return Object.freeze({
    bridgeId: bridge.id,
    sourceDomain,
    targetDomain,
    targetStyleName: bridge.targetStyleName,
    transferStrength,
    projectedVector: createSafeRecord(entries),
    sharedPrinciples: bridge.sharedPrinciples,
    rationale: bridge.rationale,
  });
}
