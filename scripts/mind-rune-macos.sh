#!/usr/bin/env bash
# Build, check and package the Kizuki Mind OS desktop client (apps/mind-rune)
# as a macOS app bundle, disk image and zip. Runs on macOS only.
#
#   scripts/mind-rune-macos.sh build   [--arch arm64|x86_64|universal] [--out DIR]
#   scripts/mind-rune-macos.sh smoke   [--out DIR] [--screenshot FILE]
#   scripts/mind-rune-macos.sh package [--out DIR]
#   scripts/mind-rune-macos.sh all     [--arch ...] [--out DIR] [--screenshot FILE]
#
# build    compiles release binaries with the toolchain from
#          apps/mind-rune/rust-toolchain.toml (--locked), assembles
#          "Kizuki Mind OS.app" and signs it ad hoc.
# smoke    runs the binary's own --headless suite from inside the bundle, then
#          opens the bundle with no arguments, as a double click does, checks
#          that the process stays up, owns a window and presents a frame, and
#          quits it.
# package  re-signs with a Developer ID when one is configured, then writes
#          kizuki-mind-os-<version>-<commit>-macos-<arch>.{dmg,zip,SHA256SUMS}.
#
# Default output directory: apps/mind-rune/target/macos (ignored by git).
# KIZUKI_SOURCE_SHA supplies the 40-hex commit when building outside a checkout.
#
# Optional Developer ID signing and notarization (package only). When
# KIZUKI_MACOS_SIGN_IDENTITY is unset the ad-hoc signature from build stays.
#   KIZUKI_MACOS_SIGN_IDENTITY  e.g. "Developer ID Application: Name (TEAMID)"
#   KIZUKI_MACOS_KEYCHAIN       keychain holding that identity (optional)
#   KIZUKI_NOTARY_APPLE_ID, KIZUKI_NOTARY_TEAM_ID, KIZUKI_NOTARY_PASSWORD
#                               all three set: notarize and staple the dmg and app
set -euo pipefail

readonly APP_NAME="Kizuki Mind OS"
readonly EXECUTABLE="kizuki-mind-rune"
readonly BUNDLE_ID="dev.kizuki.mind-os"
# Rust's aarch64-apple-darwin target defaults to macOS 11.0; x86_64 is pinned to
# the same floor so one LSMinimumSystemVersion is true for every slice.
readonly MIN_MACOS="11.0"

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT
readonly CRATE_DIR="$ROOT/apps/mind-rune"
readonly PACKAGING_DIR="$CRATE_DIR/packaging/macos"

die() { printf 'mind-rune-macos: %s\n' "$*" >&2; exit 1; }
log() { printf 'mind-rune-macos: %s\n' "$*" >&2; }

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}" >&2
  exit 2
}

command_name="${1:-}"
[[ -n "$command_name" ]] || usage
shift
arch="arm64"
out_dir="$CRATE_DIR/target/macos"
screenshot=""
while (($# > 0)); do
  case "$1" in
    --arch) arch="${2:?--arch needs a value}"; shift 2 ;;
    --out) out_dir="${2:?--out needs a value}"; shift 2 ;;
    --screenshot) screenshot="${2:?--screenshot needs a value}"; shift 2 ;;
    *) usage ;;
  esac
done
case "$command_name" in build | smoke | package | all) ;; *) usage ;; esac
case "$arch" in arm64 | x86_64 | universal) ;; *) die "unknown --arch $arch" ;; esac
[[ "$(uname -s)" == Darwin ]] || die "macOS is required"
mkdir -p "$out_dir"
out_dir="$(cd -- "$out_dir" && pwd)"
readonly APP="$out_dir/$APP_NAME.app"

crate_version() {
  awk '
    /^\[/ { in_package = ($0 == "[package]") }
    in_package && $1 == "version" { gsub(/"/, "", $3); print $3; exit }
  ' "$CRATE_DIR/Cargo.toml"
}

source_sha() {
  local sha="${KIZUKI_SOURCE_SHA:-}"
  if [[ -z "$sha" ]]; then
    sha="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" || die "not a git checkout; set KIZUKI_SOURCE_SHA"
  fi
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "source commit must be 40 lowercase hex characters"
  printf '%s' "$sha"
}

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$APP/Contents/Info.plist"
}

cargo_build() {
  local triple="$1"
  log "cargo build --release --locked --target $triple"
  (cd "$CRATE_DIR" && MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS" cargo build --release --locked --target "$triple")
}

build() {
  local version sha triples=() triple binaries=()
  version="$(crate_version)"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not read the package version from Cargo.toml"
  sha="$(source_sha)"
  case "$arch" in
    arm64) triples=(aarch64-apple-darwin) ;;
    x86_64) triples=(x86_64-apple-darwin) ;;
    universal) triples=(aarch64-apple-darwin x86_64-apple-darwin) ;;
  esac
  for triple in "${triples[@]}"; do
    if ! (cd "$CRATE_DIR" && rustup target list --installed) | grep -qx "$triple"; then
      (cd "$CRATE_DIR" && rustup target add "$triple")
    fi
    cargo_build "$triple"
    binaries+=("$CRATE_DIR/target/$triple/release/$EXECUTABLE")
  done

  log "assembling $APP"
  rm -rf -- "$APP"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
  if ((${#binaries[@]} == 1)); then
    cp "${binaries[0]}" "$APP/Contents/MacOS/$EXECUTABLE"
  else
    lipo -create -output "$APP/Contents/MacOS/$EXECUTABLE" "${binaries[@]}"
  fi
  chmod 755 "$APP/Contents/MacOS/$EXECUTABLE"
  sed -e "s/@VERSION@/$version/g" -e "s/@SOURCE_SHA@/$sha/g" -e "s/@MIN_MACOS@/$MIN_MACOS/g" \
    "$PACKAGING_DIR/Info.plist" >"$APP/Contents/Info.plist"
  plutil -lint "$APP/Contents/Info.plist" >/dev/null
  [[ "$(plist_value CFBundleIdentifier)" == "$BUNDLE_ID" ]] || die "Info.plist bundle identifier mismatch"
  printf 'APPL????' >"$APP/Contents/PkgInfo"

  local scratch
  scratch="$(mktemp -d)"
  python3 -I "$PACKAGING_DIR/make_iconset.py" "$scratch/AppIcon.iconset"
  iconutil -c icns -o "$APP/Contents/Resources/AppIcon.icns" "$scratch/AppIcon.iconset"
  rm -rf -- "$scratch"
  cp "$ROOT/LICENSE" "$APP/Contents/Resources/LICENSE.txt"
  (cd "$CRATE_DIR" && cargo metadata --format-version 1 --locked --filter-platform "${triples[0]}") |
    python3 -I "$PACKAGING_DIR/third_party_notices.py" "$APP/Contents/Resources/THIRD-PARTY-NOTICES.txt"

  # Apple Silicon refuses to run unsigned code; an ad-hoc signature also seals
  # Info.plist and Resources so later tampering is detectable.
  codesign --force --deep --sign - "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"
  log "built $APP_NAME $version ($sha) for $(lipo -archs "$APP/Contents/MacOS/$EXECUTABLE")"
}

require_app() {
  [[ -x "$APP/Contents/MacOS/$EXECUTABLE" ]] || die "no app bundle at $APP; run build first"
}

# Prints "<all windows> <on-screen windows>" of normal level owned by a
# process and at least the app's minimum size (1180x720 points, less a margin).
# CGWindowList needs no extra permission for owner, layer and bounds.
window_counts() {
  osascript -l JavaScript - "$1" <<'JXA'
ObjC.import("CoreGraphics");
function count(option, pid) {
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(option, 0))) || [];
  return list.filter(w => w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0 &&
    w.kCGWindowBounds && w.kCGWindowBounds.Width >= 1000 && w.kCGWindowBounds.Height >= 600).length;
}
function run(argv) {
  const pid = parseInt(argv[0], 10);
  return `${count($.kCGWindowListOptionAll, pid)} ${count($.kCGWindowListOptionOnScreenOnly, pid)}`;
}
JXA
}

find_bundle_pid() {
  local target="$1" real_target=""
  if [[ -e "$target" ]]; then
    real_target="$(cd "$(dirname -- "$target")" && printf '%s/%s' "$(pwd -P)" "$(basename -- "$target")")"
  fi
  ps -axww -o pid=,comm= | awk -v exe="$target" -v rexe="$real_target" '
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if ($0 == exe || (rexe != "" && $0 == rexe)) { print pid; exit }
    }
  '
}

smoke() {
  require_app
  local exe="$APP/Contents/MacOS/$EXECUTABLE" pid="" counts
  log "headless suite from the bundle"
  "$exe" --headless --out "$out_dir/headless-shots"

  [[ -z "$(find_bundle_pid "$exe")" ]] || die "an instance of this bundle is already running"
  log "opening the bundle with no arguments"
  local launch_log="$out_dir/launch-stderr.log"
  rm -f -- "$launch_log"
  open -n -F --stderr "$launch_log" "$APP"
  for _ in $(seq 1 30); do
    pid="$(find_bundle_pid "$exe" || true)"
    [[ -n "$pid" ]] && break
    sleep 1
  done
  [[ -n "$pid" ]] || die "the app did not start within 30 seconds"
  sleep 8
  kill -0 "$pid" 2>/dev/null || die "the app exited within 8 seconds of launch"
  counts="$(window_counts "$pid")"
  log "process $pid alive after launch; windows (all on-screen): $counts"
  if [[ -n "$screenshot" ]]; then
    screencapture -x "$screenshot" || log "screencapture failed; continuing"
  fi
  kill -TERM "$pid"
  for _ in $(seq 1 10); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid"
    die "the app ignored SIGTERM for 10 seconds"
  fi
  [[ "${counts%% *}" -ge 1 ]] || die "the app process has no window"
  grep -q 'first_frame_presented_ms=' "$launch_log" || die "the app never presented a frame (see $launch_log)"
  log "smoke passed: $(grep -o 'first_frame_presented_ms=[0-9.]*' "$launch_log")"
}

hdiutil_create() {
  local attempt
  for attempt in 1 2 3; do
    if hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$1" -fs HFS+ \
      -format UDZO -imagekey zlib-level=9 -ov "$2"; then
      return 0
    fi
    log "hdiutil create failed (attempt $attempt); retrying"
    sleep 5
  done
  die "hdiutil create failed"
}

notarize() {
  local result status
  log "submitting $(basename -- "$1") for notarization"
  result="$(xcrun notarytool submit "$1" --apple-id "$KIZUKI_NOTARY_APPLE_ID" \
    --team-id "$KIZUKI_NOTARY_TEAM_ID" --password "$KIZUKI_NOTARY_PASSWORD" \
    --wait --timeout 30m --output-format json)"
  status="$(printf '%s' "$result" | python3 -I -c 'import json, sys; print(json.load(sys.stdin).get("status", ""))')"
  [[ "$status" == Accepted ]] || die "notarization status: ${status:-unknown}"
}

package() {
  require_app
  local version sha archs label base identity="${KIZUKI_MACOS_SIGN_IDENTITY:-}" notary=0 stage
  version="$(plist_value CFBundleShortVersionString)"
  sha="$(plist_value KizukiSourceRevision)"
  archs="$(lipo -archs "$APP/Contents/MacOS/$EXECUTABLE")"
  case "$archs" in
    arm64) label=arm64 ;;
    x86_64) label=x86_64 ;;
    "x86_64 arm64" | "arm64 x86_64") label=universal ;;
    *) die "unexpected architectures: $archs" ;;
  esac
  base="kizuki-mind-os-$version-$sha-macos-$label"
  if [[ -n "${KIZUKI_NOTARY_APPLE_ID:-}" && -n "${KIZUKI_NOTARY_TEAM_ID:-}" && -n "${KIZUKI_NOTARY_PASSWORD:-}" ]]; then
    [[ -n "$identity" ]] || die "notarization needs KIZUKI_MACOS_SIGN_IDENTITY"
    notary=1
  fi
  local keychain_args=()
  [[ -n "${KIZUKI_MACOS_KEYCHAIN:-}" ]] && keychain_args=(--keychain "$KIZUKI_MACOS_KEYCHAIN")

  if [[ -n "$identity" ]]; then
    log "signing with Developer ID and the hardened runtime"
    codesign --force --options runtime --timestamp ${keychain_args[@]+"${keychain_args[@]}"} --sign "$identity" "$APP"
  else
    log "no Developer ID configured; keeping the ad-hoc signature"
  fi
  codesign --verify --deep --strict --verbose=2 "$APP"

  rm -f -- "$out_dir/$base.dmg" "$out_dir/$base.zip" "$out_dir/$base.SHA256SUMS"
  stage="$(mktemp -d)"
  ditto "$APP" "$stage/$APP_NAME.app"
  ln -s /Applications "$stage/Applications"
  hdiutil_create "$stage" "$out_dir/$base.dmg"
  rm -rf -- "$stage"
  if [[ -n "$identity" ]]; then
    codesign --force --timestamp ${keychain_args[@]+"${keychain_args[@]}"} --sign "$identity" "$out_dir/$base.dmg"
  fi
  if ((notary)); then
    notarize "$out_dir/$base.dmg"
    xcrun stapler staple "$out_dir/$base.dmg"
    xcrun stapler staple "$APP"
  fi
  ditto -c -k --sequesterRsrc --keepParent "$APP" "$out_dir/$base.zip"
  (cd "$out_dir" && shasum -a 256 "$base.dmg" "$base.zip" >"$base.SHA256SUMS" && shasum -a 256 -c "$base.SHA256SUMS")
  log "wrote $out_dir/$base.{dmg,zip,SHA256SUMS}"
}

case "$command_name" in
  build) build ;;
  smoke) smoke ;;
  package) package ;;
  all) build; smoke; package ;;
esac
