import { telegramError } from "./api";
import type { DataCenter } from "./api";

/** Test-environment DC override for fresh sign-in only; refuses unknown values. */
export const TEST_DC_VARIABLE = "KIZUKI_TELEGRAM_TEST_DC";

const TEST_DATA_CENTERS: Readonly<Record<string, DataCenter>> = {
  "1": { id: 1, address: "149.154.175.10", port: 80 },
  "2": { id: 2, address: "149.154.167.40", port: 80 },
  "3": { id: 3, address: "149.154.175.117", port: 80 },
};

export function testDataCenter(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): DataCenter | null {
  const raw = environment[TEST_DC_VARIABLE];
  if (raw === undefined || raw === "") return null;
  if (Object.hasOwn(TEST_DATA_CENTERS, raw)) return TEST_DATA_CENTERS[raw]!;
  throw telegramError("invalid_test_dc", `${TEST_DC_VARIABLE} must be 1, 2 or 3 when set`);
}
