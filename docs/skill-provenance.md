# Skill provenance, licensing inventory, and verification bounds

This document records the file-level licensing and notices inventory derived from
[`scripts/skill-provenance.lock.json`](../scripts/skill-provenance.lock.json)
(`kizuki.skill-provenance/v1`), explains how
[`scripts/skill-routing.ts`](../scripts/skill-routing.ts) and
[`scripts/skill-provenance.ts`](../scripts/skill-provenance.ts) fit into
Kizuki's existing verification pipeline, and separates observed offline
maintenance guarantees from unmeasured claims.

See [upstream-policy.md](upstream-policy.md), [LICENSE](../LICENSE),
[AGENTS.md](../AGENTS.md), and [CONTRIBUTING.md](../CONTRIBUTING.md) for the
governing attribution, repository license, and contribution rules.

## Licensing and upstream copy status

- **`copiedUpstream` is empty (`[]`)**: `0` third-party Skillpack files are
  copied into Kizuki. The offline routing fixtures, content-addressed provenance
  lock, drift checks, dry-run preview, and out-of-tree backup/repair/rollback
  commands were implemented natively in `scripts/skill-routing.ts`,
  `scripts/skill-routing-fixtures.json`, `scripts/skill-provenance.ts`, and
  `scripts/skill-provenance.lock.json`. No third-party Skillpack code, prompts,
  fixtures, or package dependencies are bundled or fetched.
- **Inventory totals**: `39` canonical skill entries and `40` host adapter
  entrypoints (`79` locked `SKILL.md` files in total across `.agents/skills`,
  `.claude/skills`, and `.cursor/skills`).
- **Role and notice posture** (`scripts/skill-provenance.lock.json` is the
  authoritative single source of truth for per-file `sha256` digests and full
  per-entry `notice` strings):
  - `kizuki-owned` (`36` entries, `MIT`): Kizuki-authored playbooks covered by
    the repository [LICENSE](../LICENSE). No upstream file is copied. Each has
    its canonical file under `.agents/skills/<id>/SKILL.md` and one `pointer`
    host adapter under `.claude/skills/<id>/SKILL.md`.
  - `house-overlay` (`2` entries, `MIT`): Kizuki-authored overlays covered by
    the repository [LICENSE](../LICENSE) whose host copies must match their
    canonical file byte-for-byte. No upstream file is copied.
    `elegance-review` has its canonical file under
    `.agents/skills/elegance-review/SKILL.md` with `copy` hosts in
    `.claude/skills` and `.cursor/skills`; `show-me` has its canonical file
    under `.claude/skills/show-me/SKILL.md` with a `copy` host in
    `.cursor/skills`.
  - `vendor-stub` (`1` entry, `kun`, `unverified-upstream`): local vendor stub
    only (`.agents/skills/kun/SKILL.md` with a matching `copy` host at
    `.cursor/skills/kun/SKILL.md`). Upstream `kunchenguid/kun` is not fetched,
    pinned, or license-cleared, and is not an adopted MIT copy.
    `scripts/skill-provenance.ts` fails closed if a `vendor-stub` entry is
    labeled `MIT`.

### Excluded material: `semantic-algos`

`scripts/skill-provenance.lock.json` pins `excluded: ["semantic-algos"]`.
`semantic-algos` is excluded from Kizuki and must never be copied into this
repository or relabeled `MIT` without a separate permission review and a full
upstream evaluation record under [upstream-policy.md](upstream-policy.md).

`scripts/skill-provenance.ts` enforces this boundary fail-closed: it rejects a
non-empty `copiedUpstream` list, rejects any `excluded` list other than
`["semantic-algos"]`, and refuses any lock notice, entry `id`, entry `notice`,
canonical path, host path, or `--destination` containing `semantic-algos`.

## File-level inventory

Host adapter posture across the three scanned skill homes (`79` files total):

- `.agents/skills` (`38` files): `36` `kizuki-owned` canonical playbooks, `1`
  `house-overlay` canonical file (`elegance-review`), and `1` `vendor-stub`
  canonical file (`kun`).
- `.claude/skills` (`38` files): `36` `pointer` adapters delegating by relative
  path to `.agents/skills/<id>/SKILL.md`, `1` `copy` host (`elegance-review`),
  and `1` `house-overlay` canonical file (`show-me`).
- `.cursor/skills` (`3` files): `3` `copy` hosts (`elegance-review`, `kun`, and
  `show-me`).

Every canonical skill entry and host adapter tracked by
`scripts/skill-provenance.lock.json`:

| Skill ID | Role | License | Canonical path | Host adapters |
| --- | --- | --- | --- | --- |
| `api-contract-design` | `kizuki-owned` | `MIT` | `.agents/skills/api-contract-design/SKILL.md` | `.claude/skills/api-contract-design/SKILL.md` (pointer) |
| `architecture-design` | `kizuki-owned` | `MIT` | `.agents/skills/architecture-design/SKILL.md` | `.claude/skills/architecture-design/SKILL.md` (pointer) |
| `backup-restore` | `kizuki-owned` | `MIT` | `.agents/skills/backup-restore/SKILL.md` | `.claude/skills/backup-restore/SKILL.md` (pointer) |
| `cli-terminal-ux` | `kizuki-owned` | `MIT` | `.agents/skills/cli-terminal-ux/SKILL.md` | `.claude/skills/cli-terminal-ux/SKILL.md` (pointer) |
| `concurrency-race-analysis` | `kizuki-owned` | `MIT` | `.agents/skills/concurrency-race-analysis/SKILL.md` | `.claude/skills/concurrency-race-analysis/SKILL.md` (pointer) |
| `connector-work` | `kizuki-owned` | `MIT` | `.agents/skills/connector-work/SKILL.md` | `.claude/skills/connector-work/SKILL.md` (pointer) |
| `dependency-evaluation` | `kizuki-owned` | `MIT` | `.agents/skills/dependency-evaluation/SKILL.md` | `.claude/skills/dependency-evaluation/SKILL.md` (pointer) |
| `diagnose-failure` | `kizuki-owned` | `MIT` | `.agents/skills/diagnose-failure/SKILL.md` | `.claude/skills/diagnose-failure/SKILL.md` (pointer) |
| `documentation-accuracy` | `kizuki-owned` | `MIT` | `.agents/skills/documentation-accuracy/SKILL.md` | `.claude/skills/documentation-accuracy/SKILL.md` (pointer) |
| `elegance-review` | `house-overlay` | `MIT` | `.agents/skills/elegance-review/SKILL.md` | `.claude/skills/elegance-review/SKILL.md` (copy), `.cursor/skills/elegance-review/SKILL.md` (copy) |
| `epistemic-integrity` | `kizuki-owned` | `MIT` | `.agents/skills/epistemic-integrity/SKILL.md` | `.claude/skills/epistemic-integrity/SKILL.md` (pointer) |
| `handoff-work` | `kizuki-owned` | `MIT` | `.agents/skills/handoff-work/SKILL.md` | `.claude/skills/handoff-work/SKILL.md` (pointer) |
| `implement-change` | `kizuki-owned` | `MIT` | `.agents/skills/implement-change/SKILL.md` | `.claude/skills/implement-change/SKILL.md` (pointer) |
| `incident-root-cause` | `kizuki-owned` | `MIT` | `.agents/skills/incident-root-cause/SKILL.md` | `.claude/skills/incident-root-cause/SKILL.md` (pointer) |
| `issue-pickup-execution` | `kizuki-owned` | `MIT` | `.agents/skills/issue-pickup-execution/SKILL.md` | `.claude/skills/issue-pickup-execution/SKILL.md` (pointer) |
| `kun` | `vendor-stub` | `unverified-upstream` | `.agents/skills/kun/SKILL.md` | `.cursor/skills/kun/SKILL.md` (copy) |
| `longitudinal-evaluation` | `kizuki-owned` | `MIT` | `.agents/skills/longitudinal-evaluation/SKILL.md` | `.claude/skills/longitudinal-evaluation/SKILL.md` (pointer) |
| `mcp-tool-design` | `kizuki-owned` | `MIT` | `.agents/skills/mcp-tool-design/SKILL.md` | `.claude/skills/mcp-tool-design/SKILL.md` (pointer) |
| `migration-work` | `kizuki-owned` | `MIT` | `.agents/skills/migration-work/SKILL.md` | `.claude/skills/migration-work/SKILL.md` (pointer) |
| `observability-debuggability` | `kizuki-owned` | `MIT` | `.agents/skills/observability-debuggability/SKILL.md` | `.claude/skills/observability-debuggability/SKILL.md` (pointer) |
| `oracle-backlog` | `kizuki-owned` | `MIT` | `.agents/skills/oracle-backlog/SKILL.md` | `.claude/skills/oracle-backlog/SKILL.md` (pointer) |
| `orient-repository` | `kizuki-owned` | `MIT` | `.agents/skills/orient-repository/SKILL.md` | `.claude/skills/orient-repository/SKILL.md` (pointer) |
| `performance-engineering` | `kizuki-owned` | `MIT` | `.agents/skills/performance-engineering/SKILL.md` | `.claude/skills/performance-engineering/SKILL.md` (pointer) |
| `property-fuzz-testing` | `kizuki-owned` | `MIT` | `.agents/skills/property-fuzz-testing/SKILL.md` | `.claude/skills/property-fuzz-testing/SKILL.md` (pointer) |
| `provenance-invalidation` | `kizuki-owned` | `MIT` | `.agents/skills/provenance-invalidation/SKILL.md` | `.claude/skills/provenance-invalidation/SKILL.md` (pointer) |
| `refactor-safely` | `kizuki-owned` | `MIT` | `.agents/skills/refactor-safely/SKILL.md` | `.claude/skills/refactor-safely/SKILL.md` (pointer) |
| `release-readiness` | `kizuki-owned` | `MIT` | `.agents/skills/release-readiness/SKILL.md` | `.claude/skills/release-readiness/SKILL.md` (pointer) |
| `reliability-engineering` | `kizuki-owned` | `MIT` | `.agents/skills/reliability-engineering/SKILL.md` | `.claude/skills/reliability-engineering/SKILL.md` (pointer) |
| `repository-archaeology` | `kizuki-owned` | `MIT` | `.agents/skills/repository-archaeology/SKILL.md` | `.claude/skills/repository-archaeology/SKILL.md` (pointer) |
| `review-change` | `kizuki-owned` | `MIT` | `.agents/skills/review-change/SKILL.md` | `.claude/skills/review-change/SKILL.md` (pointer) |
| `security-privacy-review` | `kizuki-owned` | `MIT` | `.agents/skills/security-privacy-review/SKILL.md` | `.claude/skills/security-privacy-review/SKILL.md` (pointer) |
| `show-me` | `house-overlay` | `MIT` | `.claude/skills/show-me/SKILL.md` | `.cursor/skills/show-me/SKILL.md` (copy) |
| `sqlite-data-modeling` | `kizuki-owned` | `MIT` | `.agents/skills/sqlite-data-modeling/SKILL.md` | `.claude/skills/sqlite-data-modeling/SKILL.md` (pointer) |
| `test-strategy` | `kizuki-owned` | `MIT` | `.agents/skills/test-strategy/SKILL.md` | `.claude/skills/test-strategy/SKILL.md` (pointer) |
| `threat-modeling` | `kizuki-owned` | `MIT` | `.agents/skills/threat-modeling/SKILL.md` | `.claude/skills/threat-modeling/SKILL.md` (pointer) |
| `ux-dx-ax-parity` | `kizuki-owned` | `MIT` | `.agents/skills/ux-dx-ax-parity/SKILL.md` | `.claude/skills/ux-dx-ax-parity/SKILL.md` (pointer) |
| `world-model-architecture` | `kizuki-owned` | `MIT` | `.agents/skills/world-model-architecture/SKILL.md` | `.claude/skills/world-model-architecture/SKILL.md` (pointer) |
| `world-slice-design` | `kizuki-owned` | `MIT` | `.agents/skills/world-slice-design/SKILL.md` | `.claude/skills/world-slice-design/SKILL.md` (pointer) |
| `write-rfc` | `kizuki-owned` | `MIT` | `.agents/skills/write-rfc/SKILL.md` | `.claude/skills/write-rfc/SKILL.md` (pointer) |

## Architecture alignment

`scripts/skill-routing.ts` and `scripts/skill-provenance.ts` extend Kizuki's
existing verification pipeline and canonical `.agents/skills` inventory without
adding a parallel skill router, a package manager, or a hidden host installer:

- **Integrated into `scripts/verify.sh`**: Both scripts are listed in
  `assert_required_helpers` inside [`scripts/verify.sh`](../scripts/verify.sh)
  and run offline during `bun run verify` (`gate skill-routing` and
  `gate skill-provenance`) alongside the repository's workflow, policy,
  typecheck, test, network, dependency, denylist, machine-path, and secret
  gates.
- **Anchored to `.agents/skills` and `AGENTS.md`**:
  [`AGENTS.md`](../AGENTS.md) remains the sole repository policy document and
  [`.agents/skills/README.md`](../.agents/skills/README.md) remains the
  canonical skill catalog. `scripts/skill-routing.ts` parses the live catalog
  table and `AGENTS.md` skill paths directly so any renamed catalog anchor or
  uncataloged reference fails closed rather than drifting into a separate
  routing table.
- **No overlapping router, package manager, or hidden installer**:
  - `scripts/skill-routing.ts` is an offline fixture verifier, not a runtime
    router, worker scheduler, or prompt injector.
  - `scripts/skill-provenance.ts` uses no `fetch`, `child_process`, or `spawn`,
    contacts no registry, and performs no implicit installation or write.
  - Default execution (`bun scripts/skill-provenance.ts`) is read-only
    verification. `--dry-run --destination <path>` previews one adopted host
    with `writes: false`, returning digest and length metadata only. `--apply`
    is unconditionally refused.
  - `--repair --destination <path>` and
    `--rollback --destination <path> --backup <path>` operate only on a single
    explicitly named, already-existing `copy` host file. They never install
    missing files, never mutate canonical files or `pointer` adapters, and
    never touch Kizuki's vault, event ledger, or Markdown canon.

## Observed offline guarantees vs unmeasured claims

### Observed offline guarantees

These properties are directly enforced and tested offline by
`scripts/skill-routing.ts`, `scripts/skill-provenance.ts`,
`scripts/verify-skill-routing.test.ts`, and
`scripts/verify-skill-provenance.test.ts`:

- **Routing fixture count and overlap separation**: `11` offline fixtures in
  [`scripts/skill-routing-fixtures.json`](../scripts/skill-routing-fixtures.json)
  are verified against `6` catalog-anchored rules (`ROUTE_RULES` in
  `scripts/skill-routing.ts`) plus `elegance-review` composition on code routes
  (`implement-change`, `connector-work`, `review-change`). Overlapping prompts
  stay separated across read-only explanation (`repository-archaeology`),
  uncertain-cause diagnosis (`diagnose-failure`), general bounded edits
  (`implement-change`), specialist connector changes (`connector-work`),
  exact-head pull-request review (`review-change`), and contract planning
  (`write-rfc`). Shotgun edits, scheduler requests, unsupported requests,
  negated phrases (`"not a provider connector"`), missing catalog anchors, and
  all `5` invented authority capabilities (`merge-authority`,
  `worker-scheduler`, `independent-reviewer`, `default-owner-grant`,
  `canon-approval-queue`) are rejected.
- **SHA-256 content-digest drift and adapter integrity detection**: Every
  canonical file (`39`) and host adapter (`40`) is verified by SHA-256 digest
  against `scripts/skill-provenance.lock.json`. Missing sources, untracked
  `SKILL.md` files under `.agents/skills`, `.claude/skills`, or
  `.cursor/skills`, byte changes at locked paths, stale `pointer` citations
  (missing, multi-skill, escaping the repo, or citing the wrong target even
  when the pointer digest matches), `copy` host divergence from its canonical
  file, incomplete notices, unknown licenses, `MIT`-labeled vendor stubs,
  non-empty `copiedUpstream`, and `semantic-algos` references all fail closed.
- **Dry-run zero-write preview**:
  `bun scripts/skill-provenance.ts --dry-run --destination <path>` produces a
  deterministic JSON preview (`writes: false`, action `unchanged`,
  `would-restore`, or `refused`) with digest and byte length only, leaving the
  destination, canonical source, and sibling files untouched. `--apply`,
  combined `--repair --dry-run`, missing `--destination`, canonical targets,
  drifted `pointer` hosts, and non-adopted paths are refused.
- **Out-of-tree backup, atomic repair, and rollback**:
  `--repair --destination <path>` saves the pre-repair bytes of an existing
  drifted `copy` host to a verified out-of-tree backup directory before atomic
  temp-file-and-rename replacement, verifies the written SHA-256 (failing
  closed and restoring previous bytes from memory on mismatch), returns
  `writes: false` / `action: "unchanged"` on idempotent repeat repair, and
  pairs with `--rollback --destination <path> --backup <path>` to restore exact
  saved bytes without installing missing files.
- **Symlink and path-traversal refusal**: Discovery, verification, preview,
  repair, and rollback refuse leading slashes, backslashes, `.` and `..`
  segments, NUL bytes, symlinked skill homes/directories/files, symlinked temp
  files, and in-tree or symlink-traversing backup paths.
- **Offline execution and process isolation**: Automated tests assert that
  `scripts/skill-provenance.ts` contains no `fetch(`, `child_process`, or
  `spawn`, and both checks execute offline inside `scripts/verify.sh`.

### Unmeasured claims

This work does **not** measure, prove, or claim any of the following:

- **Model quality gains**: Passing offline routing fixtures or provenance checks
  does not establish improved model reasoning accuracy, code correctness,
  review quality, or defect reduction.
- **Autonomous task-completion improvement**: No claim is made of higher
  end-to-end task completion rates, fewer retries, or reduced human oversight
  in live coding sessions.
- **Multi-agent performance multipliers**: No claim is made of higher
  throughput, lower token cost, faster coordination, or swarm performance
  multipliers when running multiple agents concurrently.
- **Live host-harness compliance**: Offline lock and fixture checks do not
  prove that external agent harnesses (Claude Code, Cursor, Codex, or others)
  automatically discover, read, or follow every locked skill file at runtime.
- **Upstream license clearance for unverified or excluded sources**: `kun`
  remains `unverified-upstream` (local stub only) and `semantic-algos` remains
  `excluded`.

Any future claim about model quality, autonomous task completion, or
multi-agent performance requires separate empirical evidence with matched
baselines and controls (see [evaluation.md](evaluation.md) and
[upstream-policy.md](upstream-policy.md)).

## Verification commands

```sh
bun scripts/skill-routing.ts
bun scripts/skill-provenance.ts
bun test scripts/verify-skill-provenance.test.ts scripts/verify-skill-routing.test.ts
bun scripts/skill-provenance.ts --dry-run --destination .claude/skills/elegance-review/SKILL.md
```
