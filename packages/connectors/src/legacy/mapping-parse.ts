import { isPlainObject } from "@kizuki/core";
import { KizukiError } from "../errors";

export interface MappingRules {
  fail: (path: string, rule: string) => never;
  objectAt: (raw: unknown, path: string, allowed: readonly string[]) => Record<string, unknown>;
  enumValue: <T extends string>(raw: unknown, path: string, values: readonly T[]) => T;
  stringMap: (raw: unknown, path: string) => Record<string, unknown>;
}

export function mappingRules(connectorId: string): MappingRules {
  const fail: MappingRules["fail"] = (path, rule) => {
    throw new KizukiError("misconfigured", `${connectorId}: ${path}: ${rule}`);
  };
  return {
    fail,
    objectAt(raw, path, allowed) {
      if (!isPlainObject(raw)) fail(path, "must be an object");
      for (const key of Object.keys(raw)) {
        if (!allowed.includes(key)) fail(path, `unknown key ${key}`);
      }
      return raw;
    },
    enumValue<T extends string>(raw: unknown, path: string, values: readonly T[]): T {
      if (typeof raw !== "string" || !(values as readonly string[]).includes(raw)) {
        fail(path, `must be one of ${values.join(" | ")}`);
      }
      return raw as T;
    },
    stringMap(raw, path) {
      if (raw === undefined) return {};
      if (!isPlainObject(raw)) fail(path, "must be an object");
      return raw;
    },
  };
}
