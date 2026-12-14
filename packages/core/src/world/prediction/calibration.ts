import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { canonicalJson } from "../../util/hash";
import { isRfc3339 } from "../../util/time";
import { ulid } from "../../util/ulid";
import {
  COUNTERFACTUAL_ACTIONS,
  PREDICTION_CALIBRATION_SCHEMA,
  type ActionCitations,
  type ActualPredictionOutcome,
  type CalibrationReliabilityBin,
  type CalibrationScorecardOptions,
  type CategoryCalibrationSummary,
  type CounterfactualAction,
  type ListPredictionsFilter,
  type PredictedAction,
  type PredictionCalibrationLedgerOptions,
  type PredictionCalibrationProvider,
  type PredictionCalibrationScorecard,
  type PredictionLedgerEntry,
  type ProbabilityCalibrationResult,
  type RecordPredictionInput,
} from "./types";

export const PREDICTION_CALIBRATION_MIN_PROBABILITY = 0.05;
export const PREDICTION_CALIBRATION_MAX_PROBABILITY = 0.95;
export const PREDICTION_CALIBRATION_DEFAULT_PRIOR_STRENGTH = 4;
export const PREDICTION_CALIBRATION_DEFAULT_MIN_RESOLVED = 5;
export const PREDICTION_CALIBRATION_DEFAULT_MIN_CATEGORY_RESOLVED = 4;
export const PREDICTION_CALIBRATION_DEFAULT_BINS = 10;

interface LedgerRow {
  prediction_id: string;
  candidate_id: string;
  category: string;
  action_choice: CounterfactualAction;
  title: string;
  predicted_confidence: number;
  raw_confidence: number;
  expected_value: number;
  regret_risk: number;
  advisory_only: number;
  recorded_at: string;
  citations_json: string;
  outcome: 0 | 1 | null;
  realized_value: number | null;
  chosen_action: CounterfactualAction | null;
  resolution_notes: string | null;
  resolved_at: string | null;
}

const VALID_ACTIONS = new Set<string>(COUNTERFACTUAL_ACTIONS);

function round6(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clampProbability(value: number, min = 0, max = 1): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`probability must be a finite number, received ${String(value)}`);
  }
  return Math.min(max, Math.max(min, value));
}

function logit(p: number): number {
  const safe = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(safe / (1 - safe));
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function assertValidAction(action: string, field: string): CounterfactualAction {
  if (!VALID_ACTIONS.has(action)) {
    throw new RangeError(`${field} must be one of ${COUNTERFACTUAL_ACTIONS.join(", ")}`);
  }
  return action as CounterfactualAction;
}

function assertNonEmptyString(value: string, field: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new RangeError(`${field} must be a non-empty string of at most ${maxLength} chars`);
  }
  return trimmed;
}

function assertValidTimestamp(value: string | undefined, fallback: () => string, field: string): string {
  const resolved = value ?? fallback();
  if (!isRfc3339(resolved)) {
    throw new RangeError(`${field} must be a valid RFC3339 timestamp`);
  }
  return resolved;
}

function isPredictedActionInput(
  input: RecordPredictionInput | PredictedAction,
): input is PredictedAction {
  return "actionKind" in input && "subjectRef" in input;
}

function parseCitationsJson(raw: string): ActionCitations | null {
  if (raw === "null" || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as ActionCitations;
  } catch {
    return null;
  }
}

function rowToEntry(row: LedgerRow): PredictionLedgerEntry {
  return Object.freeze({
    id: row.prediction_id,
    candidateId: row.candidate_id,
    category: row.category,
    actionChoice: row.action_choice,
    title: row.title,
    confidence: row.predicted_confidence,
    rawConfidence: row.raw_confidence,
    expectedValue: row.expected_value,
    regretRisk: row.regret_risk,
    advisoryOnly: true as const,
    executionPermit: false as const,
    recordedAt: row.recorded_at,
    citations: parseCitationsJson(row.citations_json),
    outcome: row.outcome,
    realizedValue: row.realized_value,
    chosenAction: row.chosen_action,
    resolutionNotes: row.resolution_notes,
    resolvedAt: row.resolved_at,
  });
}

function summarizeCategory(rows: readonly LedgerRow[]): CategoryCalibrationSummary {
  let resolved = 0;
  let hits = 0;
  let correct = 0;
  let brierSum = 0;
  let confSum = 0;

  for (const row of rows) {
    if (row.outcome === null) continue;
    resolved += 1;
    const y = row.outcome;
    const p = row.predicted_confidence;
    if (y === 1) hits += 1;
    if ((p >= 0.5 ? 1 : 0) === y) correct += 1;
    brierSum += (p - y) ** 2;
    confSum += p;
  }

  const total = rows.length;
  const unresolved = total - resolved;
  if (resolved === 0) {
    return Object.freeze({
      total,
      resolved: 0,
      unresolved,
      hits: 0,
      misses: 0,
      brierScore: null,
      hitRate: null,
      observedOutcomeRate: null,
      meanPredictedConfidence: null,
      overconfidenceBias: null,
    });
  }

  const meanConf = confSum / resolved;
  const observedRate = hits / resolved;
  return Object.freeze({
    total,
    resolved,
    unresolved,
    hits,
    misses: resolved - hits,
    brierScore: round6(brierSum / resolved),
    hitRate: round6(correct / resolved),
    observedOutcomeRate: round6(observedRate),
    meanPredictedConfidence: round6(meanConf),
    overconfidenceBias: round6(meanConf - observedRate),
  });
}

/** Apply the strict SQLite schema for the prediction calibration ledger. */
export function applyPredictionCalibrationSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_prediction_ledger (
      prediction_id TEXT PRIMARY KEY CHECK(length(prediction_id) BETWEEN 1 AND 128),
      candidate_id TEXT NOT NULL CHECK(length(candidate_id) BETWEEN 1 AND 128),
      category TEXT NOT NULL CHECK(length(category) BETWEEN 1 AND 128),
      action_choice TEXT NOT NULL CHECK(action_choice IN ('act_now', 'defer_24h', 'delegate', 'drop')),
      title TEXT NOT NULL CHECK(length(title) <= 512),
      predicted_confidence REAL NOT NULL CHECK(predicted_confidence >= 0.0 AND predicted_confidence <= 1.0),
      raw_confidence REAL NOT NULL CHECK(raw_confidence >= 0.0 AND raw_confidence <= 1.0),
      expected_value REAL NOT NULL,
      regret_risk REAL NOT NULL CHECK(regret_risk >= 0.0 AND regret_risk <= 1.0),
      advisory_only INTEGER NOT NULL DEFAULT 1 CHECK(advisory_only = 1),
      recorded_at TEXT NOT NULL,
      citations_json TEXT NOT NULL,
      outcome INTEGER CHECK(outcome IS NULL OR outcome IN (0, 1)),
      realized_value REAL,
      chosen_action TEXT CHECK(chosen_action IS NULL OR chosen_action IN ('act_now', 'defer_24h', 'delegate', 'drop')),
      resolution_notes TEXT,
      resolved_at TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_world_prediction_ledger_category
      ON world_prediction_ledger(category, outcome, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_world_prediction_ledger_candidate
      ON world_prediction_ledger(candidate_id);
  `);
}

/**
 * SQLite-backed calibration ledger tracking advisory predictions and their observed outcomes.
 * Computes Brier score, hit rate, overconfidence bias, ECE, BSS, and empirical Bayes
 * log-odds calibration adjustments so predictive accuracy measurably improves over time.
 */
export class PredictionCalibrationLedger implements PredictionCalibrationProvider {
  readonly #db: Database;
  readonly #ownsDb: boolean;
  readonly #priorStrength: number;
  readonly #minResolvedForCalibration: number;
  readonly #minCategoryResolvedForCalibration: number;

  constructor(options?: string | Database | PredictionCalibrationLedgerOptions) {
    let resolvedOptions: PredictionCalibrationLedgerOptions;
    if (options === undefined) {
      resolvedOptions = {};
    } else if (typeof options === "string") {
      resolvedOptions = { dbPath: options };
    } else if (options instanceof Database) {
      resolvedOptions = { db: options };
    } else {
      resolvedOptions = options;
    }

    if (resolvedOptions.db !== undefined) {
      this.#db = resolvedOptions.db;
      this.#ownsDb = false;
    } else {
      const path = resolvedOptions.dbPath ?? ":memory:";
      const isFileBacked = path !== ":memory:" && path.length > 0;
      const existedBefore = isFileBacked && existsSync(path);
      this.#db = new Database(path, { create: true });
      this.#ownsDb = true;
      if (isFileBacked && !existedBefore) {
        try {
          chmodSync(path, 0o600);
        } catch {
          // Best-effort permission tightening on platforms supporting POSIX modes.
        }
      }
      if (isFileBacked) {
        this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      }
    }

    this.#priorStrength =
      resolvedOptions.priorStrength !== undefined &&
      Number.isFinite(resolvedOptions.priorStrength) &&
      resolvedOptions.priorStrength > 0
        ? resolvedOptions.priorStrength
        : PREDICTION_CALIBRATION_DEFAULT_PRIOR_STRENGTH;

    this.#minResolvedForCalibration =
      resolvedOptions.minResolvedForCalibration !== undefined &&
      Number.isSafeInteger(resolvedOptions.minResolvedForCalibration) &&
      resolvedOptions.minResolvedForCalibration >= 1
        ? resolvedOptions.minResolvedForCalibration
        : PREDICTION_CALIBRATION_DEFAULT_MIN_RESOLVED;

    this.#minCategoryResolvedForCalibration =
      resolvedOptions.minCategoryResolvedForCalibration !== undefined &&
      Number.isSafeInteger(resolvedOptions.minCategoryResolvedForCalibration) &&
      resolvedOptions.minCategoryResolvedForCalibration >= 1
        ? resolvedOptions.minCategoryResolvedForCalibration
        : PREDICTION_CALIBRATION_DEFAULT_MIN_CATEGORY_RESOLVED;

    applyPredictionCalibrationSchema(this.#db);
  }

  /** Record a strictly advisory prediction prior to observing its real-world outcome. */
  recordPrediction(
    input: RecordPredictionInput | PredictedAction,
    overrides?: {
      readonly id?: string;
      readonly actionChoice?: CounterfactualAction;
      readonly recordedAt?: string;
    },
  ): PredictionLedgerEntry {
    const normalized: RecordPredictionInput = isPredictedActionInput(input)
      ? {
          ...(overrides?.id !== undefined ? { id: overrides.id } : {}),
          candidateId: input.id,
          category: input.actionKind,
          actionChoice: overrides?.actionChoice ?? "act_now",
          title: input.title,
          confidence: input.confidence,
          rawConfidence: input.rawConfidence,
          expectedValue: input.expectedValue,
          regretRisk: input.regretRisk,
          ...(overrides?.recordedAt !== undefined ? { recordedAt: overrides.recordedAt } : {}),
          citations: input.citations,
        }
      : {
          ...input,
          ...(overrides?.id !== undefined ? { id: overrides.id } : {}),
          ...(overrides?.actionChoice !== undefined ? { actionChoice: overrides.actionChoice } : {}),
          ...(overrides?.recordedAt !== undefined ? { recordedAt: overrides.recordedAt } : {}),
        };

    const id = assertNonEmptyString(normalized.id ?? ulid(), "id", 128);
    const candidateId = assertNonEmptyString(normalized.candidateId, "candidateId", 128);
    const category = assertNonEmptyString(normalized.category, "category", 128);
    const actionChoice = assertValidAction(normalized.actionChoice ?? "act_now", "actionChoice");
    const title = assertNonEmptyString(normalized.title, "title", 512);
    const confidence = round6(clampProbability(normalized.confidence, 0, 1));
    const rawConfidence = round6(
      clampProbability(normalized.rawConfidence ?? normalized.confidence, 0, 1),
    );
    if (!Number.isFinite(normalized.expectedValue)) {
      throw new RangeError("expectedValue must be a finite number");
    }
    const expectedValue = Math.round(normalized.expectedValue * 10_000) / 10_000;
    const regretRisk = round6(clampProbability(normalized.regretRisk, 0, 1));
    const recordedAt = assertValidTimestamp(
      normalized.recordedAt,
      () => new Date().toISOString(),
      "recordedAt",
    );
    const citationsJson = normalized.citations ? canonicalJson(normalized.citations) : "null";

    this.#db
      .query(
        `INSERT INTO world_prediction_ledger (
          prediction_id, candidate_id, category, action_choice, title,
          predicted_confidence, raw_confidence, expected_value, regret_risk,
          advisory_only, recorded_at, citations_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        candidateId,
        category,
        actionChoice,
        title,
        confidence,
        rawConfidence,
        expectedValue,
        regretRisk,
        recordedAt,
        citationsJson,
      );

    const inserted = this.getPrediction(id);
    if (inserted === null) {
      throw new Error(`failed to read recorded prediction ${id}`);
    }
    return inserted;
  }

  /**
   * Resolve a previously recorded prediction with its actual outcome.
   * Resolutions are immutable once recorded so calibration history cannot be silently altered.
   */
  resolvePrediction(id: string, actualOutcome: ActualPredictionOutcome): PredictionLedgerEntry {
    const cleanId = assertNonEmptyString(id, "id", 128);
    const existing = this.#db
      .query<LedgerRow, [string]>(
        "SELECT * FROM world_prediction_ledger WHERE prediction_id = ?",
      )
      .get(cleanId);

    if (existing === null) {
      throw new Error(`prediction not found: ${cleanId}`);
    }
    if (existing.outcome !== null) {
      throw new Error(`prediction already resolved: ${cleanId}`);
    }

    let binaryOutcome: 0 | 1;
    let realizedValue: number | null = null;
    let chosenAction: CounterfactualAction | null = null;
    let notes: string | null = null;
    let resolvedAtInput: string | undefined;

    if (typeof actualOutcome === "boolean") {
      binaryOutcome = actualOutcome ? 1 : 0;
    } else if (actualOutcome === 0 || actualOutcome === 1) {
      binaryOutcome = actualOutcome;
    } else {
      binaryOutcome =
        actualOutcome.outcome === true || actualOutcome.outcome === 1
          ? 1
          : actualOutcome.outcome === false || actualOutcome.outcome === 0
            ? 0
            : (() => {
                throw new RangeError("actualOutcome.outcome must be boolean or 0 | 1");
              })();
      if (actualOutcome.realizedValue !== undefined) {
        if (!Number.isFinite(actualOutcome.realizedValue)) {
          throw new RangeError("realizedValue must be a finite number");
        }
        realizedValue = Math.round(actualOutcome.realizedValue * 10_000) / 10_000;
      }
      if (actualOutcome.chosenAction !== undefined) {
        chosenAction = assertValidAction(actualOutcome.chosenAction, "chosenAction");
      }
      if (actualOutcome.notes !== undefined) {
        notes = actualOutcome.notes.slice(0, 2048);
      }
      resolvedAtInput = actualOutcome.resolvedAt;
    }

    const resolvedAt = assertValidTimestamp(
      resolvedAtInput,
      () => new Date().toISOString(),
      "resolvedAt",
    );

    const updated = this.#db
      .query(
        `UPDATE world_prediction_ledger
            SET outcome = ?,
                realized_value = ?,
                chosen_action = ?,
                resolution_notes = ?,
                resolved_at = ?
          WHERE prediction_id = ? AND outcome IS NULL`,
      )
      .run(binaryOutcome, realizedValue, chosenAction, notes, resolvedAt, cleanId);

    if (updated.changes !== 1) {
      throw new Error(`failed to resolve prediction: ${cleanId}`);
    }

    const row = this.getPrediction(cleanId);
    if (row === null) {
      throw new Error(`failed to read resolved prediction: ${cleanId}`);
    }
    return row;
  }

  getPrediction(id: string): PredictionLedgerEntry | null {
    const row = this.#db
      .query<LedgerRow, [string]>(
        "SELECT * FROM world_prediction_ledger WHERE prediction_id = ?",
      )
      .get(id);
    return row === null ? null : rowToEntry(row);
  }

  listPredictions(filter: ListPredictionsFilter = {}): readonly PredictionLedgerEntry[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.category !== undefined) {
      clauses.push("category = ?");
      params.push(filter.category);
    }
    if (filter.candidateId !== undefined) {
      clauses.push("candidate_id = ?");
      params.push(filter.candidateId);
    }
    if (filter.actionChoice !== undefined) {
      clauses.push("action_choice = ?");
      params.push(assertValidAction(filter.actionChoice, "actionChoice"));
    }
    if (filter.resolved === true) {
      clauses.push("outcome IS NOT NULL");
    } else if (filter.resolved === false) {
      clauses.push("outcome IS NULL");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitClause =
      filter.limit !== undefined && Number.isSafeInteger(filter.limit) && filter.limit >= 1
        ? `LIMIT ${filter.limit}`
        : "";

    const rows = this.#db
      .query<LedgerRow, (string | number)[]>(
        `SELECT * FROM world_prediction_ledger ${where} ORDER BY recorded_at ASC, prediction_id ASC ${limitClause}`,
      )
      .all(...params);

    return rows.map(rowToEntry);
  }

  /**
   * Compute full calibration scorecard: Brier score, hit rate, observed outcome rate,
   * signed overconfidence bias, Expected Calibration Error (ECE), Brier Skill Score (BSS),
   * value error, reliability bins, and per-category breakdown.
   */
  calibrationScorecard(
    options: CalibrationScorecardOptions = {},
  ): PredictionCalibrationScorecard {
    const clauses: string[] = [];
    const params: string[] = [];

    if (options.category !== undefined) {
      clauses.push("category = ?");
      params.push(options.category);
    }
    if (options.actionChoice !== undefined) {
      clauses.push("action_choice = ?");
      params.push(assertValidAction(options.actionChoice, "actionChoice"));
    }
    if (options.since !== undefined) {
      clauses.push("recorded_at >= ?");
      params.push(options.since);
    }
    if (options.until !== undefined) {
      clauses.push("recorded_at <= ?");
      params.push(options.until);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#db
      .query<LedgerRow, string[]>(
        `SELECT * FROM world_prediction_ledger ${where} ORDER BY recorded_at ASC, prediction_id ASC`,
      )
      .all(...params);

    const numBins =
      options.numBins !== undefined &&
      Number.isSafeInteger(options.numBins) &&
      options.numBins >= 1 &&
      options.numBins <= 100
        ? options.numBins
        : PREDICTION_CALIBRATION_DEFAULT_BINS;

    const categoryGroups = new Map<string, LedgerRow[]>();
    const resolvedRows: LedgerRow[] = [];

    for (const row of rows) {
      const list = categoryGroups.get(row.category);
      if (list === undefined) {
        categoryGroups.set(row.category, [row]);
      } else {
        list.push(row);
      }
      if (row.outcome !== null) {
        resolvedRows.push(row);
      }
    }

    const byCategoryRecord = Object.create(null) as Record<string, CategoryCalibrationSummary>;
    for (const category of [...categoryGroups.keys()].sort()) {
      const group = categoryGroups.get(category);
      if (group !== undefined) {
        byCategoryRecord[category] = summarizeCategory(group);
      }
    }
    const byCategory = Object.freeze(byCategoryRecord);

    const total = rows.length;
    const resolved = resolvedRows.length;
    const unresolved = total - resolved;

    if (resolved === 0) {
      return Object.freeze({
        schema: PREDICTION_CALIBRATION_SCHEMA,
        advisoryOnly: true as const,
        executionPermit: false as const,
        total,
        resolved: 0,
        unresolved,
        hits: 0,
        misses: 0,
        correctPredictions: 0,
        brierScore: null,
        hitRate: null,
        observedOutcomeRate: null,
        meanPredictedConfidence: null,
        overconfidenceBias: null,
        expectedCalibrationError: null,
        brierSkillScore: null,
        meanAbsoluteValueError: null,
        bins: Object.freeze([]),
        byCategory,
      });
    }

    let brierSum = 0;
    let confSum = 0;
    let hits = 0;
    let correctPredictions = 0;
    let valueErrSum = 0;
    let valueErrCount = 0;

    const buckets = Array.from({ length: numBins }, () => ({
      count: 0,
      confSum: 0,
      outcomeSum: 0,
    }));

    for (const row of resolvedRows) {
      const p = row.predicted_confidence;
      const y = row.outcome as 0 | 1;
      brierSum += (p - y) ** 2;
      confSum += p;
      if (y === 1) hits += 1;
      if ((p >= 0.5 ? 1 : 0) === y) correctPredictions += 1;
      if (row.realized_value !== null) {
        valueErrSum += Math.abs(row.expected_value - row.realized_value);
        valueErrCount += 1;
      }

      const binIndex = Math.min(numBins - 1, Math.max(0, Math.floor(p * numBins)));
      const bucket = buckets[binIndex];
      if (bucket !== undefined) {
        bucket.count += 1;
        bucket.confSum += p;
        bucket.outcomeSum += y;
      }
    }

    const brier = brierSum / resolved;
    const meanConf = confSum / resolved;
    const observedRate = hits / resolved;
    const climatologyBrier = observedRate * (1 - observedRate);
    const brierSkillScore =
      climatologyBrier > 0 ? round6(1 - brier / climatologyBrier) : null;

    const bins: CalibrationReliabilityBin[] = [];
    let ece = 0;
    for (let i = 0; i < numBins; i += 1) {
      const bucket = buckets[i];
      if (bucket === undefined || bucket.count === 0) continue;
      const bucketMeanConf = bucket.confSum / bucket.count;
      const bucketObsRate = bucket.outcomeSum / bucket.count;
      const absGap = Math.abs(bucketMeanConf - bucketObsRate);
      ece += (bucket.count / resolved) * absGap;
      bins.push(
        Object.freeze({
          binIndex: i,
          lower: round6(i / numBins),
          upper: round6((i + 1) / numBins),
          count: bucket.count,
          meanConfidence: round6(bucketMeanConf),
          observedRate: round6(bucketObsRate),
          absGap: round6(absGap),
        }),
      );
    }

    return Object.freeze({
      schema: PREDICTION_CALIBRATION_SCHEMA,
      advisoryOnly: true as const,
      executionPermit: false as const,
      total,
      resolved,
      unresolved,
      hits,
      misses: resolved - hits,
      correctPredictions,
      brierScore: round6(brier),
      hitRate: round6(correctPredictions / resolved),
      observedOutcomeRate: round6(observedRate),
      meanPredictedConfidence: round6(meanConf),
      overconfidenceBias: round6(meanConf - observedRate),
      expectedCalibrationError: round6(ece),
      brierSkillScore,
      meanAbsoluteValueError:
        valueErrCount > 0 ? round6(valueErrSum / valueErrCount) : null,
      bins: Object.freeze(bins),
      byCategory,
    });
  }

  /**
   * Empirically recalibrate a raw heuristic probability using resolved `(raw_confidence, outcome)`
   * history via Beta-shrunk log-odds intercept calibration.
   *
   * Using `raw_confidence` as the anchor prevents oscillation or double-correction across waves,
   * while monotonic log-odds shifting preserves candidate ordering and stays inside `[0.05, 0.95]`.
   */
  calibrateProbability(
    rawConfidence: number,
    category?: string,
    options?: {
      readonly minResolved?: number;
      readonly minCategoryResolved?: number;
    },
  ): ProbabilityCalibrationResult {
    const clampedRaw = round6(
      clampProbability(
        rawConfidence,
        PREDICTION_CALIBRATION_MIN_PROBABILITY,
        PREDICTION_CALIBRATION_MAX_PROBABILITY,
      ),
    );
    const minResolved = options?.minResolved ?? this.#minResolvedForCalibration;
    const minCategoryResolved =
      options?.minCategoryResolved ?? this.#minCategoryResolvedForCalibration;

    const globalAgg = this.#db
      .query<
        { n: number; raw_sum: number | null; hit_sum: number | null },
        []
      >(
        `SELECT COUNT(*) AS n, SUM(raw_confidence) AS raw_sum, SUM(outcome) AS hit_sum
           FROM world_prediction_ledger
          WHERE outcome IS NOT NULL`,
      )
      .get();

    const globalN = globalAgg?.n ?? 0;
    if (globalN < minResolved || globalAgg === null || globalAgg.raw_sum === null || globalAgg.hit_sum === null) {
      return Object.freeze({
        rawConfidence: clampedRaw,
        calibratedConfidence: clampedRaw,
        applied: false,
        scope: "none" as const,
        sampleSize: globalN,
        logitShift: 0,
      });
    }

    let sampleSize = globalN;
    let rawSum = globalAgg.raw_sum;
    let hitSum = globalAgg.hit_sum;
    let scope: "global" | "category" = "global";

    if (category !== undefined && category.trim().length > 0) {
      const catAgg = this.#db
        .query<
          { n: number; raw_sum: number | null; hit_sum: number | null },
          [string]
        >(
          `SELECT COUNT(*) AS n, SUM(raw_confidence) AS raw_sum, SUM(outcome) AS hit_sum
             FROM world_prediction_ledger
            WHERE outcome IS NOT NULL AND category = ?`,
        )
        .get(category);

      if (
        catAgg !== null &&
        catAgg.n >= minCategoryResolved &&
        catAgg.raw_sum !== null &&
        catAgg.hit_sum !== null
      ) {
        sampleSize = catAgg.n;
        rawSum = catAgg.raw_sum;
        hitSum = catAgg.hit_sum;
        scope = "category";
      }
    }

    const meanRaw = clampProbability(
      rawSum / sampleSize,
      PREDICTION_CALIBRATION_MIN_PROBABILITY,
      PREDICTION_CALIBRATION_MAX_PROBABILITY,
    );
    const alpha0 = meanRaw * this.#priorStrength;
    const shrunkObservedRate = clampProbability(
      (alpha0 + hitSum) / (this.#priorStrength + sampleSize),
      PREDICTION_CALIBRATION_MIN_PROBABILITY,
      PREDICTION_CALIBRATION_MAX_PROBABILITY,
    );

    const shift = logit(shrunkObservedRate) - logit(meanRaw);
    const shifted = sigmoid(logit(clampedRaw) + shift);
    const calibrated = round6(
      clampProbability(
        shifted,
        PREDICTION_CALIBRATION_MIN_PROBABILITY,
        PREDICTION_CALIBRATION_MAX_PROBABILITY,
      ),
    );

    return Object.freeze({
      rawConfidence: clampedRaw,
      calibratedConfidence: calibrated,
      applied: true,
      scope,
      sampleSize,
      logitShift: round6(shift),
    });
  }

  /** Close the underlying SQLite connection if owned by this ledger instance. */
  close(): void {
    if (this.#ownsDb) {
      this.#db.close();
    }
  }

  dispose(): void {
    this.close();
  }
}

export function createPredictionCalibrationLedger(
  options?: string | Database | PredictionCalibrationLedgerOptions,
): PredictionCalibrationLedger {
  return new PredictionCalibrationLedger(options);
}
