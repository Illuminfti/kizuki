import { raiseSensitivity } from "@kizuki/core";
import type { PageSensitivity } from "@kizuki/core";

export const LEGACY_DEFAULT_SENSITIVITY: PageSensitivity = "private";
export const LEGACY_SENSITIVITY_FLOOR: PageSensitivity = "personal";

export function atLegacyFloor(label: PageSensitivity): PageSensitivity {
  return raiseSensitivity(LEGACY_SENSITIVITY_FLOOR, label);
}
