import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  ONTOLOGY_SCHEMA_VERSION, checkAnswerable, compileOntologyFromVault, dedupeStrings, defaultOntologyDbPath,
  exportOssieJson, exportOssieModel, exportOssieYaml, findJoinPath, importOssieModel, normalizeTermKey,
  openOntologyStore, retrieveOntology,
  type OntologyRetrievePurpose, type OntologyStatus, type OntologyStore, type OntologyTerm,
} from "@kizuki/ontology";
import { UsageError, parseArguments } from "../args";
import { withReadVault } from "../context";
import { clean, errorText, jsonEnvelope } from "../output";
import type { CliIo, Command, CommandHelpSchema } from "./index";

const RETRIEVE_PURPOSES = ["information", "relations", "metrics", "all"] as const;
const EXPORT_FORMATS = ["ossie-yaml", "json"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const NOT_COMPILED_HINT = "ontology not compiled yet; run: kizuki ontology compile";

function parseIntegerOption(raw: string | undefined, fallback: number, min: number, max: number, flag: string): number {
  if (raw === undefined) return fallback;
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < min || value > max) throw new UsageError(`invalid ${flag} (expected ${min}..${max})`);
  return value;
}

function parseEnumOption<T extends string>(raw: string | undefined, allowed: readonly T[], fallback: T, flag: string): T {
  if (raw === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) throw new UsageError(`invalid ${flag} (expected ${allowed.join("|")})`);
  return raw as T;
}

/** Strictly read-only status inspection; never creates `ontology.sqlite` or WAL/SHM files. */
function readOntologyStatusReadOnly(dbPath: string): { compiled: boolean; status: OntologyStatus } {
  if (!existsSync(dbPath)) {
    return {
      compiled: false,
      status: {
        dbPath, termCount: 0, certifiedTermCount: 0, draftTermCount: 0, familyCount: 0, relationCount: 0,
        defaultJoinCount: 0, metricCount: 0, certifiedMetricCount: 0, certificationReceiptCount: 0,
        lastCompiledAt: null, schemaVersion: ONTOLOGY_SCHEMA_VERSION,
      },
    };
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const countOf = (table: string, where = ""): number =>
      tables.has(table) ? (db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}${where ? ` WHERE ${where}` : ""}`).get()?.count ?? 0) : 0;
    const metaOf = (key: string): string | null =>
      tables.has("ontology_meta") ? (db.query<{ value: string }, [string]>("SELECT value FROM ontology_meta WHERE key = ?").get(key)?.value ?? null) : null;

    const termCount = countOf("ontology_terms"), certifiedTermCount = countOf("ontology_terms", "certification = 'certified'");
    const metricCount = countOf("ontology_metrics"), lastCompiledAt = metaOf("last_compiled_at");
    return {
      compiled: lastCompiledAt !== null || termCount > 0 || metricCount > 0,
      status: {
        dbPath, termCount, certifiedTermCount, draftTermCount: termCount - certifiedTermCount,
        familyCount: countOf("ontology_term_families"),
        relationCount: countOf("ontology_relations"), defaultJoinCount: countOf("ontology_relations", "is_default_join = 1"),
        metricCount, certifiedMetricCount: countOf("ontology_metrics", "certification = 'certified'"),
        certificationReceiptCount: countOf("ontology_certifications"),
        lastCompiledAt, schemaVersion: metaOf("schema_version") ?? ONTOLOGY_SCHEMA_VERSION,
      },
    };
  } finally {
    db.close();
  }
}

function resolveTerm(store: OntologyStore, idOrName: string): OntologyTerm | null {
  const trimmed = idOrName.trim();
  if (trimmed.length === 0) return null;
  const scope = { sensitivityCeiling: "private" as const };
  const direct = store.getTerm(trimmed, scope) ?? store.getTermByKey(trimmed, scope);
  if (direct !== null) return direct;
  const lower = trimmed.toLowerCase(), norm = normalizeTermKey(trimmed);
  return store.listTerms(scope).find((t) =>
    t.canonicalName.toLowerCase() === lower || t.synonyms.some((s) => s.toLowerCase() === lower || normalizeTermKey(s) === norm),
  ) ?? null;
}

function emitError(io: CliIo, asJson: boolean, data: Record<string, unknown>, code: string, message: string, textMessage = `error: ${clean(message)}`): number {
  if (asJson) io.out(jsonEnvelope("ontology", "error", { ...data, error: code }, { error: { code, message } }));
  else io.err(textMessage);
  return 1;
}

function withStore<T>(dbPath: string, fn: (store: OntologyStore) => T): T {
  const store = openOntologyStore(dbPath);
  try { return fn(store); } finally { store.close(); }
}

export const ONTOLOGY_SCHEMA = {
  options: ["--purpose", "--max-chars", "--limit", "--max-hops", "--description", "--synonym", "--name", "--domain", "--kind", "--format", "--out", "--file"],
  flags: ["--json", "--replace"],
  defaults: { "--purpose": "all", "--max-chars": "4000", "--limit": "20", "--max-hops": "6", "--format": "ossie-yaml" },
  bounds: { "--purpose": "information|relations|metrics|all", "--max-chars": "64..32000", "--limit": "1..100", "--max-hops": "1..12", "--format": "ossie-yaml|json" },
} as const satisfies CommandHelpSchema;

export const ontologyCommand: Command = {
  name: "ontology",
  usage: "ontology <status|compile|search|term|path|check|certify|export|import> [options] [--json]",
  summary: "compile, query, certify, check answerability, and export/import the local semantic ontology",
  schema: ONTOLOGY_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, { options: [...ONTOLOGY_SCHEMA.options], repeatableOptions: ["--synonym"], flags: [...ONTOLOGY_SCHEMA.flags] });
    const [subcommand, ...rest] = parsed.positionals;
    if (subcommand === undefined) throw new UsageError(this.usage);
    const asJson = parsed.flags.has("--json");
    const nonEmpty = (i: number): boolean => rest[i] !== undefined && rest[i]!.trim().length > 0;

    if (subcommand === "status") {
      if (rest.length !== 0) throw new UsageError("ontology status [--json]");
      return withReadVault(io, async (ctx) => {
        const { compiled, status } = readOntologyStatusReadOnly(defaultOntologyDbPath(ctx.vaultPath));
        if (asJson) io.out(jsonEnvelope("ontology", "ok", { subcommand: "status", compiled, ...status }));
        else {
          io.out(`compiled=${compiled ? "yes" : "no"} terms=${status.termCount} certified=${status.certifiedTermCount} draft=${status.draftTermCount} families=${status.familyCount}`);
          io.out(`relations=${status.relationCount} default_joins=${status.defaultJoinCount} metrics=${status.metricCount} certified_metrics=${status.certifiedMetricCount} receipts=${status.certificationReceiptCount}`);
          io.out(`last_compiled_at=${status.lastCompiledAt ?? "never"} schema_version=${status.schemaVersion}`);
        }
        return 0;
      }, { retrieval: "none" });
    }

    if (subcommand === "compile") {
      if (rest.length !== 0) throw new UsageError("ontology compile [--json]");
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        return withStore(dbPath, (store) => {
          const r = compileOntologyFromVault(ctx.db, store);
          if (asJson) io.out(jsonEnvelope("ontology", "ok", { subcommand: "compile", dbPath, ...r }));
          else {
            io.out(`compiled terms=${r.termsCompiled} created=${r.termsCreated} updated=${r.termsUpdated} preserved_certified=${r.preservedCertified}`);
            io.out(`families=${r.familiesDetected} relations=${r.relationsCompiled} default_joins=${r.defaultJoinsSelected} metrics=${r.metricsCompiled}`);
            io.out(`sources=${r.sourceTables.join(",") || "none"} compiled_at=${r.compiledAt}`);
          }
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "search") {
      if (rest.length !== 1 || !nonEmpty(0)) throw new UsageError("ontology search <query> [--purpose information|relations|metrics|all] [--max-chars N] [--limit N] [--json]");
      const query = rest[0]!;
      const purpose = parseEnumOption<OntologyRetrievePurpose>(parsed.options.get("--purpose"), RETRIEVE_PURPOSES, "all", "--purpose");
      const maxChars = parseIntegerOption(parsed.options.get("--max-chars"), 4000, 64, 32000, "--max-chars");
      const limit = parseIntegerOption(parsed.options.get("--limit"), 20, 1, 100, "--limit");
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        if (!existsSync(dbPath)) {
          const empty = { subcommand: "search", compiled: false, query, purpose, sensitivityCeiling: "private", terms: [], relations: [], joinPaths: [], metrics: [], rendered: "", truncated: false, totalChars: 0 };
          io.out(asJson ? jsonEnvelope("ontology", "ok", empty, { warnings: [NOT_COMPILED_HINT] }) : NOT_COMPILED_HINT);
          return 0;
        }
        return withStore(dbPath, (store) => {
          const result = retrieveOntology(store, query, { purpose, maxChars, limit, sensitivityCeiling: "private" });
          io.out(asJson ? jsonEnvelope("ontology", "ok", { subcommand: "search", compiled: true, ...result }) : result.rendered);
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "term") {
      if (rest.length !== 1 || !nonEmpty(0)) throw new UsageError("ontology term <id-or-name> [--json]");
      const target = rest[0]!;
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        if (!existsSync(dbPath)) return emitError(io, asJson, { subcommand: "term", query: target }, "not_found", "ontology not compiled", `error: ${NOT_COMPILED_HINT}`);
        return withStore(dbPath, (store) => {
          const term = resolveTerm(store, target);
          if (term === null) return emitError(io, asJson, { subcommand: "term", query: target }, "not_found", `term not found: ${target}`);
          const family = term.familyId !== null ? store.getTermFamily(term.familyId) : null;
          const relations = store.listRelations({ sensitivityCeiling: "private" }).filter((r) => r.sourceTermId === term.termId || r.targetTermId === term.termId);
          const metrics = store.listMetrics({ termId: term.termId, sensitivityCeiling: "private" });
          const certifications = store.listCertifications(term.termId);
          if (asJson) { io.out(jsonEnvelope("ontology", "ok", { subcommand: "term", term, family, relations, metrics, certifications })); return 0; }
          io.out(`term id=${clean(term.termId)} name=${clean(term.canonicalName)} key=${clean(term.normalizedKey)} kind=${clean(term.kind)} domain=${clean(term.domain)} sensitivity=${term.sensitivity} certification=${term.certification}`);
          if (term.certifiedBy !== null || term.certifiedAt !== null) io.out(`certified_by=${clean(term.certifiedBy ?? "")} certified_at=${clean(term.certifiedAt ?? "")}`);
          if (term.description.length > 0) io.out(`description=${clean(term.description)}`);
          if (term.synonyms.length > 0) io.out(`synonyms=${term.synonyms.map(clean).join(", ")}`);
          if (family !== null) io.out(`family id=${clean(family.familyId)} prefix=${clean(family.prefix)} domain=${clean(family.domain)} twins=${family.twinCount}`);
          if (term.attributes.length > 0) io.out(`attributes=${term.attributes.map((a) => clean(a.name)).join(", ")}`);
          for (const rel of relations) io.out(`relation ${clean(rel.sourceTermId)} --[${clean(rel.relationKind)}${rel.isDefaultJoin ? "*" : ""}]--> ${clean(rel.targetTermId)} ev=${rel.evidenceCount} conf=${rel.confidence.toFixed(2)}`);
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "path") {
      if (rest.length !== 2 || !nonEmpty(0) || !nonEmpty(1)) throw new UsageError("ontology path <from> <to> [--max-hops N] [--json]");
      const [fromArg, toArg] = [rest[0]!, rest[1]!];
      const maxHops = parseIntegerOption(parsed.options.get("--max-hops"), 6, 1, 12, "--max-hops");
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        if (!existsSync(dbPath)) return emitError(io, asJson, { subcommand: "path", from: fromArg, to: toArg }, "not_found", "ontology not compiled", `error: ${NOT_COMPILED_HINT}`);
        return withStore(dbPath, (store) => {
          const fromTerm = resolveTerm(store, fromArg), toTerm = resolveTerm(store, toArg);
          if (fromTerm === null || toTerm === null) {
            const missing = fromTerm === null ? fromArg : toArg;
            return emitError(io, asJson, { subcommand: "path", from: fromArg, to: toArg, missing }, "not_found", `term not found: ${missing}`);
          }
          const termMap = new Map(store.listTerms({ sensitivityCeiling: "private" }).map((t) => [t.termId, t]));
          const joinPath = findJoinPath(store.listRelations({ sensitivityCeiling: "private" }), fromTerm.termId, toTerm.termId, { sensitivityCeiling: "private", termMap, maxHops });
          if (asJson) io.out(jsonEnvelope("ontology", "ok", { subcommand: "path", from: fromTerm, to: toTerm, found: joinPath !== null, path: joinPath }));
          else io.out(joinPath === null
            ? `no join path found between ${clean(fromTerm.canonicalName)} and ${clean(toTerm.canonicalName)}`
            : `path hops=${joinPath.hops} evidence=${joinPath.totalEvidence} default_joins=${joinPath.allDefaultJoins ? "yes" : "no"}: ${clean(joinPath.pathString)}`);
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "check") {
      if (rest.length !== 1 || !nonEmpty(0)) throw new UsageError("ontology check <question> [--max-hops N] [--json]");
      const question = rest[0]!, maxJoinHops = parseIntegerOption(parsed.options.get("--max-hops"), 6, 1, 12, "--max-hops");
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        if (!existsSync(dbPath)) {
          const uncompiled = { subcommand: "check", compiled: false, question, sensitivityCeiling: "private", candidates: [], coverage: 0, verdict: "unanswerable", resolved: [], missing: [], joinPaths: [], suggestedMetrics: [], clarification: "Ontology has not been compiled yet; run `kizuki ontology compile` first." };
          io.out(asJson ? jsonEnvelope("ontology", "ok", uncompiled, { warnings: [NOT_COMPILED_HINT] }) : "verdict=unanswerable coverage=0.00 (ontology not compiled)");
          return 0;
        }
        return withStore(dbPath, (store) => {
          const report = checkAnswerable(store, question, { sensitivityCeiling: "private", maxJoinHops });
          if (asJson) { io.out(jsonEnvelope("ontology", "ok", { subcommand: "check", compiled: true, ...report })); return 0; }
          io.out(`verdict=${report.verdict} coverage=${report.coverage.toFixed(2)} resolved=${report.resolved.length} missing=${report.missing.length} join_paths=${report.joinPaths.length}`);
          if (report.resolved.length > 0) io.out(`resolved=${report.resolved.map((r) => `${clean(r.canonicalName)}(${r.matchedBy},${r.certification})`).join(", ")}`);
          if (report.missing.length > 0) io.out(`missing=${report.missing.map(clean).join(", ")}`);
          for (const jp of report.joinPaths) io.out(`join_path hops=${jp.hops} ev=${jp.totalEvidence}: ${clean(jp.pathString)}`);
          if (report.clarification !== null) io.out(`clarification=${clean(report.clarification)}`);
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "certify") {
      if (rest.length !== 1 || !nonEmpty(0)) throw new UsageError('ontology certify <term-id> [--description "..."] [--synonym "..."] [--name "..."] [--domain "..."] [--kind "..."] [--json]');
      const target = rest[0]!;
      const description = parsed.options.get("--description"), addedSynonyms = parsed.repeated.get("--synonym");
      const canonicalName = parsed.options.get("--name"), domain = parsed.options.get("--domain"), kind = parsed.options.get("--kind");
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        if (!existsSync(dbPath)) return emitError(io, asJson, { subcommand: "certify", target }, "not_found", "ontology not compiled", `error: ${NOT_COMPILED_HINT}`);
        return withStore(dbPath, (store) => {
          const existing = resolveTerm(store, target);
          if (existing === null) return emitError(io, asJson, { subcommand: "certify", target }, "not_found", `term not found: ${target}`);
          const mergedSynonyms = addedSynonyms !== undefined && addedSynonyms.length > 0 ? dedupeStrings([...existing.synonyms, ...addedSynonyms]) : undefined;
          const result = store.certifyTerm({
            termId: existing.termId, actor: "owner", certification: "certified",
            ...(canonicalName !== undefined ? { canonicalName } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(mergedSynonyms !== undefined ? { synonyms: mergedSynonyms } : {}),
            ...(domain !== undefined ? { domain } : {}),
            ...(kind !== undefined ? { kind } : {}),
          });
          io.out(asJson
            ? jsonEnvelope("ontology", "ok", { subcommand: "certify", term: result.term, receipt: result.receipt })
            : `certified term=${clean(result.term.termId)} name=${clean(result.term.canonicalName)} receipt=${clean(result.receipt.receiptId)}`);
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "export") {
      if (rest.length !== 0) throw new UsageError("ontology export [--format ossie-yaml|json] [--out FILE] [--json]");
      const format = parseEnumOption<ExportFormat>(parsed.options.get("--format"), EXPORT_FORMATS, "ossie-yaml", "--format");
      const outFile = parsed.options.get("--out");
      return withReadVault(io, async (ctx) => {
        const dbPath = defaultOntologyDbPath(ctx.vaultPath);
        if (!existsSync(dbPath)) return emitError(io, asJson, { subcommand: "export", format }, "not_compiled", "ontology not compiled", `error: ${NOT_COMPILED_HINT}`);
        return withStore(dbPath, (store) => {
          const opts = { sensitivityCeiling: "private" as const };
          const model = exportOssieModel(store, opts);
          const content = format === "json" ? exportOssieJson(store, opts) : exportOssieYaml(store, opts);
          if (outFile !== undefined) {
            const targetPath = resolve(outFile);
            mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
            writeFileSync(targetPath, content, { encoding: "utf8", mode: 0o600 });
            io.out(asJson
              ? jsonEnvelope("ontology", "ok", { subcommand: "export", format, out: targetPath, bytes: Buffer.byteLength(content, "utf8"), concepts: model.concepts.length, term_families: model.term_families.length, relationships: model.relationships.length, metrics: model.metrics.length })
              : `exported format=${format} out=${clean(targetPath)} concepts=${model.concepts.length} relationships=${model.relationships.length} metrics=${model.metrics.length}`);
            return 0;
          }
          io.out(asJson ? jsonEnvelope("ontology", "ok", { subcommand: "export", format, content, model }) : content.replace(/\n$/, ""));
          return 0;
        });
      }, { retrieval: "none" });
    }

    if (subcommand === "import") {
      if (rest.length !== 0) throw new UsageError("ontology import --file FILE [--replace] [--json]");
      const fileArg = parsed.options.get("--file");
      if (fileArg === undefined || fileArg.trim().length === 0) throw new UsageError("ontology import requires --file FILE");
      const replace = parsed.flags.has("--replace"), filePath = resolve(fileArg);
      return withReadVault(io, async (ctx) => {
        if (!existsSync(filePath)) return emitError(io, asJson, { subcommand: "import", file: filePath }, "file_not_found", `file not found: ${filePath}`);
        return withStore(defaultOntologyDbPath(ctx.vaultPath), (store) => {
          try {
            const r = importOssieModel(store, readFileSync(filePath, "utf8"), { preserveCertified: true, replace });
            io.out(asJson
              ? jsonEnvelope("ontology", "ok", { subcommand: "import", file: filePath, replace, ...r })
              : `imported concepts=${r.conceptsImported} families=${r.familiesImported} relationships=${r.relationshipsImported} metrics=${r.metricsImported} preserved_certified=${r.preservedCertified}`);
            return 0;
          } catch (error) {
            return emitError(io, asJson, { subcommand: "import", file: filePath }, "import_failed", errorText(error));
          }
        });
      }, { retrieval: "none" });
    }

    throw new UsageError(this.usage);
  },
};
