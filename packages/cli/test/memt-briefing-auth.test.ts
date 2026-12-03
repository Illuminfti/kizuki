import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OWNER,
  OWNER_AGENT_GRANT,
  accept,
  addAgent,
  authenticate,
  dispatchServeTool,
  initAgents,
  initVault,
  registerConnection,
  revokeSourceGrant,
  serveContextPacket,
  setGrant,
  setSourceGrant,
} from "@kizuki/core";
import { openLedger } from "@kizuki/core/testing";
import { createMemtEngine } from "@kizuki/memt";
import { memtBriefingPort } from "../src/memt-briefing";

setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function storeEvent(
  db: ReturnType<typeof openLedger>,
  fields: {
    connector_id: string;
    source_record_id: string;
    kind: "note" | "message";
    occurred_at: string;
    subject_id: string;
    text: string;
  },
): string {
  const res = accept(db, {
    schema: "kizuki.event/v1",
    connector_id: fields.connector_id,
    source_record_id: fields.source_record_id,
    kind: fields.kind,
    occurred_at: fields.occurred_at,
    observed_at: fields.occurred_at,
    sensitivity_hint: "public",
    subjects: [{ subject_id: fields.subject_id, role: "from" }],
    text: fields.text,
    deleted: false,
    attachments: [],
    metadata: {},
  });
  if (res.status !== "stored") throw new Error("fixture event was not stored");
  return res.event.event_id;
}

describe("memtBriefingPort live evidence authorization", () => {
  test("withholds purged, revoked-source, ungrounded-under-restricted-grant, and out-of-scope engrams", async () => {
    const root = mkdtempSync(join(tmpdir(), "kizuki-brief-auth-"));
    dirs.push(root);
    const vaultPath = join(root, "vault");
    initVault(vaultPath);
    const db = openLedger(join(vaultPath, ".kizuki", "kizuki.db"));
    try {
      initAgents(db);
      const token = addAgent(db, "scoped-reader", {
        ...OWNER_AGENT_GRANT,
        ceiling: "personal",
        tools: ["search", "context_packet"],
        subjects: [],
        types: [],
      }).token;

      const okEventId = storeEvent(db, {
        connector_id: "kizuki.notes",
        source_record_id: "ok-1",
        kind: "note",
        occurred_at: "2026-09-10T10:00:00Z",
        subject_id: "project:alpha",
        text: "Alpha release procedure evidence",
      });
      const otherEventId = storeEvent(db, {
        connector_id: "kizuki.notes",
        source_record_id: "other-1",
        kind: "message",
        occurred_at: "2026-09-10T11:00:00Z",
        subject_id: "project:beta",
        text: "Beta private chat evidence",
      });
      const revokedEventId = storeEvent(db, {
        connector_id: "kizuki.revoked",
        source_record_id: "rev-1",
        kind: "note",
        occurred_at: "2026-09-10T12:00:00Z",
        subject_id: "project:alpha",
        text: "Revoked source evidence",
      });

      // Enroll an active source for ok/other events and a second source that gets revoked.
      const activeSourceKey = "01HZY000000000000000000000";
      registerConnection(db, "kizuki.notes", activeSourceKey);
      const activeGrant = setSourceGrant(db, {
        source_key: activeSourceKey,
        expected_revision: 0,
        operation_id: "op_grant_active",
        policy: {
          purposes: ["capture", "recall", "session"],
          allowed_fields: ["text", "subjects", "attachments", "metadata"],
          retention: "persistent_owned_until_revoked",
          egress: "local_only",
          sensitivity_floor: "public",
        },
      });
      for (const evId of [okEventId, otherEventId]) {
        db.query(
          `INSERT INTO source_event_bindings (event_id, source_key, grant_revision, policy_digest)
           VALUES (?, ?, ?, ?)`,
        ).run(evId, activeSourceKey, activeGrant.revision, activeGrant.policy_digest);
      }

      const revokedSourceKey = "01HZY000000000000000000001";
      registerConnection(db, "kizuki.revoked", revokedSourceKey);
      const grantReceipt = setSourceGrant(db, {
        source_key: revokedSourceKey,
        expected_revision: 0,
        operation_id: "op_grant_rev",
        policy: {
          purposes: ["capture", "recall", "session"],
          allowed_fields: ["text", "subjects", "attachments", "metadata"],
          retention: "persistent_owned_until_revoked",
          egress: "local_only",
          sensitivity_floor: "public",
        },
      });
      db.query(
        `INSERT INTO source_event_bindings (event_id, source_key, grant_revision, policy_digest)
         VALUES (?, ?, ?, ?)`,
      ).run(revokedEventId, revokedSourceKey, grantReceipt.revision, grantReceipt.policy_digest);
      revokeSourceGrant(db, {
        source_key: revokedSourceKey,
        expected_revision: grantReceipt.revision,
        operation_id: "op_revoke_rev",
      });

      // Record one purged event in event_purges.
      db.query(
        `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
         VALUES ('rcpt_p1', 'ev_purged_1', 'kizuki.notes', 'owner_erasure', '2026-09-10T13:00:00Z')`,
      ).run();

      const engine = createMemtEngine(vaultPath, { env: {} });
      try {
        const mk = (fields: { condition: string; recommendation: string; citations?: string[] }) => {
          const rec = engine.experiences.recordExperience({
            domain: "ops",
            scope_key: "release",
            sensitivity: "public",
            outcome: "verified",
            confidence: 0.9,
            ...fields,
          }).experience.id;
          engine.experiences.setStanding(rec, true);
          return rec;
        };
        mk({
          condition: "alpha release note",
          recommendation: "use alpha deployment checklist",
          citations: [`event:${okEventId}`],
        });
        mk({
          condition: "beta chat rule",
          recommendation: "do not disclose beta rule",
          citations: [`event:${otherEventId}`],
        });
        mk({
          condition: "revoked source rule",
          recommendation: "do not disclose revoked source rule",
          citations: [`event:${revokedEventId}`],
        });
        mk({
          condition: "purged event rule",
          recommendation: "do not disclose purged event rule",
          citations: ["event:ev_purged_1"],
        });
        mk({
          condition: "ungrounded rule",
          recommendation: "ungrounded general operating rule",
        });
      } finally {
        await engine.close();
      }

      const memtBriefing = memtBriefingPort({});

      // 1. Empty subjects + types grant sees ZERO engrams.
      const pEmpty = authenticate(db, token)!;
      const emptyEnv = await dispatchServeTool(
        { db, vaultPath, principal: pEmpty, memtBriefing },
        "context_packet",
        { purpose: "session", budget_tokens: 1500 },
        { response_contract: "kizuki.envelope/v2" },
      );
      const emptyMd = (emptyEnv.data as { result: { status: string; data?: { packetMd: string } } }).result.data?.packetMd ?? "";
      expect(emptyMd).not.toContain("## Engrams");
      expect(emptyMd).not.toContain("use alpha deployment checklist");
      expect(emptyMd).not.toContain("ungrounded general operating rule");

      // 2. Scoped agent limited to project:alpha + note sees ONLY alpha (not beta, revoked, purged, or ungrounded).
      setGrant(db, "scoped-reader", {
        ceiling: "personal",
        tools: ["search", "context_packet"],
        subjects: ["project:alpha"],
        types: ["note"],
      });
      const pScoped = authenticate(db, token)!;
      const scopedEnv = await dispatchServeTool(
        { db, vaultPath, principal: pScoped, memtBriefing },
        "context_packet",
        { purpose: "session", budget_tokens: 1500 },
        { response_contract: "kizuki.envelope/v2" },
      );
      const scopedMd = (scopedEnv.data as { result: { status: string; data?: { packetMd: string } } }).result.data?.packetMd ?? "";
      expect(scopedMd).toContain("use alpha deployment checklist");
      expect(scopedMd).not.toContain("do not disclose beta rule");
      expect(scopedMd).not.toContain("do not disclose revoked source rule");
      expect(scopedMd).not.toContain("do not disclose purged event rule");
      expect(scopedMd).not.toContain("ungrounded general operating rule");

      // 3. Owner sees alpha, beta, and ungrounded, but STILL never sees purged or revoked-source engrams.
      const ownerEnv = await serveContextPacket(
        { db, vaultPath, principal: OWNER, memtBriefing },
        { purpose: "session", budget_tokens: 1500 },
      );
      const ownerMd = ownerEnv.data?.packet_md ?? "";
      expect(ownerMd).toContain("use alpha deployment checklist");
      expect(ownerMd).toContain("do not disclose beta rule");
      expect(ownerMd).toContain("ungrounded general operating rule");
      expect(ownerMd).not.toContain("do not disclose purged event rule");
      expect(ownerMd).not.toContain("do not disclose revoked source rule");
    } finally {
      db.close();
    }
  });
});
