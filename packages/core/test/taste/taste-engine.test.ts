import { describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CORE_TASTE_AXES,
  TASTE_DOMAINS,
  TasteEngineError,
  computeDiscoveryMetrics,
  createDiscoveryTracker,
  createStyleMasteryGraph,
  createTasteEngineState,
  createTasteManifold,
  deserializeTasteEngineState,
  detectStyleFixations,
  evaluateCandidateAgainstDossier,
  findCrossDomainBridges,
  fixateEngineStyle,
  fixateOnStyle,
  getDomainSlopSignatures,
  getDomainTasteVector,
  getEngineDiscoveryMetrics,
  lookupBuiltinStyleTemplate,
  predictAndTrackReaction,
  predictReaction,
  projectTasteAcrossBridge,
  rankAndTrackDiscoveries,
  rankFrontierDiscoveries,
  readTasteEngineSnapshotFile,
  reconcileDiscoveryVerdict,
  recordEngineVerdict,
  recordPrediction,
  recordTasteVerdict,
  registerSlopSignature,
  serializeTasteEngineState,
  summarizeDomainManifold,
  weightedCosineSimilarity,
  writeTasteEngineSnapshotFile,
  type DiscoveryCandidate,
  type TasteVerdictInput,
} from "../../src/taste";

function createPrivateTempDir(prefix = "kizuki-taste-test-"): {
  readonly path: string;
  readonly dispose: () => void;
} {
  const baseRoot = process.env["TMPDIR"] && process.env["TMPDIR"].startsWith(homedir())
    ? process.env["TMPDIR"]
    : join(homedir(), ".cache", "kizuki-taste-tmp");
  mkdirSync(baseRoot, { recursive: true, mode: 0o700 });
  chmodSync(baseRoot, 0o700);
  const dir = mkdtempSync(join(baseRoot, prefix));
  chmodSync(dir, 0o700);
  return {
    path: dir,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("Latent Taste DNA Manifold (manifold.ts)", () => {
  test("initializes all 7 canonical domains with 7 core axes, neutral means, and canonApprovalQueue=false", () => {
    const manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    expect(manifold.canonApprovalQueue).toBe(false);
    expect(Object.keys(manifold.domains).sort()).toEqual([...TASTE_DOMAINS].sort());

    for (const domain of TASTE_DOMAINS) {
      const state = manifold.domains[domain];
      expect(Object.keys(state.axes).sort()).toEqual([...CORE_TASTE_AXES].sort());
      for (const axis of CORE_TASTE_AXES) {
        expect(state.axes[axis]?.mean).toBe(0);
        expect(state.axes[axis]?.observations).toBe(0);
        expect(state.axes[axis]?.weight).toBeGreaterThan(0);
      }
    }
  });

  test("converges online via Bayesian/EMA updates on positive verdicts and contracts uncertainty", () => {
    let manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    const initialVar = manifold.domains.ui.axes["restraint"]!.variance;
    const initialWeight = manifold.domains.ui.axes["restraint"]!.weight;

    for (let i = 0; i < 6; i += 1) {
      const res = recordTasteVerdict(manifold, {
        id: `v-ui-pos-${i}`,
        domain: "ui",
        candidateId: `linear-screen-${i}`,
        label: `Minimal Dark Screen ${i}`,
        stance: "love",
        axisScores: {
          restraint: 0.92,
          density: 0.55,
          contrast: 0.75,
          material_fidelity: 0.88,
          slop_aversion: 0.95,
        },
        highlightedAxes: ["restraint"],
        observedAt: `2026-12-14T01:0${i}:00Z`,
      });
      expect(res.duplicate).toBe(false);
      manifold = res.manifold;
    }

    const restraint = manifold.domains.ui.axes["restraint"]!;
    expect(restraint.mean).toBeGreaterThan(0.8);
    expect(restraint.variance).toBeLessThan(initialVar);
    expect(restraint.weight).toBeGreaterThan(initialWeight);
    expect(restraint.observations).toBe(6);

    // Strict domain isolation: film_anime remains untouched.
    expect(manifold.domains.film_anime.axes["restraint"]!.mean).toBe(0);
    expect(manifold.domains.film_anime.verdicts.length).toBe(0);
  });

  test("repels from rejected poles without corrupting neutral axes and inflates variance on surprise", () => {
    let manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });

    // Establish strong positive restraint preference (+0.85) and contrast (+0.7).
    for (let i = 0; i < 4; i += 1) {
      manifold = recordTasteVerdict(manifold, {
        id: `v-seed-${i}`,
        domain: "writing",
        candidateId: `essay-${i}`,
        label: `Crisp Essay ${i}`,
        stance: "love",
        axisScores: { restraint: 0.9, contrast: 0.75 },
        observedAt: `2026-12-14T01:0${i}:00Z`,
      }).manifold;
    }

    const beforeContrast = manifold.domains.writing.axes["contrast"]!.mean;
    const beforeRestraintVar = manifold.domains.writing.axes["restraint"]!.variance;

    // Reject a noisy, bloated piece (restraint=-0.9) that is neutral on contrast (0.0).
    const expectedReject = recordTasteVerdict(manifold, {
      id: "v-expected-reject",
      domain: "writing",
      candidateId: "bloated-post",
      label: "Bloated AI Post",
      stance: "reject",
      axisScores: { restraint: -0.9, contrast: 0.0 },
      antiPatterns: ["em_dash_filler", "throat_clearing"],
      observedAt: "2026-12-14T01:10:00Z",
    });

    // Neutral axis (contrast=0) must NOT be dragged toward zero by a negative verdict.
    expect(expectedReject.manifold.domains.writing.axes["contrast"]!.mean).toBe(beforeContrast);
    // Rejecting negative restraint reinforces positive restraint and registers anti-patterns + slop_aversion.
    expect(expectedReject.manifold.domains.writing.axes["restraint"]!.mean).toBeGreaterThan(0.75);
    expect(expectedReject.manifold.domains.writing.axes["slop_aversion"]!.mean).toBeGreaterThan(0.3);
    expect(expectedReject.slopUpdates.map((s) => s.id).sort()).toEqual(["em_dash_filler", "throat_clearing"]);

    // Now simulate a high-surprise rejection of a high-restraint piece -> pulls mean down & inflates variance.
    const surpriseReject = recordTasteVerdict(expectedReject.manifold, {
      id: "v-surprise-reject",
      domain: "writing",
      candidateId: "sterile-empty-page",
      label: "Overly Sterile Fragment",
      stance: "reject",
      axisScores: { restraint: 0.95 },
      observedAt: "2026-12-14T01:12:00Z",
    });

    expect(surpriseReject.surprise).toBeGreaterThan(1.0);
    expect(surpriseReject.manifold.domains.writing.axes["restraint"]!.mean).toBeLessThan(
      expectedReject.manifold.domains.writing.axes["restraint"]!.mean,
    );
    expect(surpriseReject.manifold.domains.writing.axes["restraint"]!.variance).toBeGreaterThan(
      beforeRestraintVar,
    );
  });

  test("adapts under sustained taste drift via forgetting factor and handles mixed verdicts", () => {
    let manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });

    // Phase 1: user loves airy low-density UI (-0.85) for 10 verdicts.
    for (let i = 0; i < 10; i += 1) {
      manifold = recordTasteVerdict(manifold, {
        id: `p1-${i}`,
        domain: "ui",
        candidateId: `airy-${i}`,
        label: `Airy UI ${i}`,
        stance: "love",
        axisScores: { density: -0.85 },
        observedAt: `2026-12-14T01:${String(i).padStart(2, "0")}:00Z`,
      }).manifold;
    }
    expect(manifold.domains.ui.axes["density"]!.mean).toBeLessThan(-0.7);

    // Mixed verdict preserves mean while nudging variance up.
    const preMixMean = manifold.domains.ui.axes["density"]!.mean;
    const preMixVar = manifold.domains.ui.axes["density"]!.variance;
    const mixedRes = recordTasteVerdict(manifold, {
      id: "p-mixed",
      domain: "ui",
      candidateId: "airy-mixed",
      label: "Somewhat Sparse UI",
      stance: "mixed",
      axisScores: { density: -0.8 },
      observedAt: "2026-12-14T01:20:00Z",
    });
    expect(mixedRes.manifold.domains.ui.axes["density"]!.mean).toBe(preMixMean);
    expect(mixedRes.manifold.domains.ui.axes["density"]!.variance).toBeGreaterThan(preMixVar);
    manifold = mixedRes.manifold;

    // Phase 2: taste shifts strongly to high-density Bloomberg/Linear telemetry (+0.85).
    for (let i = 0; i < 10; i += 1) {
      manifold = recordTasteVerdict(manifold, {
        id: `p2-${i}`,
        domain: "ui",
        candidateId: `dense-${i}`,
        label: `Dense Telemetry ${i}`,
        stance: "love",
        axisScores: { density: 0.85 },
        observedAt: `2026-12-14T02:${String(i).padStart(2, "0")}:00Z`,
      }).manifold;
    }
    expect(manifold.domains.ui.axes["density"]!.mean).toBeGreaterThan(0.5);
  });

  test("enforces idempotency, conflict tracking, auto-veto slop escalation, and graceful redemption", () => {
    let manifold = createTasteManifold({
      now: "2026-12-14T00:00:00Z",
      hyperparameters: { autoVetoRejections: 3 },
    });

    const v1: TasteVerdictInput = {
      id: "verdict-fixed-1",
      domain: "ui",
      candidateId: "card-soup-1",
      label: "Glow Card Soup 1",
      stance: "reject",
      axisScores: { restraint: -0.8 },
      antiPatterns: ["generic_glow_blobs"],
      observedAt: "2026-12-14T01:00:00Z",
    };

    const first = recordTasteVerdict(manifold, v1);
    const replay = recordTasteVerdict(first.manifold, v1);
    expect(replay.duplicate).toBe(true);
    expect(replay.manifold).toBe(first.manifold);

    // Same verdict id with modified payload throws VERDICT_ID_CONFLICT.
    expect(() =>
      recordTasteVerdict(first.manifold, { ...v1, stance: "love" }),
    ).toThrow(TasteEngineError);

    // Escalate anti-pattern across 3 rejections -> auto-promotes to hard veto.
    manifold = first.manifold;
    manifold = recordTasteVerdict(manifold, {
      id: "verdict-fixed-2",
      domain: "ui",
      candidateId: "card-soup-2",
      label: "Glow Card Soup 2",
      stance: "reject",
      axisScores: { restraint: -0.85 },
      antiPatterns: ["generic_glow_blobs"],
      observedAt: "2026-12-14T01:05:00Z",
    }).manifold;
    const third = recordTasteVerdict(manifold, {
      id: "verdict-fixed-3",
      domain: "ui",
      candidateId: "card-soup-3",
      label: "Glow Card Soup 3",
      stance: "reject",
      axisScores: { restraint: -0.9 },
      antiPatterns: ["generic_glow_blobs"],
      observedAt: "2026-12-14T01:10:00Z",
    });
    const sig = third.manifold.domains.ui.slopSignatures["generic_glow_blobs"]!;
    expect(sig.rejectionCount).toBe(3);
    expect(sig.veto).toBe(true);

    // Conflict detection when same candidate gets opposite stance + softening on love.
    const conflictRes = recordTasteVerdict(third.manifold, {
      id: "verdict-conflict",
      domain: "ui",
      candidateId: "card-soup-3",
      label: "Glow Card Soup 3 (Revisited)",
      stance: "love",
      axisScores: { restraint: 0.2 },
      antiPatterns: ["generic_glow_blobs"],
      observedAt: "2026-12-14T01:15:00Z",
    });
    expect(conflictRes.conflictDetected).toBe(true);
    expect(conflictRes.manifold.domains.ui.conflicts.length).toBe(1);
    expect(conflictRes.manifold.domains.ui.conflicts[0]?.candidateId).toBe("card-soup-3");
    expect(conflictRes.manifold.domains.ui.slopSignatures["generic_glow_blobs"]!.severity).toBeLessThan(
      sig.severity,
    );
  });

  test("supports custom axes and preserves caller input immutability", () => {
    const manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    const scores = { restraint: 0.8, grain_warmth: 0.9 };
    const tags = ["35mm", "halation"];
    const res = recordTasteVerdict(manifold, {
      domain: "film_anime",
      candidateId: "patlabor-2",
      label: "Patlabor 2 Night Bridge",
      stance: "love",
      axisScores: scores,
      tags,
      observedAt: "2026-12-14T01:00:00Z",
    });

    // Mutate caller inputs after call.
    scores.grain_warmth = -1;
    tags.push("tampered");

    expect(res.manifold.domains.film_anime.axes["grain_warmth"]!.mean).toBeGreaterThan(0.5);
    expect(res.verdict.tags).toEqual(["35mm", "halation"]);
    expect(summarizeDomainManifold(res.manifold, "film_anime").verdictCount).toBe(1);
  });
});

describe("Deep Style Mastery Graph (mastery.ts)", () => {
  test("builds structured dossiers for canonical fixations: Linear UI, 90s cel anime satsuei, Brutalist Swiss typography", () => {
    const manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    let graph = createStyleMasteryGraph({ now: "2026-12-14T00:00:00Z" });

    const targets = [
      { styleName: "Linear dark-mode UI", expectedId: "linear-dark-mode-ui", expectedDomain: "ui" },
      {
        styleName: "90s cel-shaded anime satsuei",
        expectedId: "90s-cel-shaded-anime-satsuei",
        expectedDomain: "film_anime",
      },
      {
        styleName: "Brutalist Swiss typography",
        expectedId: "brutalist-swiss-typography",
        expectedDomain: "writing",
      },
    ] as const;

    for (const target of targets) {
      const fix = fixateOnStyle(graph, manifold, {
        styleName: target.styleName,
        intensity: 0.45,
        observedAt: "2026-12-14T02:00:00Z",
      });
      expect(fix.isNew).toBe(true);
      expect(fix.matchedBuiltinTemplate).toBe(target.expectedId);
      expect(fix.dossier.domain).toBe(target.expectedDomain);
      expect(fix.dossier.coreGrammar.length).toBeGreaterThanOrEqual(3);
      expect(fix.dossier.lineage.length).toBeGreaterThanOrEqual(2);
      expect(fix.dossier.canonicalMasters.length).toBeGreaterThanOrEqual(2);
      expect(fix.dossier.technicalInvariants.length).toBeGreaterThanOrEqual(2);
      expect(fix.dossier.counterExamples.length).toBeGreaterThanOrEqual(2);
      expect(fix.dossier.crossDomainBridges.length).toBeGreaterThanOrEqual(2);
      graph = fix.graph;
    }

    // Repeated fixation via alias deepens fixationLevel toward deep_mastery / canonical.
    const deep1 = fixateOnStyle(graph, manifold, {
      styleName: "linear dark mode",
      intensity: 0.7,
      observedAt: "2026-12-14T02:05:00Z",
    });
    expect(deep1.isNew).toBe(false);
    expect(deep1.dossier.id).toBe("linear-dark-mode-ui");
    expect(deep1.dossier.fixationScore).toBeGreaterThan(0.65);
    expect(["deep_mastery", "canonical"]).toContain(deep1.dossier.fixationLevel);

    // Builtin lookup returns null for domain mismatch.
    expect(lookupBuiltinStyleTemplate("Linear dark-mode UI", "music")).toBeNull();
  });

  test("synthesizes a complete grounded dossier for novel custom styles and discovers latent cross-domain bridges", () => {
    let manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    manifold = registerSlopSignature(manifold, {
      id: "vinyl_wood_veneer",
      label: "Plastic Faux Timber Veneer",
      domain: "architecture",
      severity: 0.85,
      triggerTags: ["faux_wood_vinyl"],
    });
    manifold = recordTasteVerdict(manifold, {
      domain: "architecture",
      candidateId: "machiya-1",
      label: "Kyoto Machiya Courtyard",
      stance: "love",
      styleId: "kyoto-machiya-timber-joinery",
      axisScores: {
        restraint: 0.9,
        material_fidelity: 0.96,
        contrast: 0.72,
        rhythm: 0.86,
        slop_aversion: 0.92,
      },
      observedAt: "2026-12-14T01:00:00Z",
    }).manifold;

    const graph = createStyleMasteryGraph({ now: "2026-12-14T00:00:00Z" });
    const fix = fixateOnStyle(graph, manifold, {
      styleName: "Kyoto Machiya Timber Joinery",
      domain: "architecture",
      intensity: 0.55,
      observedAt: "2026-12-14T01:10:00Z",
    });

    expect(fix.matchedBuiltinTemplate).toBeNull();
    expect(fix.dossier.id).toBe("kyoto_machiya_timber_joinery");
    expect(fix.dossier.coreGrammar.length).toBeGreaterThanOrEqual(2);
    expect(fix.dossier.technicalInvariants.length).toBeGreaterThanOrEqual(1);
    expect(fix.dossier.counterExamples.some((c) => c.slopSignatureId === "vinyl_wood_veneer")).toBe(true);
    // High restraint + material_fidelity automatically discovers latent cross-domain bridges!
    expect(fix.discoveredBridges.length).toBeGreaterThan(0);
    expect(fix.discoveredBridges.every((b) => b.targetDomain !== "architecture")).toBe(true);
  });

  test("evaluates candidates against invariants & counter-examples and projects taste across cross-domain bridges", () => {
    let manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    manifold = recordTasteVerdict(manifold, {
      domain: "ui",
      candidateId: "linear-1",
      label: "Linear Command Bar",
      stance: "love",
      styleId: "linear-dark-mode-ui",
      axisScores: {
        restraint: 0.92,
        material_fidelity: 0.88,
        contrast: 0.75,
        rhythm: 0.85,
        slop_aversion: 0.95,
      },
      observedAt: "2026-12-14T01:00:00Z",
    }).manifold;
    manifold = recordTasteVerdict(manifold, {
      domain: "ui",
      candidateId: "linear-2",
      label: "Linear Issue List",
      stance: "love",
      styleId: "linear-dark-mode-ui",
      axisScores: {
        restraint: 0.9,
        material_fidelity: 0.86,
        contrast: 0.7,
        rhythm: 0.82,
        slop_aversion: 0.92,
      },
      observedAt: "2026-12-14T01:05:00Z",
    }).manifold;

    // Automatic fixation detection from manifold verdict history.
    const detected = detectStyleFixations(manifold, { minPositiveMentions: 2 });
    expect(detected.length).toBe(1);
    expect(detected[0]?.styleId).toBe("linear-dark-mode-ui");

    const fix = fixateOnStyle(createStyleMasteryGraph({ now: "2026-12-14T00:00:00Z" }), manifold, {
      styleName: "Linear dark-mode UI",
      observedAt: "2026-12-14T01:10:00Z",
    });

    // Clean high-craft candidate passes all invariants.
    const goodEval = evaluateCandidateAgainstDossier(fix.dossier, {
      axisScores: {
        restraint: 0.88,
        density: 0.55,
        contrast: 0.72,
        material_fidelity: 0.85,
        rhythm: 0.8,
        slop_aversion: 0.9,
      },
      tags: ["hairline_borders"],
    });
    expect(goodEval.violatedInvariants.length).toBe(0);
    expect(goodEval.triggeredCounterExamples.length).toBe(0);
    expect(goodEval.adherenceScore).toBeGreaterThan(0.85);

    // Sloppy candidate violates hard invariants and triggers counter-example.
    const badEval = evaluateCandidateAgainstDossier(fix.dossier, {
      axisScores: {
        restraint: -0.4,
        contrast: 0.98,
        material_fidelity: 0.1,
        rhythm: 0.1,
      },
      tags: ["glow_blobs", "pill_badge_soup"],
    });
    expect(badEval.violatedInvariants.length).toBeGreaterThanOrEqual(2);
    expect(badEval.triggeredCounterExamples.length).toBe(2);
    expect(badEval.adherenceScore).toBeLessThan(0.2);

    // Cross-domain bridge projection to architecture preserves manifold domain isolation.
    const archBridges = findCrossDomainBridges(fix.graph, {
      styleId: "linear-dark-mode-ui",
      targetDomain: "architecture",
    });
    expect(archBridges.length).toBeGreaterThanOrEqual(1);
    const projection = projectTasteAcrossBridge(manifold, archBridges[0]!);
    expect(projection.targetDomain).toBe("architecture");
    expect(projection.projectedVector["restraint"]).toBeGreaterThan(0.3);
    // Manifold's architecture domain itself remains strictly isolated at 0.
    expect(getDomainTasteVector(manifold, "architecture")["restraint"]).toBe(0);
  });
});

describe("Predictive Frontier Discovery & Hit-Rate Calibration (discovery.ts)", () => {
  function buildAnimeManifold() {
    let manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });
    manifold = registerSlopSignature(manifold, {
      id: "ai_60fps_interpolation",
      label: "60fps AI Frame Interpolation",
      domain: "film_anime",
      severity: 0.96,
      veto: true,
      triggerTags: ["60fps_interpolation", "optical_flow_slop"],
    });
    manifold = registerSlopSignature(manifold, {
      id: "plastic_cg_shading",
      label: "Plastic Airbrush CG",
      domain: "film_anime",
      severity: 0.72,
      veto: false,
      triggerTags: ["plastic_cg"],
      axisBounds: { material_fidelity: { max: -0.5 } },
    });
    manifold = registerSlopSignature(manifold, {
      id: "global_ai_watermarked_slop",
      label: "Generic Uncalibrated Slop",
      domain: "global",
      severity: 0.8,
      veto: false,
      triggerTags: ["generic_slop"],
    });

    const seeds: readonly TasteVerdictInput[] = [
      {
        id: "a1",
        domain: "film_anime",
        candidateId: "ghost-in-the-shell-95",
        label: "Ghost in the Shell (1995)",
        stance: "love",
        styleId: "90s-cel-shaded-anime-satsuei",
        axisScores: {
          restraint: 0.6,
          density: 0.8,
          rhythm: 0.9,
          contrast: 0.85,
          material_fidelity: 0.95,
          novelty: 0.6,
          slop_aversion: 0.92,
        },
        observedAt: "2026-12-14T01:00:00Z",
      },
      {
        id: "a2",
        domain: "film_anime",
        candidateId: "patlabor-2-93",
        label: "Patlabor 2 (1993)",
        stance: "love",
        styleId: "90s-cel-shaded-anime-satsuei",
        axisScores: {
          restraint: 0.7,
          density: 0.72,
          rhythm: 0.88,
          contrast: 0.82,
          material_fidelity: 0.96,
          novelty: 0.55,
          slop_aversion: 0.95,
        },
        observedAt: "2026-12-14T01:05:00Z",
      },
      {
        id: "a3",
        domain: "film_anime",
        candidateId: "generic-isekai-cg",
        label: "Generic Low-Budget CG Isekai",
        stance: "reject",
        axisScores: {
          restraint: -0.6,
          density: -0.4,
          rhythm: -0.7,
          contrast: -0.5,
          material_fidelity: -0.9,
          novelty: -0.8,
          slop_aversion: -0.8,
        },
        observedAt: "2026-12-14T01:10:00Z",
      },
    ];

    for (const s of seeds) manifold = recordTasteVerdict(manifold, s).manifold;
    return manifold;
  }

  test("scores candidates by cosine alignment + novelty-at-the-edge bonus - slop penalty with hard veto", () => {
    const manifold = buildAnimeManifold();

    // 1. Exact near-clone of Ghost in the Shell (aligned, but minimal novelty distance).
    const cloneCandidate: DiscoveryCandidate = {
      id: "gits-clone",
      domain: "film_anime",
      title: "GITS Clone Study",
      axisScores: {
        restraint: 0.6,
        density: 0.8,
        rhythm: 0.9,
        contrast: 0.85,
        material_fidelity: 0.95,
        novelty: 0.6,
        slop_aversion: 0.92,
      },
    };

    // 2. Frontier gem: strong cosine alignment on core craft pillars, yet meaningfully fresh on novelty/restraint edge!
    const frontierGem: DiscoveryCandidate = {
      id: "angels-egg-85",
      domain: "film_anime",
      title: "Angel's Egg (1985)",
      axisScores: {
        restraint: 0.95,
        density: 0.15,
        rhythm: 0.94,
        contrast: 0.92,
        material_fidelity: 0.98,
        novelty: 0.92,
        slop_aversion: 0.96,
      },
      styleId: "90s-cel-shaded-anime-satsuei",
    };

    // 3. Alienated opposite candidate: far distance, negative cosine -> ZERO novelty bonus!
    const alienated: DiscoveryCandidate = {
      id: "noisy-hyper-slop",
      domain: "film_anime",
      title: "Hyper-saturated Flash Montage",
      axisScores: {
        restraint: -0.9,
        density: -0.7,
        rhythm: -0.85,
        contrast: -0.6,
        material_fidelity: -0.8,
        novelty: 0.9,
        slop_aversion: -0.8,
      },
    };

    // 4. Vetoed slop: even with +0.95 cosine alignment, hard veto forces REJECT.
    const vetoedRemaster: DiscoveryCandidate = {
      id: "gits-60fps-ai-upscale",
      domain: "film_anime",
      title: "GITS 60fps AI Interpolated Remaster",
      axisScores: {
        restraint: 0.62,
        density: 0.8,
        rhythm: 0.9,
        contrast: 0.85,
        material_fidelity: 0.94,
        novelty: 0.5,
        slop_aversion: 0.9,
      },
      tags: ["60fps_interpolation"],
    };

    const predClone = predictReaction(manifold, cloneCandidate, { now: "2026-12-14T02:00:00Z" });
    const predFrontier = predictReaction(manifold, frontierGem, { now: "2026-12-14T02:00:00Z" });
    const predAlien = predictReaction(manifold, alienated, { now: "2026-12-14T02:00:00Z" });
    const predVeto = predictReaction(manifold, vetoedRemaster, { now: "2026-12-14T02:00:00Z" });

    expect(predFrontier.predictedVerdict).toBe("love");
    expect(predFrontier.scoreBreakdown.noveltyEdgeBonus).toBeGreaterThan(
      predClone.scoreBreakdown.noveltyEdgeBonus,
    );
    expect(predFrontier.whyYouWillLoveIt.length).toBeGreaterThan(0);
    expect(predFrontier.falsifiableClaim).toContain("Predict LOVE");

    expect(predAlien.scoreBreakdown.cosineAlignment).toBeLessThan(0);
    expect(predAlien.scoreBreakdown.noveltyEdgeBonus).toBe(0);
    expect(predAlien.predictedVerdict).toBe("reject");

    expect(predVeto.scoreBreakdown.vetoed).toBe(true);
    expect(predVeto.predictedVerdict).toBe("reject");
    expect(predVeto.confidence).toBeGreaterThanOrEqual(0.82);
    expect(predVeto.riskFactors.some((r) => r.includes("HARD VETO"))).toBe(true);

    // Domain isolation: film_anime veto tag does NOT veto a music candidate, whereas global slop DOES penalize music.
    const musicClean = predictReaction(manifold, {
      id: "music-1",
      domain: "music",
      title: "Dub Track 60fps Tag Test",
      axisScores: { rhythm: 0.8, material_fidelity: 0.8 },
      tags: ["60fps_interpolation"],
    });
    expect(musicClean.scoreBreakdown.vetoed).toBe(false);
    expect(musicClean.scoreBreakdown.slopPenalty).toBe(0);
    expect(musicClean.confidence).toBeLessThan(0.5); // Cold-start music domain honesty!

    const musicGlobalSlop = predictReaction(manifold, {
      id: "music-slop",
      domain: "music",
      title: "Generic Slop Loop",
      axisScores: { rhythm: 0.8, material_fidelity: 0.8 },
      tags: ["generic_slop"],
    });
    expect(musicGlobalSlop.scoreBreakdown.slopPenalty).toBeGreaterThan(0.3);
  });

  test("ranks unseen frontier discoveries, excludes seen/vetoed on request, and supports MMR diversity", () => {
    const manifold = buildAnimeManifold();

    const candidates: readonly DiscoveryCandidate[] = [
      // Already seen in buildAnimeManifold -> excluded by default.
      {
        id: "ghost-in-the-shell-95",
        domain: "film_anime",
        title: "Ghost in the Shell (1995)",
        axisScores: { material_fidelity: 0.95, rhythm: 0.9, contrast: 0.85 },
      },
      // Two near-identical high-scoring clones.
      {
        id: "jin-roh-a",
        domain: "film_anime",
        title: "Jin-Roh Cut A",
        axisScores: {
          restraint: 0.85,
          density: 0.55,
          rhythm: 0.9,
          contrast: 0.9,
          material_fidelity: 0.96,
          novelty: 0.8,
          slop_aversion: 0.95,
        },
      },
      {
        id: "jin-roh-b",
        domain: "film_anime",
        title: "Jin-Roh Cut B (Clone)",
        axisScores: {
          restraint: 0.84,
          density: 0.56,
          rhythm: 0.9,
          contrast: 0.89,
          material_fidelity: 0.96,
          novelty: 0.79,
          slop_aversion: 0.95,
        },
      },
      // Diverse aligned frontier pick (more minimal/spacious density, stronger novelty).
      {
        id: "texhnolyze-ep1",
        domain: "film_anime",
        title: "Texhnolyze Ep 1",
        axisScores: {
          restraint: 0.98,
          density: -0.45,
          rhythm: 0.88,
          contrast: 0.95,
          material_fidelity: 0.9,
          novelty: 0.95,
          slop_aversion: 0.95,
        },
      },
      // Vetoed slop.
      {
        id: "interpolated-slop",
        domain: "film_anime",
        title: "60fps Interpolated Clip",
        axisScores: { material_fidelity: 0.9, rhythm: 0.9 },
        tags: ["60fps_interpolation"],
      },
    ];

    const standard = rankFrontierDiscoveries(manifold, candidates, {
      domain: "film_anime",
      excludeVetoed: true,
    });
    expect(standard.excludedSeenCount).toBe(1);
    expect(standard.vetoedCount).toBe(1);
    expect(standard.ranked.map((r) => r.candidate.id)).not.toContain("ghost-in-the-shell-95");
    expect(standard.ranked.map((r) => r.candidate.id)).not.toContain("interpolated-slop");
    expect(standard.ranked.length).toBe(3);
    expect(standard.ranked[0]!.rank).toBe(1);

    // With MMR diversity weight, top-2 picks diversify away from selecting both clones back-to-back.
    const diverse = rankFrontierDiscoveries(manifold, candidates, {
      domain: "film_anime",
      excludeVetoed: true,
      diversityWeight: 0.45,
      limit: 2,
    });
    expect(diverse.ranked.length).toBe(2);
    const top2Ids = diverse.ranked.map((r) => r.candidate.id);
    expect(top2Ids).toContain("texhnolyze-ep1");
  });

  test("tracks falsifiable pre-show predictions and computes discoveryHitRate, Brier score, and error taxonomy", () => {
    const manifold = buildAnimeManifold();
    let tracker = createDiscoveryTracker({ now: "2026-12-14T02:00:00Z" });

    // Before any resolved verdicts, hit rates are null (never fake 0 or NaN).
    expect(computeDiscoveryMetrics(tracker).discoveryHitRate).toBeNull();

    const p1 = predictReaction(
      manifold,
      {
        id: "cand-1",
        domain: "film_anime",
        title: "Memories: Magnetic Rose",
        axisScores: {
          restraint: 0.65,
          density: 0.85,
          rhythm: 0.9,
          contrast: 0.88,
          material_fidelity: 0.96,
          novelty: 0.78,
          slop_aversion: 0.95,
        },
      },
      { predictionId: "pred-1", now: "2026-12-14T02:01:00Z" },
    );

    const p2 = predictReaction(
      manifold,
      {
        id: "cand-2",
        domain: "film_anime",
        title: "60fps Interpolated Slop",
        axisScores: { material_fidelity: 0.9, rhythm: 0.9 },
        tags: ["60fps_interpolation"],
      },
      { predictionId: "pred-2", now: "2026-12-14T02:02:00Z" },
    );

    const p3 = predictReaction(
      manifold,
      {
        id: "cand-3",
        domain: "film_anime",
        title: "Surprising Miss",
        axisScores: {
          restraint: 0.7,
          density: 0.75,
          rhythm: 0.85,
          contrast: 0.8,
          material_fidelity: 0.92,
          novelty: 0.75,
          slop_aversion: 0.9,
        },
      },
      { predictionId: "pred-3", now: "2026-12-14T02:03:00Z" },
    );

    tracker = recordPrediction(tracker, p1);
    tracker = recordPrediction(tracker, p2);
    tracker = recordPrediction(tracker, p3);
    // Idempotent re-record.
    tracker = recordPrediction(tracker, p1);

    // Reconcile 1: predicted love, actual like -> polarityHit=true, exactStanceHit=false.
    const r1 = reconcileDiscoveryVerdict(tracker, {
      id: "v-out-1",
      domain: "film_anime",
      candidateId: "cand-1",
      stance: "like",
      predictionId: "pred-1",
      observedAt: "2026-12-14T03:00:00Z",
    });
    expect(r1.matched).toBe(true);
    expect(r1.outcome?.polarityHit).toBe(true);
    expect(r1.outcome?.exactStanceHit).toBe(false);
    tracker = r1.tracker;

    // Reconcile 2: matched automatically by (domain, candidateId) without explicit predictionId!
    const r2 = reconcileDiscoveryVerdict(tracker, {
      id: "v-out-2",
      domain: "film_anime",
      candidateId: "cand-2",
      stance: "reject",
      predictionId: null,
      observedAt: "2026-12-14T03:05:00Z",
    });
    expect(r2.matched).toBe(true);
    expect(r2.outcome?.polarityHit).toBe(true);
    expect(r2.outcome?.exactStanceHit).toBe(true);
    tracker = r2.tracker;

    // Reconcile 3: predicted positive, actual reject -> false positive miss!
    const r3 = reconcileDiscoveryVerdict(tracker, {
      id: "v-out-3",
      domain: "film_anime",
      candidateId: "cand-3",
      stance: "reject",
      predictionId: "pred-3",
      observedAt: "2026-12-14T03:10:00Z",
    });
    expect(r3.matched).toBe(true);
    expect(r3.outcome?.polarityHit).toBe(false);
    expect(r3.outcome?.falsePositive).toBe(true);
    tracker = r3.tracker;

    const metrics = computeDiscoveryMetrics(tracker);
    expect(metrics.totalPredictions).toBe(3);
    expect(metrics.resolvedPredictions).toBe(3);
    expect(metrics.pendingPredictions).toBe(0);
    expect(metrics.polarityHits).toBe(2);
    expect(metrics.exactStanceHits).toBe(1);
    expect(metrics.discoveryHitRate).toBeCloseTo(2 / 3, 5);
    expect(metrics.falsePositives).toBe(1);
    expect(metrics.falseNegatives).toBe(0);
    expect(metrics.meanBrierScore).not.toBeNull();
    expect(metrics.byDomain.film_anime?.discoveryHitRate).toBeCloseTo(2 / 3, 5);
  });
});

describe("Unified TasteEngine, Persistence (0700 TMPDIR), & Blind Critic Hardening (index.ts)", () => {
  test("executes full closed loop: verdicts -> style fixation -> frontier ranking -> verdict reconciliation -> atomic file snapshot round-trip", () => {
    const tmp = createPrivateTempDir();
    try {
      let state = createTasteEngineState({ now: "2026-12-14T00:00:00Z" });

      // 1. Seed initial Linear UI taste DNA.
      for (let i = 0; i < 3; i += 1) {
        state = recordEngineVerdict(state, {
          id: `seed-ui-${i}`,
          domain: "ui",
          candidateId: `seed-panel-${i}`,
          label: `Dark Hairline Panel ${i}`,
          stance: "love",
          styleId: "linear-dark-mode-ui",
          axisScores: {
            restraint: 0.92,
            density: 0.55,
            rhythm: 0.85,
            contrast: 0.72,
            material_fidelity: 0.9,
            novelty: 0.45,
            slop_aversion: 0.96,
          },
          observedAt: `2026-12-14T01:0${i}:00Z`,
        }).state;
      }

      // 2. Fixate on "Linear dark-mode UI" — counter-examples automatically sync into manifold slop registry!
      const fixRes = fixateEngineStyle(state, {
        styleName: "Linear dark-mode UI",
        intensity: 0.5,
        observedAt: "2026-12-14T01:15:00Z",
      });
      state = fixRes.state;
      expect(fixRes.syncedSlopSignatureIds).toContain("ai_glow_blob_slop");
      expect(getDomainSlopSignatures(state.manifold, "ui").some((s) => s.id === "ai_glow_blob_slop")).toBe(
        true,
      );

      // 3. Rank unseen UI discoveries (including cross-domain architectural pick bridged from Linear UI!).
      const rankRes = rankAndTrackDiscoveries(
        state,
        [
          {
            id: "raycast-pro-cmd",
            domain: "ui",
            title: "Precision Command Surface",
            styleId: "linear-dark-mode-ui",
            axisScores: {
              restraint: 0.95,
              density: 0.25,
              rhythm: 0.92,
              contrast: 0.78,
              material_fidelity: 0.94,
              novelty: 0.85,
              slop_aversion: 0.96,
            },
          },
          {
            id: "saas-glow-template",
            domain: "ui",
            title: "AI SaaS Glow Template",
            styleId: "linear-dark-mode-ui",
            axisScores: {
              restraint: 0.7,
              density: 0.5,
              contrast: 0.7,
              material_fidelity: 0.6,
            },
            tags: ["glow_blobs", "pill_badge_soup"],
          },
        ],
        { domain: "ui", now: "2026-12-14T02:00:00Z" },
      );
      state = rankRes.state;
      expect(rankRes.ranking.ranked[0]?.candidate.id).toBe("raycast-pro-cmd");
      expect(rankRes.ranking.ranked[0]?.prediction.predictedVerdict).toBe("love");
      expect(rankRes.ranking.ranked[1]?.prediction.scoreBreakdown.slopPenalty).toBeGreaterThan(0.5);

      // Also test cross-domain bridge resonance on an unseen architecture candidate.
      const archPred = predictAndTrackReaction(
        state,
        {
          id: "church-of-light",
          domain: "architecture",
          title: "Tadao Ando Concrete Chapel",
          axisScores: {
            restraint: 0.95,
            material_fidelity: 0.96,
            contrast: 0.82,
            rhythm: 0.86,
          },
        },
        { now: "2026-12-14T02:05:00Z" },
      );
      state = archPred.state;
      expect(archPred.prediction.scoreBreakdown.bridgeResonance).not.toBeNull();
      expect(archPred.prediction.scoreBreakdown.bridgeResonance?.sourceDomain).toBe("ui");

      // 4. Reconcile verdicts -> updates manifold, deepens style dossier, and tracks discoveryHitRate!
      const beforeFixationScore = state.masteryGraph.dossiers["linear-dark-mode-ui"]!.fixationScore;
      const rec1 = recordEngineVerdict(state, {
        id: "actual-1",
        domain: "ui",
        candidateId: "raycast-pro-cmd",
        label: "Precision Command Surface",
        stance: "love",
        styleId: "linear-dark-mode-ui",
        axisScores: {
          restraint: 0.95,
          density: 0.25,
          rhythm: 0.92,
          contrast: 0.78,
          material_fidelity: 0.94,
          novelty: 0.85,
          slop_aversion: 0.96,
        },
        observedAt: "2026-12-14T03:00:00Z",
      });
      state = rec1.state;
      expect(rec1.discoveryMatch).toBe(true);
      expect(rec1.discoveryOutcome?.polarityHit).toBe(true);
      expect(rec1.updatedDossier?.fixationScore).toBeGreaterThan(beforeFixationScore);
      expect(getEngineDiscoveryMetrics(state).discoveryHitRate).toBe(1);

      // 5. Persist atomically to a 0700 TMPDIR under $HOME with 0600 file permissions & round-trip verify.
      const snapshotPath = join(tmp.path, "nested", "taste-engine.json");
      writeTasteEngineSnapshotFile(snapshotPath, state);
      expect(lstatSync(join(tmp.path, "nested")).mode & 0o777).toBe(0o700);
      expect(lstatSync(snapshotPath).mode & 0o777).toBe(0o600);

      const loaded = readTasteEngineSnapshotFile(snapshotPath);
      expect(serializeTasteEngineState(loaded)).toBe(serializeTasteEngineState(state));
      expect(getEngineDiscoveryMetrics(loaded).discoveryHitRate).toBe(1);
      expect(loaded.masteryGraph.dossiers["linear-dark-mode-ui"]?.coreGrammar.length).toBeGreaterThanOrEqual(3);

      // Symlink refusal on both write and read.
      const linkPath = join(tmp.path, "sneaky-link.json");
      symlinkSync(snapshotPath, linkPath);
      expect(() => readTasteEngineSnapshotFile(linkPath)).toThrow(TasteEngineError);
      expect(() => writeTasteEngineSnapshotFile(linkPath, state)).toThrow(TasteEngineError);
    } finally {
      tmp.dispose();
    }
  });

  test("rejects adversarial inputs: prototype pollution, NaN/Infinity, out-of-range scores, invalid domains/timestamps, canonApprovalQueue=true", () => {
    const manifold = createTasteManifold({ now: "2026-12-14T00:00:00Z" });

    // Prototype pollution via JSON.parse in axisScores & snapshot deserialization.
    const pollutedScores = JSON.parse('{"__proto__": 0.9, "restraint": 0.5}') as Record<string, number>;
    expect(() =>
      recordTasteVerdict(manifold, {
        domain: "ui",
        candidateId: "bad-1",
        label: "Polluted",
        stance: "love",
        axisScores: pollutedScores,
      }),
    ).toThrow(TasteEngineError);

    expect(() =>
      deserializeTasteEngineState('{"schema":"kizuki.taste-engine/v1","canonApprovalQueue":false,"__proto__":{"pwned":1}}'),
    ).toThrow(TasteEngineError);

    // canonApprovalQueue=true is forbidden (Kizuki D10 invariant).
    const validJson = serializeTasteEngineState(createTasteEngineState({ now: "2026-12-14T00:00:00Z" }));
    const tamperedQueue = validJson.replace('"canonApprovalQueue":false', '"canonApprovalQueue":true');
    expect(() => deserializeTasteEngineState(tamperedQueue)).toThrow(TasteEngineError);

    // NaN / Infinity / out-of-range axis scores rejected.
    for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.01, -1.5]) {
      expect(() =>
        recordTasteVerdict(manifold, {
          domain: "code",
          candidateId: "bad-num",
          label: "Bad Number",
          stance: "love",
          axisScores: { restraint: badVal },
        }),
      ).toThrow(TasteEngineError);
    }

    // Invalid domain, invalid stance, invalid calendar RFC3339 timestamp, empty candidateId.
    expect(() =>
      recordTasteVerdict(manifold, {
        domain: "unknown_domain" as unknown as "ui",
        candidateId: "c1",
        label: "Bad Domain",
        stance: "love",
        axisScores: { restraint: 0.5 },
      }),
    ).toThrow(TasteEngineError);

    expect(() =>
      recordTasteVerdict(manifold, {
        domain: "ui",
        candidateId: "c1",
        label: "Bad Date",
        stance: "love",
        axisScores: { restraint: 0.5 },
        observedAt: "2026-02-30T12:00:00Z",
      }),
    ).toThrow(TasteEngineError);

    expect(() =>
      recordTasteVerdict(manifold, {
        domain: "ui",
        candidateId: "   ",
        label: "Blank ID",
        stance: "love",
        axisScores: { restraint: 0.5 },
      }),
    ).toThrow(TasteEngineError);

    // Duplicate candidate IDs in one rankFrontierDiscoveries batch rejected.
    expect(() =>
      rankFrontierDiscoveries(manifold, [
        { id: "dup", domain: "ui", title: "One", axisScores: { restraint: 0.5 } },
        { id: "dup", domain: "ui", title: "Two", axisScores: { restraint: 0.6 } },
      ]),
    ).toThrow(TasteEngineError);

    // Cosine similarity returns 0 cleanly on zero vectors (never NaN).
    expect(weightedCosineSimilarity({ restraint: 0 }, { restraint: 0.9 })).toBe(0);
    expect(weightedCosineSimilarity({}, { restraint: 0.9 })).toBe(0);
  });
});
