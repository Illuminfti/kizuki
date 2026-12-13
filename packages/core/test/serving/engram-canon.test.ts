import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { OWNER } from "../../src/agents";
import { openLedger } from "../../src/ledger/db";
import { collectCanonSummaries, createEngramEvidenceAuthorizer } from "../../src/serving/engram-auth";
import { seedLivePages } from "../helpers/bulk-pages";
import { tempVault } from "../helpers/vault";

test("held summaries do not consume the 64 slots, and a still-live event cannot validate a changed image", () => {
  const vault = tempVault();
  const db = openLedger(":memory:");
  try {
    const pages = seedLivePages(db, vault.path, 67);
    const hold = db.query("INSERT INTO canon_holds(page_path, proposal_id, reason, held_at) VALUES (?, ?, ?, ?)");
    for (const [i,p] of pages.slice(0,65).entries()) hold.run(p.relPath, "hold-" + i, "test", "2026-03-16T00:00:00Z");
    const ctx = { vaultPath: vault.path, db, principal: OWNER };
    expect(collectCanonSummaries(ctx, "public").summaries).toHaveLength(0);
    const input = collectCanonSummaries(ctx, "personal");
    expect(input.summaries).toHaveLength(2);
    expect(input.summaries.join(" ")).toContain("Bulk page 66.");
    expect(input.sourceIds).toContain("event:" + pages[66]!.sourceId);
    expect(input.sourceIds.filter(x => x.startsWith("canon-image-v1:"))).toHaveLength(2);
    const allowed = () => createEngramEvidenceAuthorizer(ctx)({ citations: input.sourceIds });
    expect(allowed()).toBeTrue();
    appendFileSync(join(vault.path,pages[66]!.relPath), "\nSuperseded.\n");
    expect(createEngramEvidenceAuthorizer(ctx)({ citations: ["event:" + pages[66]!.sourceId] })).toBeTrue();
    expect(allowed()).toBeFalse();
    expect(collectCanonSummaries(ctx, "personal").summaries).toHaveLength(1);
  } finally { db.close(); vault.dispose(); }
});
