import { matchesGlob } from "../legacy/coerce";
import { mappingHash } from "../legacy/mapping-file";
import { utf8Bytes } from "../util";
import { LEGACY_WIKI_MAPPING_SCHEMA } from "./mapping";
import type { LegacyWikiMapping } from "./mapping";
import type { LegacyWikiFile, ScanResult } from "./scan";

const MTIME = Date.UTC(2026, 1, 14, 12, 0, 0);

const file = (relpath: string, content: string, offset = 0): LegacyWikiFile => ({
  relpath, content, mtimeMs: MTIME + offset * 1000, size: utf8Bytes(content),
});

const MAPPING: LegacyWikiMapping = {
  schema: LEGACY_WIKI_MAPPING_SCHEMA,
  title: { field: "title" },
  type: { field: "type", values: { Person: "person", Company: "org", Template: null }, default: "topic" },
  sensitivity: { field: "visibility", values: { friends: "personal", secret: "private", public: "public" }, default: "private" },
  occurred_at: { field: "created", format: "date" },
  fields: { updated: "x-updated", draft: null },
  subjects: { field: "people", role: "about", namespace: "legacy-wiki" },
  target: {
    mode: "flat",
    directories: {
      person: "entities", org: "entities", project: "entities", place: "entities",
      topic: "entities", fact: "facts", event: "events", source: "sources", rollup: "dashboards",
    },
  },
  ignore: ["drafts/**"],
};

export const LEGACY_WIKI_FIXTURE: { mapping: LegacyWikiMapping; files: LegacyWikiFile[] } = {
  mapping: MAPPING,
  files: [
    file("people/ada.md", "---\ntitle: Ada\ntype: Person\nvisibility: friends\nborn: 1815\naliases: [Ada L.]\ntags:\n  - math\n  - acme\nupdated: 2026-02-01\n---\n# Ada\n\nMet at the [[acme]] library.\n", 0),
    file("people/grace.md", "---\ntitle: Grace\ntype: Person\nvisibility: secret\nlinks:\n  home: acme\n  work: navy\n---\nA private page.\n", 1),
    file("people/linus.md", "---\ntitle: Linus\n---\nNo label, no type.\n", 2),
    file("orgs/acme.md", "---\ntitle: Acme\ntype: Company\nvisibility: public\n---\nAn org page.\n", 3),
    file("notes/plan.md", "---\ntitle: Plan\ntype: Plan\ndraft: true\npeople: [Ada, Grace]\ndescription: |\n  two lines\n  of prose\n---\nA plan.\n", 4),
    file("notes/no-frontmatter.md", "# Loose note\n\nNo block at all.\n", 5),
    file("notes/broken.md", "---\n&anchor\ntitle: Broken\n---\n# Broken\n\nStill text.\n", 6),
    file("journal/2026-01-01.md", "---\ntitle: New year\ncreated: 2026-01-01\nvisibility: nope\n---\nA journal entry.\n", 7),
    file("templates/person.md", "---\ntitle: Person template\ntype: Template\n---\nScaffold.\n", 8),
    file("drafts/x.md", "---\ntitle: Draft\n---\nIgnored.\n", 9),
  ],
};

export const LEGACY_WIKI_FIXTURE_OBSERVED_AT = "2026-03-01T00:00:00.000Z";
export const fixtureMappingHash = (): string => mappingHash(LEGACY_WIKI_FIXTURE.mapping);

export function fixtureScan(): ScanResult {
  const files: LegacyWikiFile[] = [];
  const skipped: ScanResult["skipped"] = [];
  for (const entry of LEGACY_WIKI_FIXTURE.files) {
    if (LEGACY_WIKI_FIXTURE.mapping.ignore.some((p) => matchesGlob(entry.relpath, p))) {
      skipped.push({ relpath: entry.relpath, reason: "ignored", kind: "file" });
    } else {
      files.push(entry);
    }
  }
  return { files, skipped, truncated: false };
}
