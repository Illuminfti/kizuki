# Kizuki Release Notes — 2026-12-13

## Highlights

### 1. Batched Retrieval, Serving & Sub-30ms Warm Search
Eliminated N+1 SQLite queries, redundant `pageDecision` / `scopePacketPieces` passes, and `structuredClone` overhead across `packages/core/src/serving/` and `packages/core/src/retrieval/`, while deleting dead paths (`query-events.ts`, `ledgerHitSource`).

| Workload (Disposable Synthetic Vaults) | Before p50 (ms) | After p50 (ms) | Speedup | SQL Queries | Peak RSS Delta |
|---|---:|---:|---:|---:|---:|
| `collect_and_verify_domain_agent_2000` | 902.2 | **131.1** | **6.88x** | 68,054 -> **98** (694x) | -67.0 MB |
| `agent_search_all_v2_scoped_port` | 1047.2 | **236.8** | **4.42x** | 94,052 -> **8,396** | -65.3 MB |
| `owner_search_ledger_scoped_port_cold` | 361.3 | **83.5** | **4.32x** | 18,262 -> **137** | -17.0 MB |
| `owner_search_ledger_scoped_port_warm` | 63.7 | **25.9** | **2.46x** | 247 -> **78** | -25.4 MB |
| `owner_context_packet_session_warm` | 60.0 | **32.0** | **1.87x** | 2,158 -> **1,406** | -72.4 MB |

Security audit hardening:
- Cleared `events` cache inside `claimReader.refreshEpoch()` so `deny_classes` updates take effect immediately.
- Rebound `grantOf` after `awaitedPort` async boundaries in `collectPieces`.
- Guarded `phaseAccess` reuse with `phaseAccess.appliesTo(index, semanticDomain.grant)`.

### 2. Evidence-Preserving Canon Overflow Consolidation
- `citedSources` in `packages/core/src/canon/citations.ts` now consolidates live `gateRepresentatives` at the page level when per-claim representatives exceed `MAX_FRONTMATTER_ARRAY_ITEMS` (100).
- Preserves every `(source_key, native, filled_fields)`, `origin`, `event_class`, overall `[earliest, latest]` `occurred_at`, and non-live/ended evidence so inadmissibility remains visible while full claim provenance stays intact in SQLite.

### 3. Ledger Custody, `:memory:` Bootstrap & Connector Resilience
- **State-file custody (`connection-state-files.ts`)**: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` prevents FIFO hangs; `{ bigint: true }` `fstatSync` catches in-place mutation during read; `mapStateFileError` redacts filesystem paths; left-to-right canonical parent resolution blocks symlink + `..`, ancestor ping-pong loops, outside bounce-back, and raw `..` re-entry.
- **Atomic erasure cleanup (`source-canon-erasure.ts`)**: `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + direct fd write + `fsyncSync` + best-effort temp-file cleanup on failure.
- **`:memory:` template cache (`db.ts`)**: Verified `Database.deserialize` template cache (~75x faster fresh `:memory:` opens) with advancing `world_view_partitions.reserved_at` and full handle isolation.
- **Connector hardening**: Idempotent `InMemoryLedger.close()`, prototype-pollution guards in `mediaTypeFor` and cursor `kinds`, `sanitizeHealthDetail`, and verified parser/storage fixes (`import-algal-receipt`, `import-slopcamera-output`, `receipt-envelope`).

### 4. Scoped MemT Experiment Isolation & Index Reuse
- Required explicit `domain` and `project` scope for `harness-sim` experiment recall; excluded experiments from general briefings, snapshots, and broad search.
- Reused verified index rows across unchanged sweeps and aligned scoped extraction health with the doctor cursor.

## Verification
- Serving & retrieval focused suites: **1,095 pass, 0 fail** + **34 pass, 0 fail** post-audit serving tests.
- Connector & ledger test suites (117 files): **1,611 pass, 0 fail** (`9` Darwin-only skipped) + **15 pass, 0 fail** containment/TOCTOU/recovery tests.
- Canon overflow, parser & storage tests: **55 pass, 0 fail**.
- Typecheck (`bunx tsc --noEmit`): **exit 0**.

## Known Limits
- `bun run verify` (`world-verify.ts --registry-only`) remains blocked on the pre-existing `core semantic report mismatch` pending a fresh sealed model qualification run.
