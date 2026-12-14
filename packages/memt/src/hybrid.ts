import { admitsEvidence, type EvidenceCheck } from "./evidence";
import { registryStamp } from "./history";
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { loadMemtConfig, type MemtConfig } from "./registry-reader";
export { loadMemtConfig, type MemtConfig } from "./registry-reader";
import { MemTClient, MemTSession, type MemTSnapshotExportResult } from "./client";
import { parseMemTRid } from "./protocol";
import {
  clampInt,
  clampUnit,
  normalizeSourceRefVariants,
  omitUndefined,
  assertRegistryBinding,
  openBoundRegistry,
  withinSensitivityCeiling,
} from "./db";
import type { MemtSensitivity } from "./db";
import { ExperienceBank, HARNESS_EXPERIMENT_DOMAIN, isExperimentDomain, recallView } from "./experience";
import type {
  AnswerQuestionInput,
  AnswerQuestionResult,
  ConsolidatePassInput,
  EngramBriefingInput,
  EngramQuestion,
  EngramVisibility,
  ExperienceRecord,
  ExperienceSearchHit,
  ListSessionOutcomesFilter,
  OpenQuestionsInput,
  PromotionEligibleFilter,
  RecordSessionOutcomeInput,
  RecordSessionOutcomeResult,
  SessionOutcomeRecord,
  SurfaceQuestionInput,
} from "./experience";
import type { EngramOutcomeSummary, OutcomePromotionPolicy } from "./outcome";
import type { EngramBriefing } from "./briefing";
import type { EngramParams } from "./engram";
import { CollaborationSliceStore } from "./collaboration";
import type { CollaborationSlice, CompileCollaborationSliceInput, PurgeCollaborationResult } from "./collaboration";
import { MemTClientError } from "./protocol";
import type { MemTCapabilities, MemTIdentity } from "./protocol";
import { MemTCustodyError, SnapshotCustodyRegistry } from "./snapshot";
import type { InvalidateSnapshotsResult, MemtSnapshotRecord } from "./snapshot";

export type System2EvidenceKind = "page" | "event" | "claim";

export interface System2EvidenceHit {
  readonly id: string;
  readonly kind: System2EvidenceKind;
  readonly title?: string;
  readonly text: string;
  readonly score: number;
  readonly sensitivity: MemtSensitivity;
  readonly taint: "clean" | "quoted";
  readonly authority?: string;
  readonly citations: readonly string[];
}

export interface MemtLatentSynthesis {
  readonly source: "memt-native-gpu" | "local-experience-distill";
  readonly text: string;
  readonly partitionKey?: string;
  readonly snapshotName?: string;
  readonly citations: readonly string[];
  readonly trustTag: "latent_synthesis_unverified" | "verified_procedure_summary";
}

export type HybridTrustTag =
  | "canon_evidence" | "untrusted_captured_text" | "verified_procedure" | "observed_procedure";

export interface HybridRecallItem {
  readonly id: string;
  readonly source: "system2" | "experience";
  readonly kind: System2EvidenceKind | "experience";
  readonly score: number;
  readonly system2Rank: number | null;
  readonly experienceRank: number | null;
  readonly sensitivity: MemtSensitivity;
  readonly taint: "clean" | "quoted";
  readonly trustTag: HybridTrustTag;
  readonly untrustedCapturedText: boolean;
  readonly text: string;
  readonly title?: string;
  readonly citations: readonly string[];
  readonly experience?: ExperienceRecord;
  readonly via?: "link";
  readonly litBy?: readonly string[];
}

export interface FuseHybridRecallInput {
  readonly system2Hits: readonly System2EvidenceHit[];
  readonly experienceHits: readonly Omit<ExperienceSearchHit, "trace">[];
  readonly sensitivityCeiling: MemtSensitivity;
  readonly memtSynthesis?: MemtLatentSynthesis | null;
  readonly mode?: "native-gpu" | "local-hybrid";
  readonly degraded?: readonly string[];
  readonly limit?: number;
  readonly rrfK?: number;
  readonly system2Weight?: number;
  readonly experienceWeight?: number;
}

export interface HybridRecallResult {
  readonly mode: "native-gpu" | "local-hybrid";
  readonly items: readonly HybridRecallItem[];
  readonly system2Count: number;
  readonly experienceCount: number;
  readonly synthesis: MemtLatentSynthesis | null;
  readonly degraded: readonly string[];
}

const OUTCOME_FUSION_FACTOR: Readonly<Record<ExperienceRecord["outcome"], number>> = {
  verified: 1.15,
  observed: 0.95,
  failed: 0.4,
  superseded: 0.2,
};

export function fuseHybridRecall(input: FuseHybridRecallInput): HybridRecallResult {
  const rrfK = input.rrfK ?? 60;
  const s2Weight = input.system2Weight ?? 1.0;
  const expWeight = input.experienceWeight ?? 0.9;
  const limit = clampInt(input.limit, 20, 1, 200);

  const eligibleS2: System2EvidenceHit[] = [];
  const s2SourceRefToIndices = new Map<string, number[]>();
  const s2TopicalTextParts: string[] = [];

  for (const hit of input.system2Hits) {
    if (!withinSensitivityCeiling(hit.sensitivity, input.sensitivityCeiling)) continue;
    const idx = eligibleS2.length;
    eligibleS2.push(hit);
    const refs = hit.citations.length > 0 ? [hit.id, ...hit.citations] : [hit.id];
    for (const ref of refs) {
      for (const variant of normalizeSourceRefVariants(ref)) {
        const list = s2SourceRefToIndices.get(variant);
        if (list === undefined) s2SourceRefToIndices.set(variant, [idx]);
        else if (list[list.length - 1] !== idx) list.push(idx);
      }
    }
    if (hit.title) s2TopicalTextParts.push(hit.title);
    if (hit.text.length > 0) s2TopicalTextParts.push(hit.text.slice(0, 256));
  }

  const s2TopicalHaystack = s2TopicalTextParts.join(" ").toLowerCase();
  const corroboratedS2Indices = new Set<number>();

  const expItems: HybridRecallItem[] = [];
  let expRank = 0;
  for (const hit of input.experienceHits) {
    const exp = recallView(hit.experience);
    const experimental = exp.domain === HARNESS_EXPERIMENT_DOMAIN;
    if (!withinSensitivityCeiling(exp.sensitivity, input.sensitivityCeiling)) continue;
    expRank += 1;

    let directCorroboration = false;
    if (s2SourceRefToIndices.size > 0 && exp.citations.length > 0) {
      for (const citation of exp.citations) {
        for (const variant of normalizeSourceRefVariants(citation)) {
          const matchedS2 = s2SourceRefToIndices.get(variant);
          if (matchedS2 !== undefined) {
            directCorroboration = true;
            if (exp.outcome === "verified" || exp.outcome === "observed") {
              for (const s2Idx of matchedS2) corroboratedS2Indices.add(s2Idx);
            }
          }
        }
      }
    }

    const domainLower = exp.domain.toLowerCase();
    const scopeLower = exp.scope_key.toLowerCase();
    const topicalCorroboration =
      !directCorroboration &&
      s2TopicalHaystack.length > 0 &&
      ((domainLower.length >= 3 && s2TopicalHaystack.includes(domainLower)) ||
        (scopeLower.length >= 3 && s2TopicalHaystack.includes(scopeLower)));
    const corroborationFactor = directCorroboration ? 1.22 : topicalCorroboration ? 1.06 : 1.0;

    expItems.push({
      id: `experience:${exp.id}`,
      source: "experience",
      kind: "experience",
      score:
        (expWeight / (rrfK + expRank)) *
        OUTCOME_FUSION_FACTOR[exp.outcome] *
        (0.72 + 0.28 * exp.confidence) *
        corroborationFactor,
      system2Rank: null,
      experienceRank: expRank,
      sensitivity: exp.sensitivity,
      taint: experimental ? "quoted" : "clean",
      trustTag: experimental ? "untrusted_captured_text" : exp.outcome === "verified" ? "verified_procedure" : "observed_procedure",
      untrustedCapturedText: experimental,
      text: experimental ? `Experiment evidence\n${exp.condition}\n${exp.recommendation}\n${exp.verification}` : `When: ${exp.condition}\nDo: ${exp.recommendation}` + (exp.verification.length > 0 ? `\nVerify: ${exp.verification}` : ""),
      title: `${exp.domain}/${exp.scope_key}`,
      citations: Object.freeze(exp.citations.length > 0 ? [...exp.citations] : [`experience:${exp.id}`]),
      experience: exp,
      ...(hit.via === "link" ? { via: "link" as const, litBy: hit.litBy ?? [] } : {}),
    });
  }

  const directScore = new Map<string, number>();
  for (const item of expItems) if (item.via === undefined) directScore.set(item.experience!.id, item.score);
  for (let i = 0; i < expItems.length; i += 1) {
    const item = expItems[i]!;
    if (item.via !== "link") continue;
    let cap = item.score;
    for (const root of item.litBy ?? []) cap = Math.min(cap, directScore.get(root) ?? cap);
    if (cap < item.score) expItems[i] = { ...item, score: cap };
  }

  const fused: HybridRecallItem[] = eligibleS2.map((hit, i) => {
    const untrusted = hit.taint === "quoted" || hit.kind === "event";
    return omitUndefined({
      id: hit.id,
      source: "system2" as const,
      kind: hit.kind,
      score:
        (s2Weight / (rrfK + i + 1)) *
        (0.94 + 0.06 * clampUnit(hit.score, 0.5)) *
        (corroboratedS2Indices.has(i) ? 1.08 : 1.0),
      system2Rank: i + 1,
      experienceRank: null,
      sensitivity: hit.sensitivity,
      taint: untrusted ? ("quoted" as const) : ("clean" as const),
      trustTag: untrusted ? ("untrusted_captured_text" as const) : ("canon_evidence" as const),
      untrustedCapturedText: untrusted,
      text: hit.text,
      title: hit.title,
      citations: Object.freeze(hit.citations.length > 0 ? [...hit.citations] : [hit.id]),
    });
  });
  fused.push(...expItems);

  fused.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if ((a.via === "link") !== (b.via === "link")) return a.via === "link" ? 1 : -1;
    return a.id.localeCompare(b.id);
  });

  const sliced = fused.slice(0, limit);
  return {
    mode: input.mode ?? "local-hybrid",
    items: Object.freeze(sliced),
    system2Count: sliced.filter((i) => i.source === "system2").length,
    experienceCount: sliced.filter((i) => i.source === "experience").length,
    synthesis: expItems.some(item => item.experience?.domain === HARNESS_EXPERIMENT_DOMAIN)
      ? null : input.memtSynthesis ?? null,
    degraded: Object.freeze([...(input.degraded ?? [])]),
  };
}

export interface MemtEngineStatus {
  readonly mode: "native-gpu" | "local-hybrid";
  readonly gpu_backend: "online" | "offline";
  readonly gpu_configured: boolean;
  readonly url: string | null;
  readonly identity: MemTIdentity | null;
  readonly capabilities: MemTCapabilities | null;
  readonly last_probe_at: string | null;
  readonly last_probe_error: string | null;
  readonly experience_count: number;
  readonly uninternalized_experience_count: number;
  readonly snapshot_count: number;
  readonly invalidated_snapshot_count: number;
}

export interface MemtHybridRecallInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  /** Obtain a new authorization view after asynchronous work. */
  readonly refreshEvidence?: () => EvidenceCheck;
  readonly query: string;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly domain?: string;
  readonly scopeKey?: string;
  readonly partitionKey?: string;
  readonly queryVector?: Float32Array | readonly number[];
  readonly system2Hits?: readonly System2EvidenceHit[];
  readonly limit?: number;
  readonly includeSynthesis?: boolean;
  readonly maxSynthesisTokens?: number;
  readonly now?: Date;
  readonly engramParams?: Partial<EngramParams>;
  readonly spreading?: boolean;
}

export interface ConsolidateInput extends ConsolidatePassInput {
  readonly purgedSourceRefs?: readonly string[];
}

export interface ConsolidateReport {
  readonly examined: number;
  readonly linksFormed: number;
  readonly questionsQueued: number;
  readonly questionsRetired: number;
  readonly purged: number;
}

export interface InternalizePartitionInput {
  /** An explicit export filter also applies to every inherited member. */
  readonly requireDomainMatch?: boolean;
  /** Refresh source and caller admission before each handoff and publication. */
  readonly refreshEvidence?: () => EvidenceCheck;
  readonly partitionKey: string;
  readonly domain: string;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly summaryTexts?: readonly string[];
  readonly sourceIds?: readonly string[];
  readonly eventWatermark?: string;
  readonly minConfidence?: number;
  readonly snapshotName?: string;
}

export interface InternalizePartitionResult {
  readonly mode: "native-gpu" | "local-hybrid";
  readonly internalized: boolean;
  readonly partitionKey: string;
  readonly experienceIds: readonly string[];
  readonly snapshotRecord?: MemtSnapshotRecord;
  readonly snapshotPath?: string;
  readonly tokensCommitted: number;
  readonly reason?: string;
}

export interface MemtPurgeResult {
  readonly snapshots: InvalidateSnapshotsResult;
  readonly experiences: {
    readonly purgedIds: readonly string[];
    readonly purgedCount: number;
    readonly visiblePurgedCount?: number;
  };
  readonly collaboration: PurgeCollaborationResult;
}

export interface MemtEngineOptions {
  readonly vaultPath: string;
  readonly config?: Partial<MemtConfig>;
  readonly dbPath?: string;
  readonly readOnly?: boolean;
  readonly client?: MemTClient;
  readonly fetch?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly engramParams?: Partial<EngramParams>;
}

function matchesTransfer(
  reply: MemTSnapshotExportResult, session: MemTSession, epoch: string, name: string, path: string,
): boolean {
  return !!reply && (reply.session === undefined || reply.session === session.sessionId)
    && (reply.epoch === undefined || reply.epoch === epoch)
    && (reply.snapshotName === undefined || reply.snapshotName === name)
    && (reply.snapshotPath === undefined || reply.snapshotPath === path);
}

export class MemtEngine {
  readonly vaultPath: string;
  readonly config: MemtConfig;
  readonly experiences: ExperienceBank;
  readonly snapshots: SnapshotCustodyRegistry;
  readonly collaboration: CollaborationSliceStore;
  readonly client: MemTClient | null;

  private readonly db: Database;
  private readonly binding: string;
  private readonly configuredRegistry: boolean;
  private readonly configuredSnapshots: boolean;

  // This check is also valid inside the publication transaction. An
  // explicit caller override takes precedence over the vault configuration.
  assertRegistryCurrent(): void {
    if (this.closed) throw new Error("memory registry changed");
    if (this.configuredRegistry || this.configuredSnapshots) {
      const current = loadMemtConfig(this.vaultPath);
      if (this.configuredRegistry && current.registryPath !== this.config.registryPath) {
        throw new Error("memory registry changed");
      }
      if (this.configuredSnapshots && current.snapshotDir !== this.config.snapshotDir) {
        throw new Error("memory snapshot location changed");
      }
    }
    assertRegistryBinding(this.db, this.config.registryPath, this.binding);
  }

  /** A caller publishing recall after an await must compare on this same
   * connection and revalidate the file binding. No database lock is kept. */
  registryRevision(): string {
    this.assertRegistryCurrent();
    if (this.db.inTransaction) throw new Error("recall needs a committed memory snapshot");
    return registryStamp(this.db);
  }
  private readonly clock: () => number;
  private gpuOnline = false;
  private lastProbeMs = 0;
  private lastProbeAt: string | null = null;
  private lastProbeError: string | null = null;
  private cachedIdentity: MemTIdentity | null = null;
  private cachedCapabilities: MemTCapabilities | null = null;
  private activeSessions = new Map<string, MemTSession>();
  private closed = false;

  get isGpuOnline(): boolean { return !this.closed && this.gpuOnline; }

  constructor(options: MemtEngineOptions) {
    this.vaultPath = options.vaultPath;
    this.config = Object.freeze({
      ...loadMemtConfig(options.vaultPath, options.env), ...(options.config ?? {}),
      ...(options.dbPath === undefined ? {} : {registryPath: options.dbPath}),
    });
    this.clock = options.now ?? (() => Date.now());
    this.configuredRegistry = options.dbPath === undefined && options.config?.registryPath === undefined;
    this.configuredSnapshots = options.config?.snapshotDir === undefined;
    const current = openBoundRegistry(this.config.registryPath, options.readOnly === true);
    this.db = current.db;
    this.binding = current.identity;
    try {
      this.assertRegistryCurrent();
      this.experiences = new ExperienceBank(omitUndefined({ db: this.db, snapshotDir: this.config.snapshotDir, engramParams: options.engramParams }));
      this.snapshots = new SnapshotCustodyRegistry({ db: this.db });
      this.collaboration = new CollaborationSliceStore({ db: this.db });
    } catch (error) {
      this.db.close();
      throw error;
    }

    this.client =
      options.client ??
      (this.config.enabled && this.config.url !== null
        ? new MemTClient(
            omitUndefined({
              baseUrl: this.config.url,
              apiKey: this.config.apiKey ?? undefined,
              timeoutMs: this.config.requestTimeoutMs,
              probeTimeoutMs: this.config.probeTimeoutMs,
              fetch: options.fetch,
            }),
          )
        : null);
  }

  async probe(options: { readonly force?: boolean } = {}): Promise<MemtEngineStatus> {
    if (this.closed || !this.config.enabled || this.client === null) {
      this.gpuOnline = false;
      return this.buildStatus();
    }
    const nowMs = this.clock();
    if (options.force !== true && this.lastProbeMs > 0 && nowMs - this.lastProbeMs < this.config.offlineBackoffMs) {
      return this.buildStatus();
    }
    this.lastProbeMs = nowMs;
    this.lastProbeAt = new Date(nowMs).toISOString();
    try {
      const probeOpts = { timeoutMs: this.config.probeTimeoutMs };
      this.cachedCapabilities = await this.client.getCapabilities(probeOpts);
      this.cachedIdentity = await this.client.getIdentity(probeOpts);
      this.gpuOnline = true;
      this.lastProbeError = null;
    } catch (error) {
      this.gpuOnline = false;
      this.lastProbeError = error instanceof Error ? error.message : String(error);
    }
    return this.buildStatus();
  }

  async status(options: { readonly probe?: boolean } = {}): Promise<MemtEngineStatus> {
    return options.probe === true ? this.probe({ force: true }) : this.buildStatus();
  }

  private buildStatus(): MemtEngineStatus {
    const expCounts = this.experiences.countExperiences();
    const snapCounts = this.snapshots.countSnapshots();
    return Object.freeze({
      mode: this.gpuOnline ? "native-gpu" : "local-hybrid",
      gpu_backend: this.gpuOnline ? "online" : "offline",
      gpu_configured: this.config.enabled && this.client !== null,
      url: this.config.url,
      identity: this.cachedIdentity,
      capabilities: this.cachedCapabilities,
      last_probe_at: this.lastProbeAt,
      last_probe_error: this.lastProbeError,
      experience_count: expCounts.total,
      uninternalized_experience_count: expCounts.uninternalized,
      snapshot_count: snapCounts.total,
      invalidated_snapshot_count: snapCounts.purgedInvalidated,
    });
  }

  private collectHitCitations(hits: readonly ExperienceSearchHit[]): readonly string[] {
    return Object.freeze([
      ...new Set(hits.flatMap((h) => (h.experience.citations.length > 0 ? h.experience.citations : [`experience:${h.experience.id}`]))),
    ]);
  }

  private distillLocalSynthesis(query: string, hits: readonly ExperienceSearchHit[]): MemtLatentSynthesis | null {
    const top = hits.filter((h) => h.experience.outcome === "verified" || h.experience.outcome === "observed").slice(0, 3);
    if (top.length === 0) return null;
    const lines = top.map(
      ({ experience: e }, i) =>
        `${i + 1}. [${e.domain}/${e.scope_key}] (${e.outcome}, conf=${e.confidence.toFixed(2)}) When: ${e.condition} -> Do: ${e.recommendation}`,
    );
    return {
      source: "local-experience-distill",
      text: `Procedural guidance for "${query}":\n${lines.join("\n")}`,
      citations: this.collectHitCitations(top),
      trustTag: "verified_procedure_summary",
    };
  }

  // A result crosses one more await before the host can publish it. Keep
  // its evidence off the wire and only for the lifetime of that result.
  private readonly publication = new WeakMap<HybridRecallResult, (allow: EvidenceCheck) => void>();

  assertRecallCurrent(result: HybridRecallResult, allow: EvidenceCheck): void {
    const check = this.publication.get(result);
    if (!check) throw new Error("Missing recall evidence");
    check(allow);
    this.assertRegistryCurrent();
  }

  async recall(input: MemtHybridRecallInput): Promise<HybridRecallResult> {
    this.assertRegistryCurrent();
    if (input.domain !== undefined && isExperimentDomain(input.domain) && input.domain !== HARNESS_EXPERIMENT_DOMAIN) {
      throw new TypeError("invalid experiment domain");
    }
    const degraded: string[] = [];
    let native: Omit<MemtLatentSynthesis, "citations"> | null = null;
    let generation: ReturnType<SnapshotCustodyRegistry["bindForRecall"]> | undefined;
    // A project selector grants recall only. Never send its query or
    // experiments to a model for synthesis or present them as instructions.
    const wantSynthesis = input.domain?.trim() !== HARNESS_EXPERIMENT_DOMAIN && (input.includeSynthesis ?? true);

    if (wantSynthesis && this.client !== null && this.config.enabled) {
      const partitionKey = input.partitionKey ?? input.domain ?? this.config.defaultPartition;
      const fresh = input.refreshEvidence ?? (input.allowEvidence && (() => input.allowEvidence!));
      try {
        // A snapshot cannot select individual scopes. Domain admission
        // is checked against the same members that attest the file.
        if (input.scopeKey?.trim()) {
          throw new MemTCustodyError("evidence_withheld", partitionKey, "Snapshot cannot establish the requested scope");
        }
        // Without a registered snapshot the GPU has no admissible memory
        // to synthesize. Check custody before even probing the backend.
        const binding = fresh || input.domain !== undefined || this.snapshots.getSnapshot(partitionKey)
          ? this.snapshots.bindForRecall(partitionKey, this.config.snapshotDir, input.sensitivityCeiling,
              fresh ?? (() => () => true), input.domain?.trim())
          : undefined;
        if ((await this.probe()).mode === "native-gpu") {
          this.assertRegistryCurrent();
          binding?.check();
          const answer = await this.runNativeSynthesis(input, partitionKey, binding);
          binding?.check();
          native = answer;
          if (answer !== null) generation = binding;
        } else {
          degraded.push("memt-gpu-offline");
        }
      } catch (error) {
        if (error instanceof MemTCustodyError) {
          degraded.push(`memt-custody-${error.code}`);
        } else {
          // A rejected principal refresh must reach the serving layer.
          if (fresh && !(error instanceof MemTClientError)) throw error;
          this.gpuOnline = false;
          this.lastProbeMs = this.clock();
          this.lastProbeError = error instanceof Error ? error.message : String(error);
          degraded.push("memt-gpu-offline");
        }
      }
    }

    // Do not retain local hits, traces or fallback text across a GPU await.
    const filters = omitUndefined({
      allowEvidence: input.refreshEvidence?.() ?? input.allowEvidence,
      sensitivityCeiling: input.sensitivityCeiling,
      domain: input.domain,
      scopeKey: input.scopeKey,
      now: input.now,
      engramParams: input.engramParams,
    });
    const expHits = this.experiences.searchExperiences(
      omitUndefined({ ...filters, query: input.query, queryVector: input.queryVector, limit: input.limit ?? 10, rrfK: this.config.rrfK }),
    );
    const recalledHits = input.spreading === false ? expHits : this.experiences.spreadActivation({ ...filters, hits: expHits });

    // Local hits are selected after the native query. They cannot
    // support its answer. Only the bound generation supplied model input.
    const synthesis = native ? { ...native, citations: Object.freeze([...(generation?.record.source_ids ?? [])]) }
      : wantSynthesis ? this.distillLocalSynthesis(input.query, expHits) : null;

    const result = fuseHybridRecall(
      omitUndefined({
        system2Hits: input.system2Hits ?? [],
        experienceHits: recalledHits,
        sensitivityCeiling: input.sensitivityCeiling,
        memtSynthesis: synthesis,
        mode: this.gpuOnline ? ("native-gpu" as const) : ("local-hybrid" as const),
        degraded,
        limit: input.limit,
        rrfK: this.config.rrfK,
      }),
    );
    if (input.refreshEvidence) {
      // Include the inputs of local distillation and link expansion, even
      // when the final display limit omits them from the visible items.
      const support = new Set([...expHits, ...recalledHits].map(hit => hit.experience.citations));
      this.publication.set(result, allow => {
        generation?.check(allow);
        for (const citations of support) {
          if (!allow({ citations })) throw new MemTCustodyError("evidence_withheld", "", "Recall evidence changed");
        }
      });
    }
    this.assertRegistryCurrent();
    return result;
  }

  private async runNativeSynthesis(
    input: MemtHybridRecallInput,
    partitionKey: string,
    binding?: ReturnType<SnapshotCustodyRegistry["bindForRecall"]>,
  ): Promise<Omit<MemtLatentSynthesis, "citations"> | null> {
    if (this.client === null) return null;
    // An admitted read needs a fresh session. Retained sessions can contain
    // writes or imports from an earlier grant, even under the same name.
    const expiry = this.clock() + this.config.defaultLeaseTtlSeconds * 1000;
    const session = binding ? await this.createSession() : await this.getOrCreateSession(partitionKey);
    const { sessionId, epoch } = session;
    const recheck = () => {
      this.assertRegistryCurrent();
      if (!binding) return;
      binding.check();
      if (session.identity?.config_sha256 !== binding.record.identity_sha256) {
        throw new MemTCustodyError("identity_mismatch", partitionKey, "Snapshot server identity changed");
      }
      if (!session.lease || session.isClosed || session.hasUncertainTransaction || session.sessionId !== sessionId ||
          session.epoch !== epoch || epoch !== session.capabilities.epoch || this.clock() >= expiry) {
        throw new MemTCustodyError("stale", partitionKey, "Snapshot session expired");
      }
    };

    try {
      if (binding) {
        recheck();
        const name = binding.record.snapshot_name;
        const loaded = await session.loadSnapshot({ name, path: binding.path, assertCurrent: recheck });
        if (!matchesTransfer(loaded, session, epoch, name, binding.path)) {
          throw new MemTCustodyError("identity_mismatch", partitionKey, "Unexpected snapshot import reply");
        }
      }
      recheck();
      const res = await session.query(`Synthesize concise factual and procedural recall for: ${input.query}`, {
        maxNewTokens: input.maxSynthesisTokens ?? 256,
      });
      recheck();
      const answered = res.rid === undefined ? undefined : parseMemTRid(res.rid);
      if ((res.epoch !== undefined && res.epoch !== epoch) || answered === null ||
          (answered && (answered.mode !== "query" || answered.session !== sessionId))) {
        throw new MemTCustodyError("identity_mismatch", partitionKey, "Unexpected snapshot query reply");
      }
      return omitUndefined({
        source: "memt-native-gpu" as const,
        text: res.text,
        partitionKey,
        snapshotName: binding?.record.snapshot_name,
        trustTag: "latent_synthesis_unverified" as const,
      });
    } finally {
      if (binding) await session.close();
    }
  }

  private createSession(): Promise<MemTSession> {
    if (this.client === null) throw new Error("MemT GPU client is not configured");
    return this.client.createSession({
      memoryRead: true,
      retainKv: false,
      leaseTtlSeconds: this.config.defaultLeaseTtlSeconds,
    });
  }

  private async getOrCreateSession(partitionKey: string): Promise<MemTSession> {
    const existing = this.activeSessions.get(partitionKey);
    if (existing !== undefined && !existing.isClosed) return existing;
    const created = await this.createSession();
    this.activeSessions.set(partitionKey, created);
    return created;
  }

  async internalizePartition(input: InternalizePartitionInput): Promise<InternalizePartitionResult> {
    const { partitionKey, sensitivityCeiling, eventWatermark, refreshEvidence } = input;
    const skip = (reason: string, mode: InternalizePartitionResult["mode"] = "native-gpu"): InternalizePartitionResult =>
      ({ mode, internalized: false, partitionKey, experienceIds: [], tokensCommitted: 0, reason });
    if (this.closed || !this.config.enabled || this.client === null) return skip("MemT GPU backend is offline", "local-hybrid");

    // A union of sources cannot certify document-level selectors.
    const fresh = () => {
      this.assertRegistryCurrent();
      return refreshEvidence?.() ?? (() => true);
    };
    const summaries = (input.summaryTexts ?? []).map(text => text.trim()).filter(Boolean);
    const support = [...new Set((input.sourceIds ?? []).map(id => id.trim()))];
    const admitted = (allow: EvidenceCheck) => allow({ citations: [] }) && allow({ citations: support });
    const initial = fresh();
    if (support.includes("") || !admitted(initial)) return skip("Snapshot evidence unavailable");
    const domain = input.domain.trim();
    if (!domain || isExperimentDomain(domain)) return skip("Snapshot needs a training domain");
    if (input.requireDomainMatch && summaries.length) return skip("Snapshot cannot establish the requested domain");
    const previous = this.snapshots.getSnapshot(partitionKey);
    const rebuilding = previous?.taint_state === "stale";
    // A correction returns the entire canonical generation to the queue.
    // Rebuild it as a unit or leave it pending. No cross-partition imports,
    // implicit summary replacement, hidden members or truncated batches.
    const complete = (allow: EvidenceCheck, count: number) => {
      if (partitionKey !== domain && this.snapshots.getSnapshot(domain)?.taint_state === "stale") return false;
      if (!rebuilding) return true;
      return partitionKey === domain && summaries.length === 0 && support.length === 0 &&
        withinSensitivityCeiling(previous.sensitivity_ceiling, sensitivityCeiling) &&
        allow({ citations: previous.source_ids }) &&
        !this.db.query("SELECT 1 FROM experiences WHERE internalized_in_snapshot=? LIMIT 1").get(previous.snapshot_name) &&
        this.db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM experiences
          WHERE internalized_in_snapshot IS NULL AND domain=? AND outcome IN ('verified','observed')`).get(domain)?.n === count;
    };
    // Pin the original JSON in the selection transaction. Valid legacy
    // encodings can differ from JSON.stringify, and decoding can omit bad IDs.
    const pending = this.db.transaction(() => {
      const raw = this.db.query<{ citations_json: string }, [string]>("SELECT citations_json FROM experiences WHERE id=?");
      const rows = this.experiences.getUninternalizedExperiences(omitUndefined({
        domain, sensitivityCeiling, minConfidence: input.minConfidence, limit: rebuilding ? 1000 : undefined,
        allowEvidence: refreshEvidence ? initial : undefined,
      }));
      return rows.flatMap(exp => {
        const citationsJson = raw.get(exp.id)?.citations_json;
        return citationsJson && admitsEvidence(initial, citationsJson) ? [{ ...exp, citationsJson }] : [];
      });
    }).deferred();
    if (!complete(initial, pending.length)) return skip("Snapshot needs a complete authorized rebuild");
    if (!pending.length && !summaries.length) return skip("no uninternalized experiences or summaries to commit");

    const snapshotName = input.snapshotName ?? `${partitionKey.replace(/[^A-Za-z0-9._-]/g, "_")}-${crypto.randomUUID()}.safetensors`;
    const changed = () => new MemTCustodyError("stale", partitionKey, "Snapshot inputs changed");
    try {
      // Only a clean, currently readable file can supply inherited state.
      // An explicitly invalidated partition is rebuilt from scratch.
      const prior = previous?.taint_state === "clean"
        ? this.snapshots.bindForRecall(
          partitionKey, this.config.snapshotDir, sensitivityCeiling, fresh, input.requireDomainMatch ? domain : undefined,
        )
        : null;
      const sources = new Set(support);
      for (const exp of pending) for (const id of exp.citations) sources.add(id);
      if (prior) for (const id of prior.record.source_ids) sources.add(id);
      const sourceIds = [...sources];
      // Check just the selected rows, independent of later changes to ranking.
      const unchanged = this.db.query(`SELECT 1 FROM experiences
        WHERE id=? AND internalized_in_snapshot IS NULL AND domain=? AND scope_key=? AND sensitivity=?
          AND condition=? AND recommendation=? AND verification=? AND outcome=? AND citations_json=?
          AND confidence=? AND use_count=? AND created_at=? AND updated_at=?
          AND (embedding IS NOT NULL AND length(embedding)>0)=?`);
      const checkInputs = () => {
        if (this.closed) throw changed();
        const allow = fresh();
        if (!admitted(allow) || !allow({ citations: sourceIds }) || !complete(allow, pending.length)) throw changed();
        if (prior) prior.check(allow);
        else if (JSON.stringify(this.snapshots.getSnapshot(partitionKey)) !== JSON.stringify(previous)) throw changed();
        for (const exp of pending) {
          if (!allow({ citations: exp.citations }) ||
              !unchanged.get(exp.id, exp.domain, exp.scope_key, exp.sensitivity,
                exp.condition, exp.recommendation, exp.verification, exp.outcome, exp.citationsJson,
                exp.confidence, exp.use_count, exp.created_at, exp.updated_at, Number(exp.has_embedding))) throw changed();
        }
      };

      mkdirSync(this.config.snapshotDir, { recursive: true, mode: 0o700 });
      const output = this.snapshots.stageExport(partitionKey, this.config.snapshotDir, snapshotName);
      let published = false;
      try {
        const status = await this.probe({ force: true });
        if (status.mode !== "native-gpu") return skip(status.last_probe_error ?? "MemT GPU backend is offline", "local-hybrid");
        const identity = status.identity?.config_sha256;
        const epoch = status.capabilities?.epoch;
        if (!identity || !epoch || (prior && prior.record.identity_sha256 !== identity)) {
          throw new MemTCustodyError("identity_mismatch", partitionKey, "Snapshot server identity changed");
        }
        checkInputs();

        // Never expose a speculative write to retained readers or later
        // writers. Close the lease before the final synchronous publication.
        const expiry = this.clock() + this.config.defaultLeaseTtlSeconds * 1000;
        const session = await this.createSession();
        const serverChanged = () =>
          this.cachedIdentity?.config_sha256 !== identity || this.cachedCapabilities?.epoch !== epoch ||
          session.identity?.config_sha256 !== identity || session.epoch !== epoch || session.capabilities.epoch !== epoch ||
          this.clock() >= expiry;
        const checkSession = () => {
          if (serverChanged() || session.hasUncertainTransaction || session.isClosed || !session.lease) throw changed();
        };
        const assertCurrent = () => {
          checkInputs();
          checkSession();
        };
        let file: ReturnType<typeof output.validate>;
        let tokensCommitted: number;
        try {
          if (prior) {
            checkInputs();
            checkSession();
            const loaded = await session.loadSnapshot({ name: prior.record.snapshot_name, path: prior.path, assertCurrent });
            if (!matchesTransfer(loaded, session, epoch, prior.record.snapshot_name, prior.path)) throw changed();
          }
          checkInputs();
          checkSession();
          const docs = pending.map(exp =>
            `[Procedure ${exp.id} | ${exp.domain}/${exp.scope_key} | ${exp.outcome}]\n` +
            `Condition: ${exp.condition}\nRecommendation: ${exp.recommendation}\n` +
            (exp.verification.length > 0 ? `Verification: ${exp.verification}\n` : "") +
            `Citations: ${exp.citations.join(", ")}`);
          const commit = await session.ingestDocument([...docs, ...summaries].join("\n\n---\n\n"), { assertCurrent });
          tokensCommitted = commit.tokensCommitted;
          if (commit.session !== session.sessionId || commit.epoch !== epoch ||
              !Number.isSafeInteger(tokensCommitted) || tokensCommitted <= 0) throw changed();
          checkInputs();
          checkSession();
          const saved = await session.saveSnapshot({ name: snapshotName, path: output.stagedPath, assertCurrent });
          checkSession();
          if (!matchesTransfer(saved, session, epoch, snapshotName, output.stagedPath)) throw changed();
          file = output.validate(identity);
        } finally { await session.close(); }

        const experienceIds = pending.map(exp => exp.id);
        const snapshotRecord = this.db.transaction(() => {
          checkInputs();
          file.check();
          if (serverChanged() || this.snapshots.getSnapshotByName(snapshotName)) throw changed();
          const inherited = prior?.record.snapshot_name ?? null;
          const members = this.snapshots.memberDigest(inherited, experienceIds);
          const record = this.snapshots.registerSnapshot({
            partition_key: partitionKey, sensitivity_ceiling: sensitivityCeiling, source_ids: sourceIds,
            snapshot_name: snapshotName, identity_sha256: identity,
            event_watermark: eventWatermark ?? new Date().toISOString(), taint_state: "clean",
          });
          if (this.experiences.markInternalized(experienceIds, snapshotName, record.updated_at) !== experienceIds.length ||
              JSON.stringify(this.snapshots.getSnapshot(partitionKey)) !== JSON.stringify(record)) {
            throw changed();
          }
          // Move only the membership pointer. Inherited text, timestamps
          // and the previous artifact remain unchanged.
          if (inherited !== null) {
            this.db.query("UPDATE experiences SET internalized_in_snapshot=? WHERE internalized_in_snapshot=?")
              .run(snapshotName, inherited);
          }
          if (members !== this.snapshots.memberDigest(snapshotName)) throw changed();
          file.check();
          const membersOnly = summaries.length === 0 && (prior === null || prior.membersOnly);
          this.assertRegistryCurrent();
          output.publish(record, file.digest, members, membersOnly);
          this.assertRegistryCurrent();
          return record;
        }).immediate();
        published = true;
        return { mode: "native-gpu", internalized: true, partitionKey, experienceIds: Object.freeze(experienceIds),
          snapshotRecord, snapshotPath: output.path, tokensCommitted };
      } finally { output.finish(published); }
    } catch (error) {
      if (error instanceof MemTCustodyError && (error.code === "stale" || error.code === "evidence_withheld")) {
        return skip(error.message);
      }
      throw error;
    }
  }

  /** Recheck a completed write when its caller is about to report a file.
   * Another partition can replace or invalidate it while the caller waits. */
  assertSnapshotCurrent(
    result: InternalizePartitionResult, ceiling: MemtSensitivity, fresh: () => EvidenceCheck, domain?: string,
  ): (() => void) | undefined {
    if (!result.internalized) return;
    this.assertRegistryCurrent();
    const bound = this.snapshots.bindForRecall(result.partitionKey, this.config.snapshotDir, ceiling, fresh, domain);
    if (bound.path !== result.snapshotPath || JSON.stringify(bound.record) !== JSON.stringify(result.snapshotRecord)) {
      throw new MemTCustodyError("stale", result.partitionKey, "Snapshot generation changed");
    }
    this.assertRegistryCurrent();
    return bound.checkFiles;
  }

  compileCollaborationSlice(input: CompileCollaborationSliceInput): CollaborationSlice {
    return this.collaboration.compileSlice(input);
  }

  consolidate(input: ConsolidateInput = {}): ConsolidateReport {
    const purgedExperiences =
      input.purgedSourceRefs && input.purgedSourceRefs.length > 0
        ? this.purgeSources(
            input.purgedSourceRefs,
            input.sensitivityCeiling === undefined ? undefined : { sensitivityCeiling: input.sensitivityCeiling },
          ).experiences
        : null;
    const purged = purgedExperiences === null ? 0 : (purgedExperiences.visiblePurgedCount ?? purgedExperiences.purgedCount);
    return { ...this.experiences.consolidate(input), purged };
  }

  openQuestions(input: OpenQuestionsInput): EngramQuestion[] { return this.experiences.openQuestions(input); }
  surfaceQuestion(input: SurfaceQuestionInput): EngramQuestion | null { return this.experiences.surfaceQuestion(input); }
  answerQuestion(input: AnswerQuestionInput): AnswerQuestionResult { return this.experiences.answerQuestion(input); }
  briefing(input: EngramBriefingInput): EngramBriefing { return this.experiences.briefing(input); }
  recordOutcome(input: RecordSessionOutcomeInput): RecordSessionOutcomeResult {
    this.assertRegistryCurrent();
    return this.experiences.recordSessionOutcome(input);
  }
  recordSessionOutcome(input: RecordSessionOutcomeInput): RecordSessionOutcomeResult {
    this.assertRegistryCurrent();
    return this.experiences.recordSessionOutcome(input);
  }
  getOutcomeSummary(
    id: string,
    visibility?: EngramVisibility,
    policy?: Partial<OutcomePromotionPolicy>,
  ): EngramOutcomeSummary | null {
    this.assertRegistryCurrent();
    return this.experiences.getOutcomeSummary(id, visibility, policy);
  }
  listPromotionEligible(filter: PromotionEligibleFilter): EngramOutcomeSummary[] {
    this.assertRegistryCurrent();
    return this.experiences.listPromotionEligible(filter);
  }
  listSessionOutcomes(filter: ListSessionOutcomesFilter): SessionOutcomeRecord[] {
    this.assertRegistryCurrent();
    return this.experiences.listSessionOutcomes(filter);
  }

  purgeSources(
    sourceIds: readonly string[],
    options?: { readonly sensitivityCeiling?: MemtSensitivity },
  ): MemtPurgeResult {
    const snapshots = this.snapshots.invalidateForPurgedSources(sourceIds);
    return {
      snapshots,
      experiences: this.experiences.purgeBySourceRefs(sourceIds, options),
      collaboration: this.collaboration.purgeBySourceRefs(sourceIds),
    };
  }

  /** A bound, single-call reader closes its model lease inside recall.
   * Finish without suspending between final evidence checks and return. */
  closeReader(): void {
    if (this.closed) return;
    if (this.activeSessions.size) throw new Error("Cannot close a reader with active model sessions");
    this.closed = true;
    this.db.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (!this.activeSessions.size) return this.closeReader();
    this.closed = true;
    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    await Promise.allSettled(sessions.map((session) => session.close()));
    this.db.close();
  }
}

export function createMemtEngine(vaultPath: string, options: Omit<MemtEngineOptions, "vaultPath"> = {}): MemtEngine {
  return new MemtEngine({ vaultPath, ...options });
}
