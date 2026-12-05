import type { Database } from "bun:sqlite";
import { authenticate } from "../../core/src/agents/identity";
import { OWNER } from "../../core/src/agents/types";
import type { Principal } from "../../core/src/agents/types";

/** One import for principal resolution. Neither wrapper adds policy. */
export function ownerPrincipal(): Principal {
  return OWNER;
}

export function principalFromToken(
  db: Database,
  token: string,
): Principal | null {
  return authenticate(db, token);
}
