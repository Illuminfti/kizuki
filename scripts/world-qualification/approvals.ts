export interface QualificationApproval {
  file: string;
  sha256: string;
  endpoint_evidence: string;
  /** Required for the active core semantic method; absent only on baseline or historical evidence. */
  protocol?: "core-semantic-v3";
  body_review?: { file: string; sha256: string };
}

/** Review pins are separate from the evaluator fingerprint, so approving its immutable output is possible.
 * Each entry pins an actual report and independently reviewed endpoint identity evidence. */
/** Superseded historical qualification dumps were pruned from scripts/fixtures/world-qualification/;
 * their hashes remain recorded in git history while active Core20 and invalid Core12 fixtures stay pinned below. */
export const HISTORICAL_QUALIFICATIONS: readonly QualificationApproval[] = [];

/** INVALID historical evidence, never an active qualification. All 12 measured
 * inputs exceeded their declared 8,192-token cap. The previous scorer omitted
 * that check. Keep the original report and review bytes; no retroactive rescore,
 * larger budget, waiver, or receipt makes this campaign accepted. */
export const INVALID_HISTORICAL_QUALIFICATIONS = [{
  file: "core-semantic-core12-20261022.json",
  sha256: "33a925dd8bff2712ce4aa2979d2f3c598404c9c83dc67961fdbd9ca009c83891",
  endpoint_evidence: "c09f582552fdd003e7ad3fc2cbff501943a0c4b925704be11e7e49ccd720d436",
  protocol: "core-semantic-v3",
  body_review: { file: "core-semantic-core12-review-20261022.json", sha256: "e477df82455dda4e41899abf2222d659f153e28a30a0ec26e7e8bef08660cd83" },
  status: "INVALID", reason: "all_measured_inputs_exceeded_declared_budget",
}] as const;

/** Thirteen-case Core19 split rerun on the current producer, measured within the declared budget and independently reviewed. */
export const REVIEWED_QUALIFICATIONS: readonly QualificationApproval[] = [{
  file: "core-semantic-core20-20261112.json",
  sha256: "31a6aa0ad96b08dc569cb92fd21015df2de95e9695c0ca7aa087a08d5de31df8",
  endpoint_evidence: "90058ce3bb02c1339eed3a2196dfd0129c8d0fef89630cf724390428e8953d30",
  protocol: "core-semantic-v3",
  body_review: { file: "core-semantic-core20-review-20261112.json", sha256: "37ab626787796fce4ab4aed6f207644f6e348b2ec46bb411388a7b93aba4a136" },
}];

/** Continuation permission only. This does not qualify any kind or endorse semantic results. */
export const RESUMABLE_RUNS = [{
  sha256: "a5cb97622a51fc43ccb1a12868590c1546f5ca8a40e7cfe4393b0afa102fb6d3",
  source_commit: "18ee76bd9daa3ba4e400ac3196ea8fd942747d1a",
  runner_sha256: "bd7658aac15aba3de61010fdaed85279c56b6707a35b43cca395b10edf417cd4",
}] as const;
