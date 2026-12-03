# Kizuki Mind OS (Native Rune Desktop Client)

Native Rust GPU desktop client for Kizuki Mind OS built on [Anomaly Rune](https://github.com/anomalyco/rune) (`#![forbid(unsafe_code)]`, pinned rev `d8285c3a5d5c014bdab0a8fb8a4c23f5e15fd887`). Renders natively on Apple Metal (macOS) and Vulkan/wgpu (Linux) with a unified macOS titlebar, a 90/8/2 anodized graphite dark and warm porcelain light palette, and a strict 7-size / 3-weight typographic scale (`>= 11.0px` floor with tabular numerals).

## Views

- **Flow Deck (`1`)**: Data-driven cubic Bezier Sankey ribbons connecting intake sources, active workers, rooms, the elevated owner decision plate, and knowledge sinks, paired with a 72px hardware/seat headroom rail.
- **Board (`2`)**: 3-pane workspace (agent presence rail, filterable signal stream, editorial thread reader) with optimistic durable verdict stamps (`A` / `R` / `D`), 30-second undo (`U`), and local note capture.
- **Today (`3`)**: Editorial date masthead, architectural 24-hour Day Dial with live time needle and event lanes, ranked next moves, meeting prep, open commitments, schedule, and pipeline status.
- **Mind (`4`)**: 8-axis Taste Calibration Radar, domain ledger, active gardeners, personal Codex overview, and a log-time People Cadence ribbon.
- **AI Live (`5`)**: 4-lane live worker observatory (`Building`, `Designing`, `Predicting`, `Orchestrating`) wired through a crossing-minimized cubic conduit manifold to shared resources.

## Install on macOS

The `mind-rune-macos` workflow packages Kizuki Mind OS as a Mac app for Apple Silicon (M1 and later) and attaches it to a GitHub release when one is published. There is no Intel build. A release that carries it has three files:

- `kizuki-mind-os-<version>-<commit>-macos-arm64.dmg`: the disk image to download.
- `kizuki-mind-os-<version>-<commit>-macos-arm64.zip`: the same app as a zip, for scripted installs.
- `kizuki-mind-os-<version>-<commit>-macos-arm64.SHA256SUMS`: SHA-256 checksums for both.

To install:

1. Download the `.dmg` (and, to check it, the `.SHA256SUMS` file) from [GitHub Releases](https://github.com/Illuminfti/kizuki/releases).
2. Optionally verify it in Terminal from the download folder: `shasum -a 256 -c --ignore-missing kizuki-mind-os-*-macos-arm64.SHA256SUMS`.
3. Open the `.dmg`, drag **Kizuki Mind OS** onto the **Applications** folder, then eject the disk image.

### First launch

The app is signed ad hoc, not with an Apple Developer ID, and it is not notarized by Apple. macOS therefore blocks the first launch of a downloaded copy. On macOS 15 (Sequoia) and later, Control-click then Open no longer gets past this; use System Settings:

1. Double-click **Kizuki Mind OS** in Applications. macOS says it cannot verify the app. Click **Done**, not Move to Trash.
2. Open **System Settings > Privacy & Security** and scroll down to **Security**. Next to the message that Kizuki Mind OS was blocked, click **Open Anyway**. The button stays there for about an hour after the blocked attempt.
3. Enter your login password, then confirm **Open Anyway** when macOS asks once more.

macOS remembers the exception, so later launches are an ordinary double-click. If you prefer Terminal and have verified the checksum, `xattr -dr com.apple.quarantine "/Applications/Kizuki Mind OS.app"` removes the download quarantine flag and has the same effect.

### What you see

The app opens straight onto its first screen. It does not need Terminal, a working directory or a running server. It boots on a synthetic demo snapshot built into the app (no personal data), so every view has content right away.

With no server running, the status at the top right reads **Snapshot**; hovering it shows "Offline, showing snapshot from <date> and retrying". In the background it retries `http://127.0.0.1:8797` about every 8 seconds, and it contacts no other address. Verdict stamps made while it is not connected are reverted with an inline "Decision write failed" banner, because nothing could store them.

### Connect to Mind Explorer

Start [Mind Explorer](../mind-explorer/README.md) from a source checkout. It serves `http://127.0.0.1:8797` by default:

```bash
cd apps/mind-explorer
KIZUKI_VAULT=/path/to/your/vault bun run start
```

Launch the app, or leave it open. It connects on its next retry and the status changes to **Live** (or **Degraded** when only some endpoints answer). For a server on another address, pass it on the command line. `--args` must come last:

```bash
open -a "Kizuki Mind OS" --args --api http://127.0.0.1:8800
```

To browse the demo snapshot with no network attempts at all, use `open -a "Kizuki Mind OS" --args --offline`.

### Build the Mac app yourself

On a Mac with Rust (rustup) and the Xcode command line tools, from the repository root:

```bash
scripts/mind-rune-macos.sh all
```

This compiles with the toolchain pinned in `rust-toolchain.toml` and the crates locked in `Cargo.lock`, assembles and ad-hoc signs `Kizuki Mind OS.app`, runs the `--headless` suite and a no-argument launch from inside the bundle, and writes the `.dmg`, `.zip` and `.SHA256SUMS` to `apps/mind-rune/target/macos/`. Run `build`, `smoke` or `package` instead of `all` for a single step. The `.github/workflows/mind-rune-macos.yml` workflow runs the same script on pull requests that touch this app and attaches the files to a release when one is published.

Developer ID signing and notarization are off today. The workflow turns them on by itself for a published release or a tag dispatch (never for pull requests) once these repository secrets exist:

| Secret | Contents |
| --- | --- |
| `MACOS_CERTIFICATE_P12_BASE64` | Base64 of the exported "Developer ID Application" certificate and key (`.p12`) |
| `MACOS_CERTIFICATE_PASSWORD` | Password of that `.p12` |
| `MACOS_SIGN_IDENTITY` | Signing identity, for example `Developer ID Application: Name (TEAMID)` |
| `APPLE_NOTARY_APPLE_ID` | Apple ID used for notarization |
| `APPLE_NOTARY_TEAM_ID` | Apple Developer team ID |
| `APPLE_NOTARY_PASSWORD` | App-specific password for that Apple ID |

With the first three, the app and disk image are signed with the hardened runtime. With all six, the disk image is also notarized and the ticket is stapled to it and to the app. Locally, the same steps read `KIZUKI_MACOS_SIGN_IDENTITY`, `KIZUKI_MACOS_KEYCHAIN` and `KIZUKI_NOTARY_APPLE_ID` / `KIZUKI_NOTARY_TEAM_ID` / `KIZUKI_NOTARY_PASSWORD`.

## Quick Start

Run against a local `apps/mind-explorer` server (default `http://127.0.0.1:8797`, booting immediately on the bundled synthetic snapshot while hydrating live data in the background):

```bash
cd apps/mind-rune
cargo run --release -- --api http://127.0.0.1:8797
```

You can also set the API endpoint via environment variable:

```bash
KIZUKI_API_URL=http://127.0.0.1:8797 cargo run --release
```

Run fully offline using the bundled synthetic demo snapshot (`assets/live-snapshot.json`, zero network calls):

```bash
cargo run --release -- --offline
```

Run the automated headless GPU verification and visual restraint suite (spins up an ephemeral loopback mock server, asserts `< 300ms` boot-to-first-frame, ETag `304` polling, decision write-back + HTTP 500 rollback, zero idle frames over 10s, `>= 11.0px` typography floor, 90/8/2 restraint ratios, and writes `1440x900` PNGs + `element-tree.json` to `/tmp/rune-shots/`):

```bash
cargo run -- --headless
```

## Keyboard Shortcuts

- `1` - `5`: Switch between Flow Deck, Board, Today, Mind, and AI Live
- `J` / `K` or `Up` / `Down`: Move active selection
- `A` / `R` / `D`: Stamp Approve, Revise, or Defer on the selected decision gate
- `U`: Undo the last confirmed verdict within 30 seconds
- `Enter`: Inspect the selected gate or move in Board
- `T`: Toggle anodized graphite dark and warm porcelain light polarity
- `Cmd+K` / `Ctrl+K`: Open command palette, semantic memory recall, and local quick capture (`capture note ...`, `capture action ...`)
- `?`: Open keyboard shortcut sheet
- `Esc`: Close overlays, clear filters, or dismiss banners

## Architecture

- `src/main.rs`: `#![forbid(unsafe_code)]`, instant embedded boot, unified 44px macOS titlebar, frame latency logging, visibility-aware poll pausing, and `ambient_fps(30.0)`.
- `src/data.rs`: SSE live push + smart delta version polling (`/api/live/status`), conditional `If-None-Match` ETag fallback, decision write-back (`/api/decisions/stamp`), proactive intel briefing, semantic recall, local quick capture, and rolling sparkline telemetry.
- `src/state.rs`: Optimistic decision write-back worker with idempotency keys, 30s undo, clean rollback on failure, verdict audit ledger, hover isolation, and command palette filtering.
- `src/theme.rs`: Dual-polarity anodized graphite dark and warm porcelain light palette tokens, focus ring, tabular numeral typography scale, and unboxed hairline kit primitives.
- `src/views/`: `flow_deck.rs`, `board.rs`, `today.rs`, `mind.rs`, and `chrome.rs`.
- `src/headless.rs`: Ephemeral loopback mock HTTP server and deterministic offscreen GPU visual/restraint verification suite.
- `assets/live-snapshot.json`: 100% synthetic demo dataset so every view renders richly offline with zero personal data.
- `packaging/macos/`: `Info.plist` template, the app icon drawer (`make_iconset.py`) and the third-party notice collector used by `scripts/mind-rune-macos.sh`.
