# Atlas home spends one allowance across panels

Recorded 2026-12-14. Justified by `51eb5420..0275b96e`, in particular
`1fd2c9bc`, `14267ef1`, `a100a120` (2026-11-25).

Atlas home shares one read allowance. A child read is its own savepoint.
When that read spends the allowance, mark that panel unavailable with
reason `budget`. Do not let the error escape and mark every panel
unavailable. A request whose every panel is budget-unavailable stays
`unavailable:budget`. Compose the bounded browse panels before the resume
slice, and give the slice only what is left. Asked for alone, resume keeps
the whole allowance. A cut costs its own panel. It must not return an empty
partial with no reason, and a lone panel request throws
`WorldProjectionBudgetError`. One unavailable half of the stale panel does
not withhold the other half's cards.

Why: the first catch still let the resume slice run first and spend the
allowance, so a multi-thousand-object vault served no entries. The next
fix still broke out of the browse loop into an empty partial. Not in
`docs/` or `CHANGELOG.md`.
