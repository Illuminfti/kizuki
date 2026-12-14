# Shared memory

This is the shared, committed, cross-harness memory for this repository.
Every harness reads this index before work and updates it when a durable
rule or recurring fix is learned. Rules live in [README.md](README.md).

Last reconciled: 2026-12-14 at 0275b96e98f67d56699f7e83e23f1b0c4846fa38

## Topics

- [Scoped experiment history and index reuse](topics/scoped-history-and-index-reuse.md)
- [Read-path cost and per-read memory](topics/read-path-cost.md)
- [Bounded canon citations still have to satisfy the gate](topics/canon-citation-bound.md)
- [Forecast fixtures stay ahead of the real clock](topics/forecast-fixtures-ahead-of-clock.md)
- [Ubuntu 26.04 drops the runner inotify limits](topics/runner-inotify-limits.md)
- [Extraction counts and retrieval rechecks](topics/health-and-refresh.md)
- [Atlas home spends one allowance across panels](topics/atlas-shared-read-allowance.md)
