import { isPlainObject } from "@kizuki/core";
import type { Connector, PurgePlan } from "@kizuki/core";
import { compareStrings } from "./util";

export interface PurgeFixtureRow {
  readonly source_record_id: string;
  readonly sha256: string;
}

export interface PurgeConformanceFixture {
  readonly connector: Connector;
  readonly subject_id: string;
  readonly removable_ids: readonly string[];
  readonly unreachable_ids: readonly string[];
  readonly unrelated_ids: readonly string[];
  snapshot(): Promise<readonly PurgeFixtureRow[]>;
  execute(plan: Readonly<PurgePlan>): Promise<void>;
  verifyAbsent(ids: readonly string[]): Promise<{ checked: number; found: readonly string[] }>;
  dispose(): Promise<void>;
}

export type PurgeConformanceFactory = () => Promise<PurgeConformanceFixture>;
type Timed = <T>(label: string, operation: () => Promise<T>) => Promise<T>;
const MAX_IDS = 10_000;
const PLAN_KEYS = ["subject_id", "source_record_ids", "unreachable_source_record_ids", "complete", "continuation"];
class PurgeFixtureError extends Error {}

const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(id);
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

function ids(value: unknown): string[] {
  const fail: () => never = () => {
    throw new PurgeFixtureError("purge fixture IDs must be bounded, unique strings");
  };
  if (!Array.isArray(value) || value.length > MAX_IDS) fail();
  const detached: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = Object.getOwnPropertyDescriptor(value, String(i));
    if (!entry || !Object.hasOwn(entry, "value") || !validId(entry.value)) fail();
    detached.push(entry.value);
  }
  if (new Set(detached).size !== detached.length) fail();
  return detached.sort();
}

function rows(value: unknown): PurgeFixtureRow[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_IDS ||
    value.some(
      (r) =>
        !isPlainObject(r) ||
        !validId(r["source_record_id"]) ||
        typeof r["sha256"] !== "string" ||
        !/^[a-f0-9]{64}$/.test(r["sha256"]),
    )
  ) {
    throw new PurgeFixtureError("purge fixture snapshot is invalid");
  }
  ids(value.map((r) => r.source_record_id));
  return value
    .map((r) => ({ source_record_id: r.source_record_id, sha256: r.sha256 }))
    .sort((a, b) => compareStrings(a.source_record_id, b.source_record_id));
}

function plan(value: unknown, subject: string, removable: string[], unreachable: string[]): PurgePlan {
  const fail: () => never = () => {
    throw new PurgeFixtureError("purge fixture plan must be complete and match the exact selector partition");
  };
  if (!isPlainObject(value)) fail();
  const fields = Object.getOwnPropertyDescriptors(value);
  const own = (key: string): unknown => (Object.hasOwn(fields, key) ? fields[key]?.value : undefined);
  if (
    Reflect.ownKeys(fields).some(
      (k) => typeof k !== "string" || !PLAN_KEYS.includes(k) || !Object.hasOwn(fields[k]!, "value"),
    ) ||
    own("subject_id") !== subject ||
    own("complete") !== true ||
    own("continuation") !== undefined ||
    !same(ids(own("source_record_ids")), removable) ||
    !same(ids(own("unreachable_source_record_ids")), unreachable)
  ) {
    fail();
  }
  return Object.freeze({
    subject_id: subject,
    source_record_ids: Object.freeze([...removable]),
    unreachable_source_record_ids: Object.freeze([...unreachable]),
    complete: true,
  }) as unknown as PurgePlan;
}

export async function checkPurgeFixture(
  base: Connector,
  factory: PurgeConformanceFactory | undefined,
  timed: Timed,
  failures: string[],
): Promise<void> {
  if (typeof factory !== "function") {
    failures.push("purge capability requires an isolated synthetic fixture factory; configured purgeSource was not called");
    return;
  }
  let fixture: PurgeConformanceFixture | undefined;
  let created: Promise<PurgeConformanceFixture> | undefined;
  let disposalStarted = false;
  const dispose = async (owned: PurgeConformanceFixture): Promise<void> => {
    if (disposalStarted) return;
    disposalStarted = true;
    try {
      if (owned && typeof owned.dispose === "function") await timed("purge fixture disposal", () => owned.dispose());
    } catch {
      failures.push("purge fixture disposal failed");
    }
  };
  try {
    fixture = await timed("purge fixture factory", () => (created = Promise.resolve().then(factory)));
    if (
      !fixture ||
      fixture.connector === base ||
      !validId(fixture.subject_id) ||
      typeof fixture.snapshot !== "function" ||
      typeof fixture.execute !== "function" ||
      typeof fixture.verifyAbsent !== "function" ||
      typeof fixture.dispose !== "function"
    ) {
      throw new PurgeFixtureError("purge fixture must own a separate connector, source oracle, executor and verifier");
    }
    const exp = base.manifest();
    const act = fixture.connector.manifest();
    if (
      act.connector_id !== exp.connector_id ||
      act.version !== exp.version ||
      act.implementation !== exp.implementation ||
      act.capabilities.purge !== true
    ) {
      throw new PurgeFixtureError("purge fixture connector does not match the declared implementation");
    }
    const subject = fixture.subject_id;
    const removable = ids(fixture.removable_ids);
    const unreachable = ids(fixture.unreachable_ids);
    const unrelated = ids(fixture.unrelated_ids);
    const all = ids([...removable, ...unreachable, ...unrelated]);
    if (removable.length + unreachable.length === 0 || unrelated.length === 0) {
      throw new PurgeFixtureError("purge fixture requires selected records and independent retained records");
    }
    const owned = fixture;
    const snapshot = async () => rows(await timed("purge fixture snapshot", () => owned.snapshot()));
    const before = await snapshot();
    if (!same(before.map((r) => r.source_record_id), all)) {
      throw new PurgeFixtureError("purge fixture source does not match its known IDs");
    }
    const rawPlan = await timed("purge fixture plan", () => owned.connector.purgeSource(subject));
    if (!same(await snapshot(), before)) throw new PurgeFixtureError("purge fixture planning mutated the source");
    const exact = plan(rawPlan, subject, removable, unreachable);
    if (!same(await snapshot(), before)) throw new PurgeFixtureError("purge fixture admission mutated the source");
    await timed("purge fixture execute", () => owned.execute(exact));
    const proof = await timed("purge fixture verify absence", () => owned.verifyAbsent(removable));
    if (!isPlainObject(proof) || proof["checked"] !== removable.length || !same(ids(proof["found"]), [])) {
      throw new PurgeFixtureError("purge fixture did not prove absence of every removable ID");
    }
    const removed = new Set(removable);
    const after = await snapshot();
    if (!same(after, before.filter((r) => !removed.has(r.source_record_id)))) {
      throw new PurgeFixtureError("purge fixture retained removed records or changed unreachable or unrelated records");
    }
    plan(await timed("purge fixture replan", () => owned.connector.purgeSource(subject)), subject, [], unreachable);
    if (!same(await snapshot(), after)) throw new PurgeFixtureError("purge fixture replanning mutated the source");
  } catch (error) {
    failures.push(error instanceof PurgeFixtureError ? error.message : "purge fixture qualification failed");
  } finally {
    if (fixture) await dispose(fixture);
    else if (created) void created.then(dispose, () => undefined);
  }
}
