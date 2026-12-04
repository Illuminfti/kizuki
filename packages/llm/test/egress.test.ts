import { readFileSync } from "node:fs";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import {
  parseAllowlist,
  scanSourceText,
} from "../../../scripts/verify-network";

// These tests spawn real processes; bound them for a loaded host.
setDefaultTimeout(30_000);

describe("llm egress pin", () => {
  test("packages/llm has only its pinned fetch and Bun.serve call sites", () => {
    const tracked = Bun.spawnSync({
      cmd: ["git", "ls-files", "-z", "--", "packages/llm"],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(tracked.exitCode).toBe(0);
    const files = tracked.stdout
      .toString()
      .split("\0")
      .filter((file) => file.length > 0 && /\.[cm]?[jt]sx?$/.test(file));

    const findings = files.flatMap((file) =>
      scanSourceText(file, readFileSync(file, "utf8")).map((finding) => ({
        file,
        reason: finding.reason,
      })),
    );

    expect(findings).toEqual([
      {
        file: "packages/llm/src/chatgpt-subscription/oauth.ts",
        reason: "network API call: fetch",
      },
      {
        file: "packages/llm/src/chatgpt-subscription/responses-client.ts",
        reason: "network API call: fetch",
      },
      {
        file: "packages/llm/src/transport.ts",
        reason: "network API call: fetch",
      },
      {
        file: "packages/llm/test/chatgpt-subscription.test.ts",
        reason: "network API call: Bun.serve",
      },
      {
        file: "packages/llm/test/chatgpt-subscription.test.ts",
        reason: "network API call: fetch",
      },
      {
        file: "packages/llm/test/fake-endpoint.ts",
        reason: "network API call: Bun.serve",
      },
    ]);
  });

  test("the network allowlist names every pinned llm call site", () => {
    const entries = parseAllowlist(
      readFileSync("scripts/network-allowlist.txt", "utf8"),
    );
    const llm = entries.filter((entry) =>
      entry.path.startsWith("packages/llm/"),
    );
    expect(llm.map((entry) => entry.path).sort()).toEqual([
      "packages/llm/src/chatgpt-subscription/oauth.ts",
      "packages/llm/src/chatgpt-subscription/responses-client.ts",
      "packages/llm/src/transport.ts",
      "packages/llm/test/chatgpt-subscription.test.ts",
      "packages/llm/test/chatgpt-subscription.test.ts",
      "packages/llm/test/fake-endpoint.ts",
    ]);
    expect(llm.every((entry) => entry.reason.length > 0)).toBe(true);
  });
});
