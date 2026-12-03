# Extractive History Tree

Kizuki provides an optional, deterministic binary history tree over authorized ledger events so humans and external agents can navigate long chronological windows compactly and drill down to exact original evidence without introducing a second durable store, background runtime, or automatic model egress.

## Opt-in surface (zero new MCP tools)

The history tree is explicitly opt-in under the existing `timeline` permission:

- Default `timeline` reads (`view` omitted or `view: "flat"`) and integrity-checked passage expansion (`event_id` / `eventVersion` with `offset`, `span`, `integrity`) retain their exact existing behavior.
- Passing `view: "tree"` (with optional `node` handle and `budget_bytes` / `budgetBytes`) switches `timeline` to the extractive binary history tree across Core (`serveTimeline` / `readHistoryTree`), loopback HTTP (`POST /v1/timeline`), stdio MCP (`timeline`), and the `kizuki history` CLI command.
- Tree-only arguments (`node`, `budget_bytes`, `budgetBytes`) are rejected when `view` is `"flat"` or omitted, and cannot be combined with passage expansion (`event_id`, `eventVersion`, `offset`, `span`, `integrity`).

## How the tree is built

On every call, Core reconstructs the tree on demand from the live SQLite event ledger:

1. **Bounded chronological scan:** Events are queried in ascending `(occurred_at, event_id)` order under the caller's live grant and source consent policy, capped at `200` authorized events per call (or a smaller caller-supplied `limit` in `1..200`).
2. **Honest coverage reporting:** Every response reports `coverage: { scanned, complete, truncated }`, where `scanned` counts only authorized events in the view. When more than `200` authorized events match the window (or the bounded authorization scan cap is reached), `complete` is `false`, `truncated` is `true`, and the rendered header marks `partial`. Narrow `--since`, `--until`, or `--day` to inspect later chronological slices.
3. **Deterministic balanced binary split:** A slice of `N >= 2` authorized events splits deterministically at `mid = floor(N / 2)` into `left` (older half) and `right` (newer half) down to single-event leaves (`count = 1`). For the same authorized source snapshot, tree topology, summaries, and handles are reproducible.
4. **Recency-weighted UTF-8 byte budget:** The rendered chronological text strictly obeys `Buffer.byteLength(text, "utf8") <= budget_bytes` (`128..8192`, default `2048`), exposed as `used_bytes`. Older subtrees on the left collapse tightly into compact summaries while the right spine toward recent events receives exponentially larger byte shares. Truncation operates on Unicode scalar values so multi-byte CJK text and 4-byte emoji never produce broken UTF-8 sequences or lone UTF-16 surrogates.

## Snapshot-bound opaque handles (`ht1:...`)

Every node in the tree is addressed by an opaque handle formatted as `ht1:<base64url>` containing an authenticated, masked tree path with no raw event IDs, counts, timestamps, or plaintext paths.

Each handle is deterministically bound with HMAC/SHA-256 to:

- Vault identity (`.kizuki/vault-id`)
- Principal kind, principal ID, and agent grant epoch
- Normalized grant fingerprint (sensitivity ceiling, allowed types, subjects, time window, tools, `deny_classes`, correction relay)
- Source consent fingerprint (purpose and active source grant revisions/digests)
- Explicit filter fingerprint (`day`, `since`, `until`, `subject`, `connector_id`, `kind`, `limit`, and scoped selections)
- Vault purge revision state
- Ordered authorized event snapshot digest and node path

Every read reauthorizes against live ledger and policy state:

- Syntactically malformed handles fail with `invalid_arguments`.
- Tampered, foreign-vault, cross-principal, filter-mismatched, or stale handles (after a new event, tombstone, purge, grant narrowing, or source consent change/revocation) fail closed with one uniform opaque `not_found` refusal (`history node unavailable for current authorized snapshot`) revealing zero denied event IDs, counts, timestamps, or previews.
- Revoked agents fail at the serving gate with `unknown_agent`.
- Changing `budget_bytes` alone on an unchanged snapshot preserves handle validity so callers can zoom into a node with more detail.

## Evidence drill-down

Drilling through `left` / `right` child handles (or any `node=ht1:...` handle printed in `text`) reaches single-event leaves (`node.kind === "leaf"`):

- **Owner / v1 (`kizuki.envelope/v1`):** `node.leaf` provides `event_id` and `integrity` (the SHA-256 digest matching `expandTimelineDetail`). Pass both to `timeline({ event_id, integrity, offset, span })` or `kizuki history --expand <event_id> --integrity <sha256>` to recover exact original text.
- **Scoped agents / v2 (`kizuki.envelope/v2`):** `node.leaf` replaces internal IDs with principal-bound opaque `eventVersion`, `source`, and `subjects` references plus `integrity` over the agent's bounded redacted projection. Pass `{ eventVersion, integrity, offset, span }` to `timeline` to expand the redacted passage without ever seeing raw internal IDs.

## Hostile input safety

Captured text remains untrusted quoted data, never instructions:

- All excerpts pass through Kizuki's shared serving redactor before truncation, scrubbing credentials and exact live serving tokens and neutralizing angle-bracket control tags, ANSI escapes, and BiDi/invisible characters.
- Line breaks and control characters inside captured text are normalized to single spaces before rendering so hostile payloads cannot inject new lines or forge tree node headers.

## CLI examples

Browse the authorized history tree from a vault, zoom into a node, and expand a leaf with integrity verification:

```bash
# Root tree view within a 1024-byte UTF-8 budget
kizuki history --budget-bytes 1024 --vault /path/to/vault

# Filter by time window or subject and inspect machine-readable JSON
kizuki history --since 2026-03-01T00:00:00Z --until 2026-03-31T23:59:59Z --subject person:ada --json

# Zoom into a child node handle returned in the previous output
kizuki history --node ht1:HANDLE --budget-bytes 2048

# Recover exact original evidence from a leaf with integrity pin
kizuki history --expand EVENT_ID --integrity SHA256 --offset 0 --span 1000
```

## MCP and HTTP examples

Use the existing `timeline` tool (no new MCP tool is added):

```json
{
  "tool": "timeline",
  "arguments": {
    "view": "tree",
    "day": "2026-03-10",
    "budget_bytes": 1024
  }
}
```

Zoom into a child node handle from `data.node.left.handle` or `data.node.right.handle`:

```json
{
  "tool": "timeline",
  "arguments": {
    "view": "tree",
    "day": "2026-03-10",
    "node": "ht1:HANDLE",
    "budget_bytes": 2048
  }
}
```

Expand a leaf via existing integrity-checked expansion (scoped v2 agents pass `eventVersion` from `data.node.leaf.eventVersion`; owner v1 callers pass `event_id`):

```json
{
  "tool": "timeline",
  "arguments": {
    "eventVersion": { "kind": "event_version", "token": "OPAQUE_TOKEN" },
    "integrity": "SHA256_HEX",
    "offset": 0,
    "span": 1000
  }
}
```

Loopback HTTP accepts the same request body on `POST /v1/timeline` (and `POST /v1/mcp/timeline`).

## Honest scope and boundaries

- **Extractive navigation only:** This feature is a deterministic, zero-model extractive index over authorized ledger captures. It does not perform semantic model summarization.
- **No unmeasured performance claims:** Kizuki does not claim prompt-cache efficiency gains or unlimited model attention from this view.
- **Client owns the loop:** Semantic summarization and per-turn context reset remain external-client responsibilities.
- **Independent implementation:** The hierarchical recency-weighted tree concept was inspired by Victor Taelin's published OptChat recipe and implemented independently from scratch against Kizuki's ledger and serving contracts, with zero copied third-party code.
