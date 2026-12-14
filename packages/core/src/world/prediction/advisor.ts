import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPlainObject } from "../../util/validate";
import {
  ADVISOR_EVALUATION_SCHEMA,
  COUNTERFACTUAL_ACTIONS,
  type AdvisorBatchResult,
  type AdvisorMode,
  type AdvisorOptionScore,
  type AdvisorRecommendation,
  type AdvisorRequest,
  type CogentCliAdvisorOptions,
  type CogentDecisionAdvisor,
  type CounterfactualAction,
  type CounterfactualSimulation,
  type CounterfactualSimulationReport,
  type ResolvedCounterfactualContext,
} from "./types";

const DEFAULT_SOFTMAX_TEMPERATURE = 18;
const DEFAULT_CLI_TIMEOUT_MS = 5_000;
const DEFAULT_CLI_MAX_OUTPUT_BYTES = 262_144;
const DEFAULT_CONFIDENCE_THRESHOLD = 0.5;
const DEFAULT_POSTERIOR_BLEND_WEIGHT = 0.35;
const MAX_PROMPT_CHARS = 5_800;

const VALID_ACTIONS = new Set<string>(COUNTERFACTUAL_ACTIONS);
const ACTION_TIE_ORDER: Readonly<Record<CounterfactualAction, number>> = Object.freeze({
  act_now: 0,
  delegate: 1,
  defer_24h: 2,
  drop: 3,
});

const COGENT_COUNTERFACTUAL_SPEC = Object.freeze({
  name: "kizuki-counterfactual-advisory-v1",
  threshold: DEFAULT_CONFIDENCE_THRESHOLD,
  preamble:
    "Advisory-only Kizuki world-model counterfactual evaluation. Never an execution permit. Choose the highest-EV counterfactual option given urgency, regret risk, capacity, and feasibility.",
  questions: [
    {
      key: "recommended_action",
      type: "choice",
      instructions: "Select the highest-EV advisory counterfactual strategy.",
      options: [...COUNTERFACTUAL_ACTIONS],
      descriptions: {
        act_now: "Act now to capture upside and avoid omission regret.",
        defer_24h: "Defer 24 hours to relieve capacity or gather evidence.",
        delegate: "Delegate to an eligible stakeholder when capacity is constrained.",
        drop: "Drop because effort and noise outweigh expected value.",
      },
    },
  ],
});

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round6(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sanitizeInline(value: string, maxChars: number): string {
  return value
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function isCounterfactualAction(value: unknown): value is CounterfactualAction {
  return typeof value === "string" && VALID_ACTIONS.has(value);
}

function computeLocalSoftmax(
  simulation: CounterfactualSimulation,
  temperature = DEFAULT_SOFTMAX_TEMPERATURE,
): Record<CounterfactualAction, number> {
  const feasible = simulation.options.filter((opt) => opt.feasible);
  const active = feasible.length > 0 ? feasible : simulation.options;
  const maxEv = Math.max(...active.map((opt) => opt.expectedValue));

  const weights: Record<CounterfactualAction, number> = {
    act_now: 0,
    defer_24h: 0,
    delegate: 0,
    drop: 0,
  };

  let sum = 0;
  for (const opt of active) {
    const w = Math.exp((opt.expectedValue - maxEv) / temperature);
    weights[opt.action] = w;
    sum += w;
  }

  if (sum <= 0 || !Number.isFinite(sum)) {
    const uniform = 1 / active.length;
    for (const opt of active) {
      weights[opt.action] = round6(uniform);
    }
    return weights;
  }

  for (const action of COUNTERFACTUAL_ACTIONS) {
    weights[action] = round6(weights[action] / sum);
  }
  return weights;
}

function sortOptionScores(scores: readonly AdvisorOptionScore[]): readonly AdvisorOptionScore[] {
  return Object.freeze(
    [...scores].sort((a, b) => {
      if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
      if (b.adjustedExpectedValue !== a.adjustedExpectedValue) {
        return b.adjustedExpectedValue - a.adjustedExpectedValue;
      }
      if (b.score !== a.score) return b.score - a.score;
      return ACTION_TIE_ORDER[a.action] - ACTION_TIE_ORDER[b.action];
    }),
  );
}

function rankEvaluations(evaluations: readonly AdvisorRecommendation[]): readonly string[] {
  const sorted = [...evaluations].sort((a, b) => {
    const aOpt = a.optionScores.find((o) => o.action === a.recommendedAction);
    const bOpt = b.optionScores.find((o) => o.action === b.recommendedAction);
    const aEv = aOpt?.adjustedExpectedValue ?? -Infinity;
    const bEv = bOpt?.adjustedExpectedValue ?? -Infinity;
    if (bEv !== aEv) return bEv - aEv;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0;
  });
  return Object.freeze(sorted.map((item) => item.candidateId));
}

/**
 * Enforce strict advisory-only invariants, feasibility, finite numeric bounds, and
 * valid action names on the output of ANY `CogentDecisionAdvisor` (local, CLI, or custom).
 */
export function enforceAdvisoryGuard(
  raw: AdvisorRecommendation,
  simulation: CounterfactualSimulation,
): AdvisorRecommendation {
  const localProbs = computeLocalSoftmax(simulation);
  const byAction = new Map<CounterfactualAction, AdvisorOptionScore>();

  for (const entry of raw.optionScores) {
    if (!isCounterfactualAction(entry.action)) continue;
    const simOpt = simulation.byAction[entry.action];
    const safeScore = Number.isFinite(entry.score) ? round6(clamp(entry.score, 0, 1)) : 0;
    const safeEv = Number.isFinite(entry.adjustedExpectedValue)
      ? round4(entry.adjustedExpectedValue)
      : simOpt.expectedValue;
    byAction.set(
      entry.action,
      Object.freeze({
        action: entry.action,
        score: simOpt.feasible ? safeScore : 0,
        adjustedExpectedValue: safeEv,
        feasible: simOpt.feasible,
      }),
    );
  }

  for (const action of COUNTERFACTUAL_ACTIONS) {
    if (!byAction.has(action)) {
      const simOpt = simulation.byAction[action];
      byAction.set(
        action,
        Object.freeze({
          action,
          score: simOpt.feasible ? localProbs[action] : 0,
          adjustedExpectedValue: simOpt.expectedValue,
          feasible: simOpt.feasible,
        }),
      );
    }
  }

  const orderedScores = sortOptionScores([...byAction.values()]);
  const topFeasible = orderedScores.find((item) => item.feasible) ?? orderedScores[0]!;

  let recommendedAction: CounterfactualAction = isCounterfactualAction(raw.recommendedAction)
    ? raw.recommendedAction
    : topFeasible.action;

  let rationale = sanitizeInline(raw.rationale || "", 1024);
  if (!simulation.byAction[recommendedAction].feasible) {
    const redirectedFrom = recommendedAction;
    recommendedAction = topFeasible.action;
    const note = `Advisory guard redirected infeasible "${redirectedFrom}" to top feasible option "${recommendedAction}".`;
    rationale = rationale.length > 0 ? `${rationale} ${note}` : note;
  }

  const safeConfidence = Number.isFinite(raw.confidence)
    ? round6(clamp(raw.confidence, 0.05, 0.95))
    : simulation.byAction[recommendedAction].confidence;

  const safeMode: AdvisorMode =
    raw.mode === "local" ||
    raw.mode === "cogent_cli" ||
    raw.mode === "custom" ||
    raw.mode === "fallback_local"
      ? raw.mode
      : "custom";

  const safeLatency =
    Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0 ? round4(raw.latencyMs) : 0;

  return Object.freeze({
    candidateId: simulation.candidateId,
    advisoryOnly: true as const,
    executionPermit: false as const,
    advisorId: sanitizeInline(raw.advisorId || "unknown-advisor", 128) || "unknown-advisor",
    mode: safeMode,
    recommendedAction,
    confidence: safeConfidence,
    confident: Boolean(raw.confident) && safeConfidence >= 0.5,
    optionScores: orderedScores,
    rationale:
      rationale.length > 0
        ? rationale
        : `Advisory selection "${recommendedAction}" (EV ${simulation.byAction[recommendedAction].expectedValue}, confidence ${safeConfidence}).`,
    usedFallback: Boolean(raw.usedFallback),
    fallbackReason:
      raw.fallbackReason !== null && raw.fallbackReason !== undefined
        ? sanitizeInline(String(raw.fallbackReason), 256)
        : null,
    latencyMs: safeLatency,
  });
}

function evaluateLocally(request: AdvisorRequest): AdvisorRecommendation {
  const { simulation } = request;
  const probs = computeLocalSoftmax(simulation);
  const optionScores = sortOptionScores(
    COUNTERFACTUAL_ACTIONS.map((action) => {
      const opt = simulation.byAction[action];
      return Object.freeze({
        action,
        score: opt.feasible ? probs[action] : 0,
        adjustedExpectedValue: opt.expectedValue,
        feasible: opt.feasible,
      });
    }),
  );

  const recommended = simulation.recommendedAction;
  const topProb = probs[recommended];
  const confidence = round6(
    clamp(0.5 * topProb + 0.5 * simulation.recommendedOption.confidence, 0.05, 0.95),
  );

  return Object.freeze({
    candidateId: simulation.candidateId,
    advisoryOnly: true as const,
    executionPermit: false as const,
    advisorId: "local-deterministic-v1",
    mode: "local" as const,
    recommendedAction: recommended,
    confidence,
    confident: confidence >= DEFAULT_CONFIDENCE_THRESHOLD,
    optionScores,
    rationale: `Advisory local model selects "${recommended}" (EV=${simulation.recommendedOption.expectedValue}, margin=+${simulation.decisionMargin}, p=${topProb}); strictly advisory, not an execution permit.`,
    usedFallback: false,
    fallbackReason: null,
    latencyMs: 0,
  });
}

/** Deterministic, zero-dependency, strictly-advisory local counterfactual advisor. */
export const defaultLocalAdvisor: CogentDecisionAdvisor = Object.freeze({
  id: "local-deterministic-v1",
  kind: "local" as const,
  advisoryOnly: true as const,
  async evaluate(request: AdvisorRequest): Promise<AdvisorRecommendation> {
    return evaluateLocally(request);
  },
  async rank(
    simulations: readonly CounterfactualSimulation[],
    context: ResolvedCounterfactualContext,
  ): Promise<AdvisorBatchResult> {
    const evaluations = simulations.map((simulation) =>
      evaluateLocally({ simulation, context }),
    );
    return Object.freeze({
      schema: ADVISOR_EVALUATION_SCHEMA,
      advisoryOnly: true as const,
      executionPermit: false as const,
      advisorId: "local-deterministic-v1",
      evaluations: Object.freeze(evaluations),
      rankedCandidateIds: rankEvaluations(evaluations),
    });
  },
});

function isExecutableFile(path: string): boolean {
  if (path.length === 0 || path.includes("\0")) return false;
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCogentBinary(binPath?: string): { readonly path: string | null; readonly reason: string | null } {
  if (binPath !== undefined) {
    if (binPath.trim().length === 0 || binPath.includes("\0")) {
      return { path: null, reason: "invalid_binary_path" };
    }
    return isExecutableFile(binPath)
      ? { path: binPath, reason: null }
      : { path: null, reason: "binary_unavailable" };
  }

  const candidates: string[] = [];
  const envBin = process.env["KIZUKI_COGENT_DECIDE_BIN"];
  if (typeof envBin === "string" && envBin.trim().length > 0) {
    candidates.push(envBin.trim());
  }
  const whichBin = Bun.which("cogent-decide");
  if (whichBin !== null) {
    candidates.push(whichBin);
  }
  const home = process.env["HOME"];
  if (typeof home === "string" && home.trim().length > 0) {
    candidates.push(join(home, "scout-tools", "cogent", "router", "cogent-decide"));
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return { path: candidate, reason: null };
    }
  }
  return { path: null, reason: "binary_not_found" };
}

function buildSanitizedChildEnv(): Record<string, string> {
  const env: Record<string, string> = {
    HF_HUB_OFFLINE: "1",
  };
  const allowlist = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "COGENT_MODEL_DIR"] as const;
  for (const key of allowlist) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  return env;
}

function formatCogentPrompt(request: AdvisorRequest): string {
  const { simulation, context } = request;
  const c = simulation.candidate;
  const lines = [
    "ADVISORY_ONLY: true",
    "EXECUTION_PERMIT: false",
    `CANDIDATE_ID: ${sanitizeInline(c.id, 128)}`,
    `ACTION_KIND: ${c.actionKind}`,
    `TITLE: ${sanitizeInline(c.title, 240)}`,
    `SUMMARY: ${sanitizeInline(c.summary, 400)}`,
    `SITUATION: ${sanitizeInline(c.situationLabel ?? "none", 160)}`,
    `TIME_HORIZON: ${c.timeHorizon}`,
    `CONFIDENCE: ${c.confidence}`,
    `REGRET_RISK: ${c.regretRisk}`,
    `EFFORT_COST: ${c.effortCost}`,
    `DELEGABLE: ${c.delegable}`,
    `STAKEHOLDER_COUNT: ${c.stakeholders.length}`,
    `CAPACITY_REMAINING: ${context.capacityRemaining}`,
    `RISK_AVERSION: ${context.riskAversion}`,
    `DELEGATION_AVAILABLE: ${context.delegationAvailable}`,
    "OPTIONS:",
  ];
  for (const action of COUNTERFACTUAL_ACTIONS) {
    const opt = simulation.byAction[action];
    lines.push(
      `  ${action}: feasible=${opt.feasible} ev=${opt.expectedValue} upside=${opt.upside} downside=${opt.downside} regret=${opt.regretRisk} ev_delta=${opt.expectedValueDelta} regret_delta=${opt.regretDelta}`,
    );
  }
  return lines.join("\n").slice(0, MAX_PROMPT_CHARS);
}

interface ParsedCliDecision {
  readonly recommendedAction: CounterfactualAction;
  readonly topProbability: number;
  readonly confident: boolean;
  readonly probs: Readonly<Record<CounterfactualAction, number>>;
  readonly rationale: string | null;
}

function extractNormalizedProbs(
  rawProbs: Record<string, unknown>,
  fallbackTop?: CounterfactualAction,
  fallbackTopP?: number,
): Record<CounterfactualAction, number> | null {
  const probs: Record<CounterfactualAction, number> = {
    act_now: 0,
    defer_24h: 0,
    delegate: 0,
    drop: 0,
  };
  let foundAny = false;
  let sum = 0;

  for (const action of COUNTERFACTUAL_ACTIONS) {
    const val = rawProbs[action];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      probs[action] = val;
      sum += val;
      foundAny = true;
    }
  }

  if (!foundAny && fallbackTop !== undefined && fallbackTopP !== undefined) {
    const p = clamp(fallbackTopP, 0, 1);
    const remainder = (1 - p) / (COUNTERFACTUAL_ACTIONS.length - 1);
    for (const action of COUNTERFACTUAL_ACTIONS) {
      probs[action] = round6(action === fallbackTop ? p : remainder);
    }
    return probs;
  }

  if (!foundAny || sum <= 0) return null;

  for (const action of COUNTERFACTUAL_ACTIONS) {
    probs[action] = round6(probs[action] / sum);
  }
  return probs;
}

function parseCliOutput(
  stdout: string,
  confidenceThreshold: number,
): { readonly ok: true; readonly value: ParsedCliDecision } | { readonly ok: false; readonly reason: string } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty_output" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Support JSONL / log-prefixed stdout by checking the last non-empty JSON line.
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const lastLine = lines[lines.length - 1];
    if (lastLine === undefined) {
      return { ok: false, reason: "invalid_json" };
    }
    try {
      parsed = JSON.parse(lastLine);
    } catch {
      return { ok: false, reason: "invalid_json" };
    }
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, reason: "invalid_payload_shape" };
  }

  if (typeof parsed["error"] === "string" && parsed["error"].trim().length > 0) {
    return { ok: false, reason: `cli_error:${sanitizeInline(parsed["error"], 96)}` };
  }

  // Shape 1: Native `cogent-decide` JSON output:
  // { spec, answers: { recommended_action: { top, p, confident, probs } }, confident, decide_s }
  if (isPlainObject(parsed["answers"])) {
    const answers = parsed["answers"];
    const candidateKeys = [
      "recommended_action",
      "action",
      "counterfactual_choice",
      ...Object.keys(answers),
    ];
    for (const key of candidateKeys) {
      const entry = answers[key];
      if (!isPlainObject(entry)) continue;
      if (!isCounterfactualAction(entry["top"])) continue;
      const top = entry["top"];
      const rawP = entry["p"];
      if (typeof rawP !== "number" || !Number.isFinite(rawP) || rawP < 0 || rawP > 1) {
        return { ok: false, reason: "invalid_probability" };
      }
      const probs = isPlainObject(entry["probs"])
        ? extractNormalizedProbs(entry["probs"], top, rawP)
        : extractNormalizedProbs({}, top, rawP);
      if (probs === null) {
        return { ok: false, reason: "invalid_probs" };
      }
      const entryConfident =
        typeof entry["confident"] === "boolean" ? entry["confident"] : rawP >= confidenceThreshold;
      const rootConfident =
        typeof parsed["confident"] === "boolean" ? parsed["confident"] : entryConfident;
      const confident = entryConfident && rootConfident && rawP >= confidenceThreshold;
      return {
        ok: true,
        value: {
          recommendedAction: top,
          topProbability: round6(clamp(rawP, 0, 1)),
          confident,
          probs,
          rationale:
            typeof parsed["rationale"] === "string" ? sanitizeInline(parsed["rationale"], 512) : null,
        },
      };
    }
    return { ok: false, reason: "missing_action_answer" };
  }

  // Shape 2: Direct structured advisor JSON output:
  // { recommendedAction, confidence, confident?, probs? | scores?, rationale? }
  if (isCounterfactualAction(parsed["recommendedAction"])) {
    const top = parsed["recommendedAction"];
    const rawConf = parsed["confidence"];
    const confidence =
      typeof rawConf === "number" && Number.isFinite(rawConf) && rawConf >= 0 && rawConf <= 1
        ? rawConf
        : null;
    if (confidence === null) {
      return { ok: false, reason: "invalid_confidence" };
    }
    const rawMap = isPlainObject(parsed["probs"])
      ? parsed["probs"]
      : isPlainObject(parsed["scores"])
        ? parsed["scores"]
        : {};
    const probs = extractNormalizedProbs(rawMap, top, confidence);
    if (probs === null) {
      return { ok: false, reason: "invalid_probs" };
    }
    const explicitConfident =
      typeof parsed["confident"] === "boolean" ? parsed["confident"] : true;
    return {
      ok: true,
      value: {
        recommendedAction: top,
        topProbability: round6(confidence),
        confident: explicitConfident && confidence >= confidenceThreshold,
        probs,
        rationale:
          typeof parsed["rationale"] === "string" ? sanitizeInline(parsed["rationale"], 512) : null,
      },
    };
  }

  return { ok: false, reason: "unrecognized_output_schema" };
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ readonly text: string; readonly exceeded: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { text: "", exceeded: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), exceeded: false };
}

async function buildFallbackResult(
  fallbackAdvisor: CogentDecisionAdvisor,
  request: AdvisorRequest,
  advisorId: string,
  reason: string,
  latencyMs: number,
): Promise<AdvisorRecommendation> {
  const base = await fallbackAdvisor.evaluate(request);
  return enforceAdvisoryGuard(
    {
      ...base,
      advisorId: `${advisorId}->${base.advisorId}`,
      mode: "fallback_local",
      usedFallback: true,
      fallbackReason: reason,
      latencyMs,
      rationale: `Fallback to local advisory model (${reason}): ${base.rationale}`,
    },
    request.simulation,
  );
}

/**
 * Create a pluggable strictly-advisory CLI decision advisor backed by `cogent-decide`
 * (when present on host) or any compatible CLI binary.
 *
 * - Shell-free execution (`Bun.spawn` argv array) with sanitized minimal environment.
 * - Strict timeout and bounded output size.
 * - Automatic deterministic fallback to `defaultLocalAdvisor` if binary is absent, fails,
 *   times out, emits invalid JSON, or falls below `confidenceThreshold`.
 * - Strictly advisory: never issues execution permits.
 */
export function createCogentCliAdvisor(
  binPath?: string,
  options: CogentCliAdvisorOptions = {},
): CogentDecisionAdvisor {
  const confidenceThreshold =
    options.confidenceThreshold !== undefined &&
    Number.isFinite(options.confidenceThreshold)
      ? clamp(options.confidenceThreshold, 0, 1)
      : DEFAULT_CONFIDENCE_THRESHOLD;
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 50
      ? Math.floor(options.timeoutMs)
      : DEFAULT_CLI_TIMEOUT_MS;
  const maxOutputBytes =
    options.maxOutputBytes !== undefined &&
    Number.isSafeInteger(options.maxOutputBytes) &&
    options.maxOutputBytes >= 256
      ? options.maxOutputBytes
      : DEFAULT_CLI_MAX_OUTPUT_BYTES;
  const posteriorBlendWeight =
    options.posteriorBlendWeight !== undefined &&
    Number.isFinite(options.posteriorBlendWeight)
      ? clamp(options.posteriorBlendWeight, 0, 1)
      : DEFAULT_POSTERIOR_BLEND_WEIGHT;
  const fallbackAdvisor = options.fallbackAdvisor ?? defaultLocalAdvisor;
  const advisorId = "cogent-cli-v1";

  const evaluateOne = async (request: AdvisorRequest): Promise<AdvisorRecommendation> => {
    const startMs = performance.now();
    const resolved = resolveCogentBinary(binPath);
    if (resolved.path === null) {
      return buildFallbackResult(
        fallbackAdvisor,
        request,
        advisorId,
        resolved.reason ?? "binary_not_found",
        performance.now() - startMs,
      );
    }

    let ephemeralDir: string | null = null;
    let effectiveSpecPath = options.specPath;
    try {
      if (effectiveSpecPath === undefined) {
        const baseTemp = options.tempDir ?? tmpdir();
        ephemeralDir = mkdtempSync(join(baseTemp, "kizuki-cogent-"));
        chmodSync(ephemeralDir, 0o700);
        effectiveSpecPath = join(ephemeralDir, "spec.json");
        writeFileSync(
          effectiveSpecPath,
          JSON.stringify(
            {
              ...COGENT_COUNTERFACTUAL_SPEC,
              threshold: confidenceThreshold,
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
      }

      const args = [
        effectiveSpecPath,
        "--text",
        "-",
        "--id",
        request.simulation.candidateId,
        ...(options.extraArgs ?? []),
      ];

      const proc = Bun.spawn([resolved.path, ...args], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: buildSanitizedChildEnv(),
      });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
      }, timeoutMs);

      try {
        const promptText = formatCogentPrompt(request);
        proc.stdin.write(promptText);
        await proc.stdin.end();

        const [stdoutRead, stderrRead, exitCode] = await Promise.all([
          readStreamBounded(proc.stdout, maxOutputBytes),
          readStreamBounded(proc.stderr, 16_384),
          proc.exited,
        ]);

        const elapsedMs = round4(performance.now() - startMs);

        if (timedOut) {
          return buildFallbackResult(fallbackAdvisor, request, advisorId, "timeout", elapsedMs);
        }
        if (stdoutRead.exceeded) {
          return buildFallbackResult(
            fallbackAdvisor,
            request,
            advisorId,
            "output_too_large",
            elapsedMs,
          );
        }
        if (exitCode !== 0) {
          const errHint =
            stderrRead.text.trim().length > 0
              ? `non_zero_exit:${exitCode}`
              : `non_zero_exit:${exitCode}`;
          return buildFallbackResult(fallbackAdvisor, request, advisorId, errHint, elapsedMs);
        }

        const parsed = parseCliOutput(stdoutRead.text, confidenceThreshold);
        if (!parsed.ok) {
          return buildFallbackResult(fallbackAdvisor, request, advisorId, parsed.reason, elapsedMs);
        }
        if (!parsed.value.confident) {
          return buildFallbackResult(
            fallbackAdvisor,
            request,
            advisorId,
            "below_confidence_threshold",
            elapsedMs,
          );
        }

        const localProbs = computeLocalSoftmax(request.simulation);
        const rawScores: AdvisorOptionScore[] = COUNTERFACTUAL_ACTIONS.map((action) => {
          const simOpt = request.simulation.byAction[action];
          const cliProb = simOpt.feasible ? parsed.value.probs[action] : 0;
          const evShift = (cliProb - localProbs[action]) * 40 * posteriorBlendWeight;
          return Object.freeze({
            action,
            score: round6(cliProb),
            adjustedExpectedValue: round4(simOpt.expectedValue + evShift),
            feasible: simOpt.feasible,
          });
        });

        const orderedScores = sortOptionScores(rawScores);
        const chosenConfidence = round6(clamp(parsed.value.topProbability, 0.05, 0.95));
        const rationale =
          parsed.value.rationale ??
          `Advisory Cogent CLI selects "${parsed.value.recommendedAction}" (p=${parsed.value.topProbability}, blend=${posteriorBlendWeight}); strictly advisory, not an execution permit.`;

        return enforceAdvisoryGuard(
          {
            candidateId: request.simulation.candidateId,
            advisoryOnly: true,
            executionPermit: false,
            advisorId,
            mode: "cogent_cli",
            recommendedAction: parsed.value.recommendedAction,
            confidence: chosenConfidence,
            confident: true,
            optionScores: orderedScores,
            rationale,
            usedFallback: false,
            fallbackReason: null,
            latencyMs: elapsedMs,
          },
          request.simulation,
        );
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const elapsedMs = round4(performance.now() - startMs);
      const message = error instanceof Error ? error.message : String(error);
      return buildFallbackResult(
        fallbackAdvisor,
        request,
        advisorId,
        `spawn_error:${sanitizeInline(message, 96)}`,
        elapsedMs,
      );
    } finally {
      if (ephemeralDir !== null) {
        try {
          rmSync(ephemeralDir, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup.
        }
      }
    }
  };

  return Object.freeze({
    id: advisorId,
    kind: "cogent_cli" as const,
    advisoryOnly: true as const,
    evaluate: evaluateOne,
    async rank(
      simulations: readonly CounterfactualSimulation[],
      context: ResolvedCounterfactualContext,
    ): Promise<AdvisorBatchResult> {
      const evaluations: AdvisorRecommendation[] = [];
      for (const simulation of simulations) {
        evaluations.push(await evaluateOne({ simulation, context }));
      }
      return Object.freeze({
        schema: ADVISOR_EVALUATION_SCHEMA,
        advisoryOnly: true as const,
        executionPermit: false as const,
        advisorId,
        evaluations: Object.freeze(evaluations),
        rankedCandidateIds: rankEvaluations(evaluations),
      });
    },
  });
}

/**
 * Evaluate and rank a `CounterfactualSimulationReport` through any `CogentDecisionAdvisor`
 * (defaults to `defaultLocalAdvisor`), enforcing the strict advisory-only guard on every result.
 */
export async function adviseCounterfactuals(
  report: CounterfactualSimulationReport,
  advisor: CogentDecisionAdvisor = defaultLocalAdvisor,
): Promise<AdvisorBatchResult> {
  const byId = new Map<string, CounterfactualSimulation>();
  for (const sim of report.simulations) {
    byId.set(sim.candidateId, sim);
  }

  let rawEvaluations: readonly AdvisorRecommendation[];
  if (typeof advisor.rank === "function") {
    const batch = await advisor.rank(report.simulations, report.context);
    rawEvaluations = batch.evaluations;
  } else {
    const results: AdvisorRecommendation[] = [];
    for (const simulation of report.simulations) {
      results.push(await advisor.evaluate({ simulation, context: report.context }));
    }
    rawEvaluations = results;
  }

  const guardedById = new Map<string, AdvisorRecommendation>();
  for (const item of rawEvaluations) {
    const sim = byId.get(item.candidateId);
    if (sim === undefined) continue;
    guardedById.set(item.candidateId, enforceAdvisoryGuard(item, sim));
  }

  // Ensure every simulation in the report has a guarded advisory evaluation even if a custom advisor omitted one.
  const finalEvaluations: AdvisorRecommendation[] = [];
  for (const sim of report.simulations) {
    const guarded = guardedById.get(sim.candidateId);
    if (guarded !== undefined) {
      finalEvaluations.push(guarded);
    } else {
      const local = evaluateLocally({ simulation: sim, context: report.context });
      finalEvaluations.push(
        enforceAdvisoryGuard(
          {
            ...local,
            advisorId: `${advisor.id}->${local.advisorId}`,
            mode: "fallback_local",
            usedFallback: true,
            fallbackReason: "advisor_omitted_candidate",
          },
          sim,
        ),
      );
    }
  }

  return Object.freeze({
    schema: ADVISOR_EVALUATION_SCHEMA,
    advisoryOnly: true as const,
    executionPermit: false as const,
    advisorId: advisor.id,
    evaluations: Object.freeze(finalEvaluations),
    rankedCandidateIds: rankEvaluations(finalEvaluations),
  });
}
