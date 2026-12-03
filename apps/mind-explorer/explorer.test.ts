import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendOwnerObservation, writeWorldModelPersonCard } from "./people-intel.ts";
import { createExplorerApp } from "./server.ts";
import { seedSyntheticVaultDb } from "./test-vault-fixture.ts";

describe("Kizuki Mind Explorer portable server smoke suite", () => {
  let tmpVault = "";
  let app: ReturnType<typeof createExplorerApp> | null = null;
  let server: ReturnType<ReturnType<typeof createExplorerApp>["start"]> | null = null;
  let baseUrl = "";

  beforeAll(() => {
    tmpVault = mkdtempSync(join(tmpdir(), "kizuki-mind-explorer-"));
    mkdirSync(join(tmpVault, ".kizuki", "bridges"), { recursive: true });
    mkdirSync(join(tmpVault, "notes"), { recursive: true });
    mkdirSync(join(tmpVault, "world", "people"), { recursive: true });

    const dbPath = join(tmpVault, ".kizuki", "kizuki.db");
    seedSyntheticVaultDb(dbPath);

    writeFileSync(
      join(tmpVault, "owner-anchors.md"),
      [
        "# Owner Anchors",
        "",
        "- **Atlas**: Local-first knowledge workflow and architecture benchmark.",
        "- **Kizuki**: Personal memory vault and workbench.",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(tmpVault, "notes", "atlas-roadmap.md"),
      [
        "---",
        'title: "Atlas Roadmap"',
        'tags: ["atlas", "architecture"]',
        "---",
        "# Atlas Roadmap",
        "",
        "Atlas coordinates local indexing, verifiable search, and fast loopback APIs.",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(tmpVault, "world", "people", "alex-rivera.md"),
      [
        "---",
        'title: "Alex Rivera"',
        'canonical_name: "Alex Rivera"',
        'schema_version: "person-card-v2"',
        'relationship_state: "active"',
        'org: "Atlas Labs"',
        "---",
        "# Alex Rivera",
        "",
        "> **Canonical read:** Engineering partner collaborating on Atlas indexing.",
      ].join("\n"),
      "utf8",
    );

    app = createExplorerApp({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(import.meta.dir, "public"),
      vaultConfig: {
        vaultPath: tmpVault,
        dbPath,
        bridgesDir: join(tmpVault, ".kizuki", "bridges"),
        antigravityJsonlPath: join(tmpVault, ".kizuki", "evidence.jsonl"),
        lifeosPeopleDir: null,
        relationshipsDir: null,
      },
      agentBoardConfig: {
        dbPath: join(tmpVault, ".kizuki", "agent-board.db"),
      },
    });
    server = app.start(0);
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    try {
      server?.stop(true);
    } catch {
      // ignore
    }
    try {
      app?.close();
    } catch {
      // ignore
    }
    if (tmpVault) {
      rmSync(tmpVault, { recursive: true, force: true });
    }
  });

  test("GET / serves HTML shell on ephemeral loopback port", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    const ct = res.headers.get("content-type") || "";
    expect(ct).toContain("text/html");
    const html = await res.text();
    expect(html.toLowerCase()).toContain("<!doctype html>");
    expect(html).toContain("Kizuki");
  });

  test("GET /api/health returns 200 JSON", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toBeTruthy();
    expect(typeof body).toBe("object");
  });

  test("GET /api/today returns 200 JSON from synthetic vault", async () => {
    const res = await fetch(`${baseUrl}/api/today`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toBeTruthy();
    expect(typeof body).toBe("object");
  });

  test("GET /api/box/ai-live returns 200 JSON", async () => {
    const res = await fetch(`${baseUrl}/api/box/ai-live`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toBeTruthy();
    expect(typeof body).toBe("object");
  });

  test("GET /api/search?q=atlas returns 200 and finds synthetic Atlas document", async () => {
    const res = await fetch(`${baseUrl}/api/search?q=atlas`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toBeTruthy();
    const serialized = JSON.stringify(body).toLowerCase();
    expect(serialized).toContain("atlas");
  });

  test("POST /api/docs/save with cross-origin text/plain returns 403 and does not write owner-notes.md", async () => {
    const notesPath = join(tmpVault, "owner-notes.md");
    rmSync(notesPath, { force: true });
    const res = await app!.fetch(
      new Request(`${baseUrl}/api/docs/save`, {
        method: "POST",
        headers: {
          Origin: "https://attacker.example",
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ path: "owner-notes.md", content: "# Pwned\n" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(existsSync(notesPath)).toBe(false);
  });

  test("POST /api/docs/save with Sec-Fetch-Site: cross-site returns 403", async () => {
    const notesPath = join(tmpVault, "owner-notes.md");
    rmSync(notesPath, { force: true });
    const res = await app!.fetch(
      new Request(`${baseUrl}/api/docs/save`, {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: "owner-notes.md", content: "# Cross-site\n" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(existsSync(notesPath)).toBe(false);
  });

  test("POST /api/docs/save with text/plain (no Origin) returns 415 and does not write owner-notes.md", async () => {
    const notesPath = join(tmpVault, "owner-notes.md");
    rmSync(notesPath, { force: true });
    const res = await app!.fetch(
      new Request(`${baseUrl}/api/docs/save`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ path: "owner-notes.md", content: "# Text plain\n" }),
      }),
    );
    expect(res.status).toBe(415);
    expect(existsSync(notesPath)).toBe(false);
  });

  test("Dynamic route module POST /api/ontology/compile with cross-origin Origin returns 403 before dispatch", async () => {
    const res = await app!.fetch(
      new Request(`${baseUrl}/api/ontology/compile`, {
        method: "POST",
        headers: {
          Origin: "https://attacker.example",
          "X-Kizuki-Request": "1",
        },
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect((body.error || "").toLowerCase()).toContain("cross-origin");
  });

  test("Same-origin POST /api/docs/save with application/json writes owner-notes.md", async () => {
    const notesPath = join(tmpVault, "owner-notes.md");
    rmSync(notesPath, { force: true });
    const res = await app!.fetch(
      new Request(`${baseUrl}/api/docs/save`, {
        method: "POST",
        headers: {
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
          "X-Kizuki-Request": "1",
        },
        body: JSON.stringify({ path: "owner-notes.md", content: "# Owner Notes\n\nVerified same-origin save.\n" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(existsSync(notesPath)).toBe(true);
    expect(readFileSync(notesPath, "utf8")).toContain("Verified same-origin save.");
  });

  test("POST /api/docs/save targeting canonical world/people/alex-rivera.md returns 403 and leaves file unchanged", async () => {
    const canonPath = join(tmpVault, "world", "people", "alex-rivera.md");
    const before = readFileSync(canonPath, "utf8");
    const res = await app!.fetch(
      new Request(`${baseUrl}/api/docs/save`, {
        method: "POST",
        headers: {
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
          "X-Kizuki-Request": "1",
        },
        body: JSON.stringify({
          path: "world/people/alex-rivera.md",
          content: "# Overwritten canonical card\n",
        }),
      }),
    );
    expect(res.status).toBe(403);
    expect(readFileSync(canonPath, "utf8")).toBe(before);
  });

  test("writeWorldModelPersonCard and appendOwnerObservation write strictly to .kizuki/drafts/people/ with status draft", async () => {
    const canonPath = join(tmpVault, "world", "people", "alex-rivera.md");
    const canonBefore = readFileSync(canonPath, "utf8");

    const written = await writeWorldModelPersonCard(
      tmpVault,
      "alex-rivera",
      [
        "---",
        'title: "Alex Rivera"',
        'status: "canonical"',
        "---",
        "# Alex Rivera",
        "",
        "## Current read",
        "- Engineering partner leading Atlas indexing work.",
      ].join("\n"),
    );

    expect(written.card_path).toBe(".kizuki/drafts/people/alex-rivera.md");
    expect(written.draft).toBe(true);
    expect(written.target_canon_path).toBe("world/people/alex-rivera.md");
    expect(written.content).toContain('status: "draft"');
    expect(written.content).not.toContain('status: "canonical"');
    expect(written.content).toContain('target_canon_path: "world/people/alex-rivera.md"');
    expect(written.content).toContain('promotion_via: "kizuki-receipted-writer"');

    const draftPath = join(tmpVault, ".kizuki", "drafts", "people", "alex-rivera.md");
    expect(existsSync(draftPath)).toBe(true);
    expect(readFileSync(draftPath, "utf8")).toContain('status: "draft"');
    expect(readFileSync(canonPath, "utf8")).toBe(canonBefore);

    const noted = await appendOwnerObservation(tmpVault, "alex-rivera", "Alex Rivera", canonBefore, {
      kind: "insight",
      text: "Prefers falsifiable benchmark receipts before architectural rewrites.",
    });
    expect(noted.card_path).toBe(".kizuki/drafts/people/alex-rivera.md");
    expect(noted.draft).toBe(true);
    expect(noted.target_canon_path).toBe("world/people/alex-rivera.md");
    expect(readFileSync(draftPath, "utf8")).toContain("Prefers falsifiable benchmark receipts");
    expect(readFileSync(draftPath, "utf8")).toContain('status: "draft"');
    expect(readFileSync(canonPath, "utf8")).toBe(canonBefore);
  });

  test("GET /api/memt and POST /api/interact surface live engram traces, questions, briefing, and actions", async () => {
    const cliEntry = join(import.meta.dir, "..", "..", "packages", "cli", "src", "main.ts");
    const engramVault = mkdtempSync(join(tmpdir(), "kizuki-explorer-engram-"));
    let engramApp: ReturnType<typeof createExplorerApp> | null = null;
    try {
      const initProc = Bun.spawnSync(["bun", cliEntry, "init", engramVault, "--no-default", "--no-service"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(initProc.exitCode).toBe(0);

      engramApp = createExplorerApp({
        hostname: "127.0.0.1",
        port: 0,
        publicDir: join(import.meta.dir, "public"),
        vaultConfig: {
          vaultPath: engramVault,
          dbPath: join(engramVault, ".kizuki", "kizuki.db"),
          kizukiBin: cliEntry,
          bridgesDir: join(engramVault, ".kizuki", "bridges"),
          antigravityJsonlPath: join(engramVault, ".kizuki", "evidence.jsonl"),
          lifeosPeopleDir: null,
          relationshipsDir: null,
        },
        agentBoardConfig: {
          dbPath: join(engramVault, ".kizuki", "agent-board.db"),
        },
      });

      const postInteract = (body: Record<string, unknown>) =>
        engramApp!.fetch(
          new Request("http://127.0.0.1:8797/api/interact", {
            method: "POST",
            headers: {
              Origin: "http://127.0.0.1:8797",
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/json",
              "X-Kizuki-Request": "1",
            },
            body: JSON.stringify(body),
          }),
        );

      const addedRes = await postInteract({
        mode: "memt",
        input: "Check socket ownership before restart",
        domain: "ops",
        condition: "When restarting a loopback daemon",
        recommendation: "Wait for the socket to release before rebinding",
        verification: "lsof confirms zero listeners",
      });
      expect(addedRes.status).toBe(200);

      const memtRes = await engramApp.fetch(new Request("http://127.0.0.1:8797/api/memt"));
      expect(memtRes.status).toBe(200);
      const memt = (await memtRes.json()) as {
        status: { engrams?: { active: number; standing: number } };
        experiences: Array<{ id: string; trace?: { state: string; standing: boolean; useCount: number } }>;
        questions?: unknown[];
        briefing?: { text: string } | null;
      };
      expect(memt.status.engrams?.active).toBe(1);
      expect(memt.experiences.length).toBe(1);
      expect(memt.experiences[0]?.trace?.state).toBe("active");
      expect(Array.isArray(memt.questions)).toBe(true);
      expect(memt.briefing?.text).toContain("Engrams");

      const id = memt.experiences[0]!.id;
      const pinRes = await postInteract({ mode: "memt", input: "", engramAction: "standing", id, standing: true });
      expect(pinRes.status).toBe(200);

      const useRes = await postInteract({ mode: "memt", input: "", engramAction: "used", id, session: "explorer-test" });
      expect(useRes.status).toBe(200);
      const useBody = (await useRes.json()) as { summary?: string };
      expect(useBody.summary).toContain("Recorded use");

      const repeatUseRes = await postInteract({ mode: "memt", input: "", engramAction: "used", id, session: "explorer-test" });
      expect(repeatUseRes.status).toBe(200);
      const repeatUseBody = (await repeatUseRes.json()) as { summary?: string };
      expect(repeatUseBody.summary).toContain("Already recorded use");

      const dreamRes = await postInteract({ mode: "memt", input: "", engramAction: "dream" });
      expect(dreamRes.status).toBe(200);

      const afterRes = await engramApp.fetch(new Request("http://127.0.0.1:8797/api/memt"));
      const after = (await afterRes.json()) as typeof memt;
      expect(after.status.engrams?.standing).toBe(1);
      expect(after.experiences[0]?.trace?.standing).toBe(true);
      expect(after.experiences[0]?.trace?.useCount).toBe(1);

      const badIdRes = await postInteract({ mode: "memt", input: "", engramAction: "standing", id: "--bad", standing: true });
      expect(badIdRes.status).toBe(400);

      const unknownActRes = await postInteract({ mode: "memt", input: "", engramAction: "bogus" });
      expect(unknownActRes.status).toBe(400);

      const nonStringIdRes = await postInteract({ mode: "memt", input: "", engramAction: "used", id: 12345 });
      expect(nonStringIdRes.status).toBe(400);

      const bothAnswerRes = await postInteract({ mode: "memt", input: "", engramAction: "answer", id, verdict: "still_true", answer: "lesson text here" });
      expect(bothAnswerRes.status).toBe(400);

      const dryDreamRes = await postInteract({ mode: "memt", input: "", engramAction: "dream", dryRun: true });
      expect(dryDreamRes.status).toBe(200);
      const dryDreamBody = (await dryDreamRes.json()) as { dryRun?: boolean; action?: string };
      expect(dryDreamBody.dryRun).toBe(true);
      expect(dryDreamBody.action).toBe("engram_dream");

      // Seed an open lesson question and verify end-to-end lesson distillation via engramAction=answer.
      const qId = "q_explorer_lesson_1";
      const regDb = new Database(join(engramVault, ".kizuki", "memt", "registry.sqlite"));
      try {
        regDb
          .query(
            `INSERT INTO engram_questions (id, experience_id, kind, status, asked_at, surfaced_count)
             VALUES (?, ?, 'lesson', 'open', '2026-10-01T00:00:00Z', 0)`,
          )
          .run(qId, id);
      } finally {
        regDb.close();
      }
      const answerRes = await postInteract({
        mode: "memt",
        input: "",
        engramAction: "answer",
        id: qId,
        session: "explorer-test-answer",
        answer: "Always confirm port release before restarting loopback services.",
      });
      expect(answerRes.status).toBe(200);
      const answerBody = (await answerRes.json()) as { action?: string; ok?: boolean };
      expect(answerBody.ok).toBe(true);
      expect(answerBody.action).toBe("engram_answer");
    } finally {
      try {
        engramApp?.close();
      } catch {
        // ignore
      }
      rmSync(engramVault, { recursive: true, force: true });
    }
  }, 30_000);
});
