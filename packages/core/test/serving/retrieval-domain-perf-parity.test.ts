import { describe, expect, test } from "bun:test";
import { DOCUMENT_SCOPE_CAPABILITY, type RetrievalDocumentScope } from "../../src/contracts/retrieval";
import type { PortDescriptor } from "../../src/contracts/ports";
import { accept } from "../../src/ledger/ledger";
import { bindLocalSourcePort } from "../../src/ledger/source-grants";
import { neutralizeControlTags, sanitizeCapturedText, scrubText } from "../../src/producer/scrub";
import { rebuildDerived } from "../../src/derived";
import { loadCanon } from "../../src/serving/canon";
import {
  collectRetrievalDomain,
  currentSemanticNomination,
  filterCurrentSemanticNominations,
  retrievalDomainCurrent,
} from "../../src/serving/retrieval-domain";
import { isSearchableUnchanged, searchableText } from "../../src/serving/search-match";
import { serveSearch } from "../../src/serving/search";
import { ENVELOPE_V2_SCHEMA } from "../../src/serving/types";
import { ReferenceRetrievalPort, DIRECT_RETRIEVAL_DESCRIPTOR } from "../contracts/reference-retrieval";
import { temporaryPortContext } from "../contracts/fixtures";
import { recordedPage, serveFixture } from "./helpers";

function referenceSearchableText(value: string, maxChars?: number, exactSecrets: readonly string[] = []): string {
  const scrubbed = scrubText(sanitizeCapturedText(value), exactSecrets);
  let masked = "", cursor = 0;
  for (const span of scrubbed.redactions) {
    masked += scrubbed.text.slice(cursor, span.out_start) + " ".repeat(span.out_end - span.out_start);
    cursor = span.out_end;
  }
  masked += scrubbed.text.slice(cursor);
  masked = neutralizeControlTags(masked);
  return maxChars === undefined ? masked : Array.from(masked).slice(0, maxChars).join("");
}

describe("searchableText and isSearchableUnchanged fast-path parity", () => {
  const adversarialInputs: readonly string[] = [
    "",
    "plain ascii sentence with numbers 12345 and punctuation.,;!?()",
    "routine telemetry log entry 42 sensor stream nominal for person:user_3",
    "a".repeat(600),
    "a".repeat(601),
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda",
    "cat dog fox bat pig cow hen owl elk ram yak ant",
    "cat,dog,fox,bat,pig,cow,hen,owl,elk,ram,yak,ant",
    "cat dog\nfox bat pig cow hen owl elk ram yak ant",
    "cat dog fox bat pig cow hen owl elk ram yak",
    `${"-----BEGIN"} RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n${"-----END"} RSA PRIVATE KEY-----`,
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature",
    "kzk_0123456789ABCDEFGHJKMNPQRSTVWXYZ0123456789ABCDEFGHJK",
    "kzs_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno",
    "sk-1234567890abcdefghijklmnop",
    "rk_live_1234567890abcdef",
    "sk_live_1234567890abcdef",
    "ghp_1234567890abcdefghij",
    `${"github_pat"}_1234567890abcdefghij`,
    "glpat-1234567890abcdef",
    "npm_1234567890abcdefghij",
    `${"xoxb"}-1234567890-abcdef`,
    "xapp-1234567890abcdef",
    "AIzaSyA1234567890abcdefghijklmno",
    `${"AKIA"}1234567890ABCDEF`,
    "ASIA1234567890ABCDEF",
    "sk-1234567890\nabcdefghijklmnop",
    "Bearer 1234567890abcdef1234",
    "Authorization: Basic dXNlcjpwYXNz",
    "Authorization=rawsecretvalue",
    "https://alice:hunter2@example.com/path",
    "password=supersecretvalue",
    "api_key: my-secret-value",
    "private_key = 'abc123'",
    "credential: hidden",
    "my_secret_token=abc",
    "hello <script>alert(1)</script>",
    "percent encoded %3Cscript%3E and %70assword=foo",
    "invisible\u200bchar inside text",
    "ansi \u001b[31mred\u001b[0m text",
    "carriage\r\nreturn",
    "café naïve über 日本語 🚀🔥✨",
    `${"🔥".repeat(599)}a`,
    `${"🔥".repeat(600)}a`,
  ];

  test("matches unoptimized scrubText reference across adversarial inputs and bounds", () => {
    for (const input of adversarialInputs) {
      for (const maxChars of [undefined, 10, 600] as const) {
        for (const secrets of [[], ["sensor"]] as const) {
          const expected = referenceSearchableText(input, maxChars, secrets);
          expect(searchableText(input, maxChars, secrets)).toBe(expected);
          expect(isSearchableUnchanged(input, maxChars, secrets)).toBe(input === expected);
        }
      }
    }
  });
});

describe("batched retrieval domain, semantic nomination parity, and exact-match ledger gaps", () => {
  const descriptor: PortDescriptor = {
    ...DIRECT_RETRIEVAL_DESCRIPTOR,
    supports: ["lexical", "vector", "hybrid", DOCUMENT_SCOPE_CAPABILITY],
  };

  function makeScopedPort() {
    const tmp = temporaryPortContext(descriptor);
    const engine = new ReferenceRetrievalPort(tmp.ctx, descriptor);
    bindLocalSourcePort(engine, { store_id: "local:test.lane2-parity" });
    return { tmp, engine };
  }

  test("filterCurrentSemanticNominations matches currentSemanticNomination and retrievalDomainCurrent detects drift", async () => {
    const f = await serveFixture({ held: false });
    try {
      const ctx = f.agent("reader-private");
      const domain = collectRetrievalDomain(ctx, { scope: "all", ceiling: "private", limit: 20 }, { canon: 600 });
      expect(domain.unavailable).toBe(false);
      expect(domain.documents.length).toBeGreaterThan(0);
      expect(retrievalDomainCurrent(ctx, domain)).toBe(true);

      const index = loadCanon(ctx, { read_only: true });
      const candidateIds = [
        ...domain.documents.map((doc) => doc.doc_id),
        "page:nonexistent",
        "event:01AAAAAAAAAAAAAAAAAAAAAAAA",
      ];
      const batched = filterCurrentSemanticNominations(ctx, index, domain, candidateIds);
      for (const id of candidateIds) {
        expect(batched.has(id)).toBe(currentSemanticNomination(ctx, index, domain, id));
      }

      // Mutating a single metadata field on a cloned domain must fail retrievalDomainCurrent.
      const tamperedDocs: RetrievalDocumentScope[] = domain.documents.map((d, i) =>
        i === 0 ? { ...d, metadata: { ...d.metadata, subjects: [...d.metadata.subjects, "person:forged"] } } : d,
      );
      expect(retrievalDomainCurrent(ctx, { ...domain, documents: tamperedDocs })).toBe(false);

      // Revising a page on disk invalidates both filterCurrentSemanticNominations and retrievalDomainCurrent.
      await recordedPage(
        f.db,
        f.vaultPath,
        "entities/person-ada.md",
        {
          sources: [f.events.public!],
          id: "person:ada",
          title: "Ada",
          type: "person",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        "Ada updated her kettle schedule.",
      );
      const refreshedIndex = loadCanon({ ...ctx, requestCanon: new Map() }, { read_only: true });
      expect(filterCurrentSemanticNominations(ctx, refreshedIndex, domain, ["page:person:ada"]).has("page:person:ada")).toBe(false);
      expect(currentSemanticNomination(ctx, refreshedIndex, domain, "page:person:ada")).toBe(false);
      expect(retrievalDomainCurrent(ctx, domain)).toBe(false);
    } finally {
      f.dispose();
    }
  }, 30_000);

  test("exact-match ledger search preserves retrieval-domain-partial vs clean full_text gap contract", async () => {
    const f = await serveFixture({ held: false });
    const { tmp, engine } = makeScopedPort();
    try {
      const longEvent = accept(f.db, {
        schema: "kizuki.event/v1",
        connector_id: "fixture",
        source_record_id: "exact-long-needle",
        kind: "message",
        occurred_at: "2026-03-02T10:00:00Z",
        observed_at: "2026-03-02T10:00:00Z",
        text: `EXACT_LEDGER_NEEDLE_4242 ${"the calibration note 123 with context. ".repeat(25)}`,
        subjects: [{ subject_id: "person:ada", role: "from" }],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [],
        metadata: {},
      });
      expect(longEvent.status).toBe("stored");
      rebuildDerived(f.db, f.vaultPath);

      engine.search = async () => ({ hits: [], degraded: [], timings_ms: {}, space: null });
      const ctx = { ...f.agent("reader-private"), retrieval: engine };

      // Without full_text, the >600 char event makes the scoped retrieval domain partial.
      const excerptRes = await serveSearch(
        ctx,
        { query: "EXACT_LEDGER_NEEDLE_4242", scope: "ledger", limit: 5, full_text: false },
        ENVELOPE_V2_SCHEMA,
      );
      expect(excerptRes.quoted.some((q) => q.text.includes("EXACT_LEDGER_NEEDLE_4242"))).toBe(true);
      expect(excerptRes.data?.gaps).toContain("retrieval_unavailable");

      // With full_text: true (no redactions/overflow), the domain is complete and gaps is empty.
      const fullRes = await serveSearch(
        ctx,
        { query: "EXACT_LEDGER_NEEDLE_4242", scope: "ledger", limit: 5, full_text: true },
        ENVELOPE_V2_SCHEMA,
      );
      expect(fullRes.quoted.some((q) => q.text.includes("EXACT_LEDGER_NEEDLE_4242"))).toBe(true);
      expect(fullRes.data?.gaps).toEqual([]);
    } finally {
      await engine.close();
      tmp.cleanup();
      f.dispose();
    }
  }, 30_000);
});
