import { resolveSensitivity as resolveCoreSensitivity } from "@kizuki/core";
import type { SensitivityHint } from "@kizuki/core";

export interface SensitivityPolicy {
  default_sensitivity: SensitivityHint;
  sensitivity_floor: SensitivityHint;
}

export function resolveSensitivity(policy: Partial<SensitivityPolicy>, hint?: unknown): SensitivityHint {
  return resolveCoreSensitivity({
    connector_floor: policy.sensitivity_floor,
    connector_default: policy.default_sensitivity,
    event_hint: hint,
  }).sensitivity;
}
