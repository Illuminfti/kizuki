import { HealthReport, KizukiError, freezeManifest } from "@kizuki/core";
import type { CaptureEventInput, Connector, ConnectionStateWriter, Manifest, SignInDisplay, SignInIo } from "@kizuki/core";
import { notSupported } from "./errors";

const TS = "2026-01-01T00:00:00.000Z";
const ID = "kizuki.conformance-fixture";

const BASE_MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1", connector_id: ID, version: "1", contract_minor: 1,
  implementation: "@kizuki/connectors/testkit", allowed_egress: [],
  cursor_schema: "kizuki.conformance-fixture.cursor/v1", kinds: ["message"],
  capabilities: { backfill: true, sync: true, tombstones: false, purge: false, fixture: false },
  required_secrets: [], emits_sensitivity_hint: false,
  default_sensitivity: "private", sensitivity_floor: "personal", auth_modes: ["none"],
});

const EVENT: CaptureEventInput = {
  schema: "kizuki.event/v1", connector_id: ID, source_record_id: "fixture-1", kind: "message",
  occurred_at: TS, observed_at: TS, subjects: [], text: "fixture",
  sensitivity_hint: "private", deleted: false, attachments: [], metadata: {},
};

const signInManifest = (): Manifest => freezeManifest({ ...BASE_MANIFEST, cursor_schema: null, auth_modes: ["sign_in"] });

function base(overrides: Partial<Connector> = {}): Connector {
  return {
    manifest: () => ({ ...BASE_MANIFEST }),
    health: async () => new HealthReport({ state: "ok", checked_at: TS }),
    connect: async () => undefined,
    backfill: async () => ({ events: [EVENT], cursor: null }),
    sync: async () => ({ events: [], cursor: null }),
    revoke: async () => undefined,
    purgeSource: async () => notSupported(ID, "purge"),
    fixture: async () => notSupported(ID, "fixture"),
    ...overrides,
  };
}

export function mutableManifestConnector(): Connector {
  const manifest: Manifest = { ...BASE_MANIFEST, kinds: ["message"], auth_modes: ["none"], capabilities: { ...BASE_MANIFEST.capabilities }, required_secrets: [] };
  return base({ manifest: () => manifest });
}

export function dishonestPurgeConnector(): Connector {
  return base({ purgeSource: async (subject_id) => ({ subject_id, source_record_ids: [], unreachable_source_record_ids: [] }) });
}

export function emptyOnUnavailableConnector(): Connector {
  return base({
    backfill: async () => ({ events: [], cursor: "advanced" }),
    health: async () => new HealthReport({ state: "ok", checked_at: TS, detail: "nothing here" }),
  });
}

export function statusUnavailableConnector(cursor: string | null): Connector {
  return base({
    backfill: async () => ({ events: [], cursor, status: "unavailable" }),
    health: async () => new HealthReport({ state: "unreachable", checked_at: TS, detail: "nothing here" }),
  });
}

export function hangingConnector(): Connector {
  const hang = <T>() => new Promise<T>(() => {});
  return base({ health: hang, backfill: hang, sync: hang, revoke: hang, purgeSource: hang, signIn: hang });
}

export function scriptedSignInConnector(): Connector {
  let revoked = false;
  return base({
    manifest: signInManifest,
    health: async () => new HealthReport({ state: revoked ? "unauthenticated" : "ok", checked_at: TS }),
    backfill: async () => {
      if (revoked) throw new KizukiError("unauthenticated", "revoked", { retryable: false });
      return { events: [EVENT], cursor: null };
    },
    revoke: async () => { revoked = true; },
    async signIn(io: SignInIo, _state: ConnectionStateWriter): Promise<SignInDisplay> {
      io.notify("open the provider");
      await io.prompt("code:");
      return { display: "fixture" };
    },
  });
}

export function untypedSignInCancelConnector(): Connector {
  return base({
    manifest: signInManifest,
    async signIn(): Promise<SignInDisplay> { throw Object.assign(new Error("cancelled"), { code: "ENOENT" }); },
  });
}

export function unlabeledEventsConnector(): Connector {
  const { sensitivity_hint: _hint, ...unlabeled } = EVENT;
  return base({
    manifest: () => {
      const { default_sensitivity: _d, sensitivity_floor: _f, ...rest } = BASE_MANIFEST;
      return rest as Manifest;
    },
    backfill: async () => ({ events: [unlabeled], cursor: null }),
  });
}
