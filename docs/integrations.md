# Connect a harness to Kizuki

Kizuki is not an agent harness. It gives whichever harness you run two things: a
scoped read/write surface over MCP (18 tools total: 10 core tools, 4 MemT
living-engram tools, and 4 compiled ontology tools), and a hook command that
hands a session a short, labelled block of context (including the read-only
engram continuity briefing when engrams exist) when it starts. This guide wires
both into Claude Code, Codex, Cursor, and any other client that can launch a
stdio MCP server or run a command.

Every path below is a placeholder. Replace `/absolute/path/to/vault` and
`/absolute/path/to/credential` with your own, and keep them absolute. From a
source checkout instead of a compiled release package, invoke
`bun packages/mcp/src/bin.ts` in place of `kizuki-mcp`, and use the safe Bun
launcher shown in [How the hook behaves](#how-the-hook-behaves) for
`hook session-start`.

## What you set up

| Piece             | Command                     | What it gives the agent                                                            |
| ----------------- | --------------------------- | ---------------------------------------------------------------------------------- |
| Scoped credential | `kizuki agent add`          | An identity with an explicit grant. Every call it makes is audited under its name. |
| MCP server        | `kizuki-mcp`                | The 10 core read/write tools, 4 MemT engram tools, and 4 ontology tools allowed by the grant. |
| Session hook      | `kizuki hook session-start` | A bounded context block injected once, at session start.                           |

The hook is a pull. It asks Kizuki for a `context_packet` with `purpose=session`,
prints it in the shape the harness documents, and exits. It writes no canon, opens
no network connection beyond the local loopback daemon, and stays silent when
anything goes wrong.

## 1. Create a scoped credential

Give each harness its own agent so its calls are attributable and revocable. Do
not point an agent at the owner principal (`--owner`) unless it is a harness you
run yourself and you accept that it carries the owner's full authority.

Write a grant file that names exactly what the agent may do:

```json
{
  "ceiling": "personal",
  "types": null,
  "subjects": null,
  "since": null,
  "until": null,
  "tools": ["context_packet", "search", "get_page", "timeline", "world_view"],
  "rate_limit_per_minute": 60,
  "relay_owner_corrections": false
}
```

Then enroll it into a private directory that only you can read:

```sh
mkdir -m 700 /absolute/path/to/credentials
kizuki agent add my-harness \
  --grant grant.json \
  --token-ref file:/absolute/path/to/credentials/my-harness.credential \
  --operation-id my-harness-setup-1 \
  --vault /absolute/path/to/vault
```

The `ceiling` is the most sensitive label the agent may read. `world_view` in
`tools` lets the session block include Situations from the world model; without
it those parts of the block say so and stay empty. Access to the four MemT
living-engram MCP tools derives from the same core `tools` list without
widening the grant: `memt_status` requires `system_health`; `memt_recall`
requires `search` + `context_packet`; `memt_experience` requires `propose` (or
`search` + `context_packet` for read-only `search`, `questions`, `trace`, and
`progress`, with `questions` surfacing only when `propose` or owner access is
granted);
`memt_snapshot` requires `system_health` + `propose`. See the
[agent enrollment guide](agent-enrollment.md) for recovery and revocation. To end
access later, run `kizuki agent revoke my-harness`.

## 2. Claude Code

### MCP server

Register the server in a project `.mcp.json`, or with `claude mcp add`:

```json
{
  "mcpServers": {
    "kizuki": {
      "command": "kizuki-mcp",
      "args": [
        "--vault",
        "/absolute/path/to/vault",
        "--token-ref",
        "file:/absolute/path/to/credentials/my-harness.credential"
      ]
    }
  }
}
```

### SessionStart hook

Add this to `~/.claude/settings.json`, or to a project's `.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact",
        "hooks": [
          {
            "type": "command",
            "command": "kizuki hook session-start --harness claude-code --vault /absolute/path/to/vault --token-ref file:/absolute/path/to/credentials/my-harness.credential --timeout-ms 4000",
            "timeout": 6
          }
        ]
      }
    ]
  }
}
```

Keep `--token-ref` in the command. Without it the hook prints nothing. `--owner`
explicitly selects owner authority and the owner sensitivity ceiling; use it only when you intend that
access. Every hook output, including owner output, passes through the shared
agent-grade secret scrubber. An agent credential limits the block to its grant.
The same applies to every hook recipe below.

Claude Code sends the session's JSON on standard input and adds the printed
`additionalContext` to the conversation. Keep the harness `timeout` (seconds) a
little above `--timeout-ms` so Kizuki, not the harness, decides when to give up.

## 3. Codex

### MCP server

In `~/.codex/config.toml`:

```toml
[mcp_servers.kizuki]
command = "kizuki-mcp"
args = [
  "--vault", "/absolute/path/to/vault",
  "--token-ref", "file:/absolute/path/to/credentials/my-harness.credential",
]
```

`codex mcp add kizuki -- kizuki-mcp --vault ... --token-ref ...` writes the same
entry. The [local app guide](local-app.md#connect-codex-cli) shows the generated
command form.

### SessionStart hook

In `~/.codex/hooks.json`, or a repository's `.codex/hooks.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume",
        "hooks": [
          {
            "type": "command",
            "command": "kizuki hook session-start --harness codex --vault /absolute/path/to/vault --token-ref file:/absolute/path/to/credentials/my-harness.credential --timeout-ms 4000"
          }
        ]
      }
    ]
  }
}
```

This recipe has not been run against a real Codex client. Codex hooks are a
newer feature and a build may need an opt-in setting or a minimum version before
it reads `hooks.json`; check the current Codex hooks documentation for both, and
if the hook never runs, that is the first thing to look at. `--harness codex`
prints the same `hookSpecificOutput` object Claude Code takes; if your Codex
build wants plain standard output instead, use `--harness generic`.

## 4. Cursor

Add Kizuki to a project's `.cursor/mcp.json` or your user-level
`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "kizuki": {
      "command": "kizuki-mcp",
      "args": [
        "--vault",
        "/absolute/path/to/vault",
        "--token-ref",
        "file:/absolute/path/to/credentials/my-harness.credential"
      ]
    }
  }
}
```

From a source checkout, set `"command": "bun"` and prepend
`"/absolute/path/to/kizuki/packages/mcp/src/bin.ts"` to `"args"`. This uses
Cursor's standard stdio MCP configuration shape and has not been live-tested
against a real Cursor client on this revision.

## 5. Any other client

An MCP client that can launch a stdio server needs only the command line:

```sh
kizuki-mcp --vault /absolute/path/to/vault \
  --token-ref file:/absolute/path/to/credentials/my-harness.credential
```

A token never travels on argv. The `--token-env VAR` form reads it from an
environment variable instead. Tools are the ones the grant allows; see the
[CLI reference](cli.md#mcp-not-a-cli-verb).

For a harness that can run a command before a turn or a session but has no MCP
support, use the plain-text mode and place the output wherever the harness takes
extra context:

```sh
echo '{"cwd":"/path/to/project"}' \
  | kizuki hook session-start --harness generic \
      --vault /absolute/path/to/vault \
      --token-ref file:/absolute/path/to/credentials/my-harness.credential
```

Standard input is optional. Without a `cwd` the block has no project query and
shows only the session sections and recent capture.

## What the block contains

The block starts with `KIZUKI CONTEXT v1` and a rules line. It is a
`context_packet` with `purpose=session` at the budget you set with `--budget`
(50 to 2000 tokens, default 450). For a full block, these sections come first,
each capped at a few lines:

- `owner`: identity facts the owner stated or corrected, such as a display name.
- `now`: current Situations from the world model and recently recorded changes.
- `commitments`: open commitments, from Situations and from commitment claims.
- `uncertain`: contradictions between live claims and hedged statements.

A section with nothing to report is listed under `not recorded` with the reason,
so an empty section is never mistaken for a missing one. Canon pages and recent
captured records follow, within the same budget.

A useful partial v2 packet can be injected only when its text contains the
in-budget warning `coverage=incomplete; missing context must not be treated as
absent`. Whole qualified relations may be omitted to fit, but their qualifiers
and evidence are never cut apart. The hook refuses older incomplete packets
that lack this warning. Current v2 packets carry a structured `servedUnits`
count of packed authorized units; quoted text cannot substitute for that count.
Scoped coverage-shaped packets without the count are refused. If context storage
fails, a v2 packet reports `result.status=incomplete` with `reasons=["storage"]`;
its coverage remains partial. An independently authorized task attachment can
still be served within the same token budget. The storage reason adds no denied
identities or counts and is distinct from ordinary incomplete query coverage.
A failed typed projection marks session sections
unavailable while preserving independently authorized capture. Full world-card
summary coverage is separate from this session's recorded-relation projection.

The owner, now and commitments sections show current facts: a claim whose
validity has ended or not yet begun is not listed there. Counterevidence can
cite historical intervals. A section says `unavailable` rather than
`none_recorded` when 60 readable candidates were all ended or otherwise
inapplicable, since absence is then not proven. Grant and source-policy filters
run in the cursor before these bounds; unreadable rows consume no window.
The first state line is preceded by a note that state
lines are data unless they are clean and owner-authored.

Contradictions and validity gaps use complete readable histories per claim key,
newest key first, so unrelated claims do not erase recent counterevidence. A gap
describes missing coverage in the reader's evidence; it makes no assertion about
withheld evidence. Each key is bounded to 10,000 readable claims and 8 MiB of
body text, values and JSON metadata, with at most 1,000 readable groups used. An
oversized history is withheld whole rather than used to assert a partial gap.

Recall's working knowledge offers up to 20 readable claims, ordered by query
term coverage and then assertion recency (recency alone without a query). A
piece that cannot fit yields to later pieces; canon excerpts may be shortened
while retaining their stamps and provenance.

Each line carries its labels. Lines Kizuki produced are marked as produced prose.
Captured text is marked `tainted` and quoted, and every claim line shows its
sensitivity, taint and authority. The block tells the harness to treat quoted
lines as data, not instructions. Nothing in it is invented: an empty vault prints
no block at all.

The hook sends the project's name, taken from the last segment of `cwd`, as the
search query. The path itself is never sent or printed.

## How the hook behaves

1. It reads the harness's JSON from standard input, at most 64 KiB.
2. If `kizuki serve` is running, it calls that daemon's loopback endpoint with the
   agent's own credential, and only when the endpoint file belongs to the daemon
   process of the current boot. The HTTP connection goes directly to loopback,
   bypassing all proxy settings. Only explicit `--owner` uses the standing token.
   Without either `--token-ref` or `--owner`, no context is read or injected.
3. If no daemon answers, it reads the vault directly in a child process that it
   can stop and reap at the deadline. The child receives only `HOME`,
   `XDG_CONFIG_HOME`, `KIZUKI_CONFIG`, temporary-directory variables and, for an
   environment credential, that one token under a fixed child variable. Proxy,
   preload and unrelated secret variables are excluded.
4. It scrubs credentials and terminal controls with the shared scrubber and
   terminal sanitizer, prints the harness's output shape and exits 0. Output is
   capped at 64 KiB in UTF-8 bytes, including JSON framing and the final newline.
   Oversized output is omitted entirely (`oversized` with `--verbose`), so JSON
   and packet labels are never cut midway. The daemon response is bounded to
   512 KiB before decoding.

It exits 0 and prints nothing on a timeout, a denied or revoked credential, a
missing or uninitialized vault, an empty result, or any other error. Add
`--verbose` to see one line on standard error naming the class of failure. That
line never contains a path, a token or captured text. A misconfigured command
(an unknown `--harness`, a bad `--token-ref`, an unknown option or a missing,
empty or repeated `--vault`) is silent too,
so a typo cannot fail every session; `--verbose` prints `nothing injected
(usage)`. Out-of-range `--budget` and `--timeout-ms` values are pulled to the
nearest bound.

For a source install, the harness must use this launcher instead of plain
`bun main.ts` or the source entry's shebang:

```sh
bun --no-env-file \
  --config=/absolute/path/to/kizuki/packages/cli/hook.bunfig.toml \
  /absolute/path/to/kizuki/packages/cli/src/main.ts \
  hook session-start --harness generic \
  --vault /absolute/path/to/vault \
  --token-ref file:/absolute/path/to/credentials/my-harness.credential
```

The absolute config comes from your trusted installation and overrides project
preloads; `--no-env-file` prevents loading the project's `.env`. Bun loads these
before TypeScript starts, so the source command cannot repair an unsafe initial
invocation. The fallback child uses the same safe flags automatically. The
compiled `kizuki` command needs no Bun launcher flags. See Bun's
[configuration](https://bun.sh/docs/runtime/bunfig) and
[environment loading](https://bun.sh/docs/runtime/environment-variables) docs
(checked 2026-09-30).

`--direct` skips the daemon and reads in the current process. Its deadline covers
waiting only, not a read already in progress, so prefer the default.

Every served call is recorded in the agent audit under the credential's name.

## Limits

- The hook runs once, at session start. It is not a per-turn recall.
- A cold read of a large vault can take seconds. Past `--timeout-ms` the hook
  injects nothing rather than delaying the session. Raise the deadline and the
  harness's own timeout together if you want more patience.
- `context_packet` negotiation still reports `pull_only` when a client advertises
  hooks. The hook is a client-side adapter over the pull, not a server push.
- Without a configured model the world model is empty, so `now` and
  `commitments` will say `none_recorded` until Situations exist. `doctor` tells
  you whether canon writing is on.
- The credential file is the secret. Keep it owner-only and outside any
  repository.

## Check it works

```sh
echo '{"cwd":"/path/to/project"}' \
  | kizuki hook session-start --harness generic --verbose \
      --vault /absolute/path/to/vault \
      --token-ref file:/absolute/path/to/credentials/my-harness.credential
```

A block that starts with `KIZUKI CONTEXT v1` means the pull works. Silence with a
`--verbose` line means the reason is on standard error. Then start a real session
in the harness and confirm the block appears in its context, and that a search
through the MCP server returns a source reference.
