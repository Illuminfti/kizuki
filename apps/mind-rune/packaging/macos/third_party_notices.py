#!/usr/bin/env python3
"""Write THIRD-PARTY-NOTICES.txt for the crates linked into kizuki-mind-rune.

Reads `cargo metadata --format-version 1 --locked --filter-platform <triple>`
JSON on stdin, walks normal (non-build, non-dev) dependencies from the root
package, and copies each package's license and notice files from the local
cargo source cache. Nothing is fetched. Identical texts are printed once and
referenced afterwards. Packages whose sources carry no license file are listed
with their declared SPDX expression.

Usage: cargo metadata ... | third_party_notices.py <output.txt>
"""

import hashlib
import json
import sys
from pathlib import Path

LICENSE_PREFIXES = ("license", "licence", "copying", "notice", "copyright", "unlicense", "third_party", "third-party")
RULE = "=" * 78


def license_files(directory):
    found = []
    for entry in sorted(directory.iterdir(), key=lambda p: p.name.lower()):
        if not entry.is_symlink() and entry.is_file() and entry.name.lower().startswith(LICENSE_PREFIXES):
            found.append(entry)
    return found


def files_for(manifest_path):
    directory = Path(manifest_path).parent
    found = license_files(directory)
    # Crates from a git workspace often keep the license at the workspace root.
    if not found and "checkouts" in directory.parts:
        for parent in list(directory.parents)[:3]:
            if parent.name == "checkouts":
                break
            found = license_files(parent)
            if found:
                break
    return found


def linked_packages(metadata):
    resolve = metadata["resolve"]
    nodes = {node["id"]: node for node in resolve["nodes"]}
    root = resolve["root"]
    seen = {root}
    stack = [root]
    while stack:
        for dep in nodes[stack.pop()]["deps"]:
            if any(kind["kind"] is None for kind in dep["dep_kinds"]) and dep["pkg"] not in seen:
                seen.add(dep["pkg"])
                stack.append(dep["pkg"])
    seen.discard(root)
    packages = [pkg for pkg in metadata["packages"] if pkg["id"] in seen]
    return sorted(packages, key=lambda pkg: (pkg["name"], pkg["version"]))


def main(argv):
    if len(argv) != 2:
        sys.stderr.write("usage: third_party_notices.py <output.txt>\n")
        return 2
    metadata = json.load(sys.stdin)
    packages = linked_packages(metadata)
    printed = {}
    missing = []
    out = [
        "Kizuki Mind OS: third-party notices",
        "",
        "This application statically links the Rust crates listed below. Each",
        "entry gives the crate's declared license and the license and notice",
        "files shipped in its source.",
        "",
    ]
    for pkg in packages:
        label = f"{pkg['name']} {pkg['version']}"
        out += [RULE, label, f"License: {pkg.get('license') or 'not declared'}"]
        if pkg.get("repository"):
            out.append(f"Source: {pkg['repository']}")
        files = files_for(pkg["manifest_path"])
        if not files:
            missing.append(f"{label} ({pkg.get('license') or 'not declared'})")
            out += ["No license file in the published source.", ""]
            continue
        for path in files:
            text = path.read_text(encoding="utf-8", errors="replace").rstrip()
            digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
            out.append("")
            if digest in printed:
                out.append(f"{path.name}: same text as {printed[digest]}.")
            else:
                printed[digest] = f"{path.name} of {label}"
                out += [f"--- {path.name} ---", text]
        out.append("")
    if missing:
        out += [RULE, "Crates without a license file in their published source:", *missing, ""]
    Path(argv[1]).write_text("\n".join(out) + "\n", encoding="utf-8")
    sys.stderr.write(f"third-party notices: {len(packages)} crates, {len(missing)} without a license file\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
