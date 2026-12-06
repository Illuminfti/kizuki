import { DeadlineError, KizukiError, withDeadline } from "@kizuki/core";

export const MAX_CALENDAR_BYTES = 16 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const FETCH_TIMEOUT_MS = 30_000;
export const ACCEPT = "text/calendar, text/plain;q=0.5";

export interface IcsFetchResult {
  status: number;
  etag: string | null;
  last_modified: string | null;
  text: string;
}

export interface ConditionalHeaders {
  etag?: string;
  last_modified?: string;
}

export type IcsFetcher = (url: string, conditional: ConditionalHeaders) => Promise<IcsFetchResult>;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function statusFailure(status: number): KizukiError {
  if (status === 401 || status === 403) {
    return new KizukiError("unauthenticated", `kizuki.ics: calendar refused the request (${status})`);
  }
  if (status === 404 || status === 410) {
    return new KizukiError("misconfigured", `kizuki.ics: calendar is not there (${status})`);
  }
  if (status === 429) {
    return new KizukiError("rate_limited", "kizuki.ics: calendar is rate limiting");
  }
  return new KizukiError("unreachable", `kizuki.ics: calendar returned status ${status}`);
}

function errorLabel(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown";
}

function requireHttps(candidate: string): string {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new KizukiError("misconfigured", "kizuki.ics: calendar URL is malformed");
  }
  if (parsed.protocol !== "https:") {
    throw new KizukiError("misconfigured", "kizuki.ics: only https:// calendar URLs are supported");
  }
  return parsed.toString();
}

async function readBounded(response: Response, deadline: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_CALENDAR_BYTES);
  let total = 0;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DeadlineError("calendar body deadline");
      const { done, value } = await withDeadline(reader.read(), remaining, "calendar body deadline");
      if (done) break;
      if (value === undefined) continue;
      if (total + value.byteLength > MAX_CALENDAR_BYTES) {
        throw new KizukiError("misconfigured", "kizuki.ics: calendar exceeds 16 MiB");
      }
      bytes.set(value, total);
      total += value.byteLength;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total));
    } catch {
      throw new KizukiError("parse_error", "kizuki.ics: calendar feed must be UTF-8");
    }
  } catch (error) {
    // Do not await cancellation so a hostile stream cannot hang refusal.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Fetches an owner-configured HTTPS calendar URL with manual https-only redirects,
 * bounded body reads, and scrubbed errors so private URLs never leak into logs/causes.
 */
export function makeFetcher(fetchImpl: FetchLike): IcsFetcher {
  return async (url, conditional) => {
    let target = requireHttps(url);
    const headers: Record<string, string> = {
      Accept: ACCEPT,
      ...(conditional.etag !== undefined ? { "If-None-Match": conditional.etag } : {}),
      ...(conditional.last_modified !== undefined
        ? { "If-Modified-Since": conditional.last_modified }
        : {}),
    };

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let outcome: IcsFetchResult | { redirect: string };
      try {
        const deadline = Date.now() + FETCH_TIMEOUT_MS;
        const response = await fetchImpl(target, {
          method: "GET",
          headers,
          redirect: "manual",
          credentials: "omit",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        const etag = response.headers.get("etag");
        const lastModified = response.headers.get("last-modified");
        if (response.status === 304) {
          outcome = { status: 304, etag, last_modified: lastModified, text: "" };
        } else if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (location === null) throw statusFailure(response.status);
          outcome = { redirect: new URL(location, target).toString() };
        } else if (!response.ok) {
          throw statusFailure(response.status);
        } else {
          // Body read stays inside this guard so mid-stream errors cannot leak the request URL.
          outcome = {
            status: response.status,
            etag,
            last_modified: lastModified,
            text: await readBounded(response, deadline),
          };
        }
      } catch (error) {
        if (error instanceof KizukiError) throw error;
        // Drop raw cause: private calendar URLs are credentials and platform errors include them.
        throw new KizukiError("unreachable", `kizuki.ics: calendar is unreachable (${errorLabel(error)})`);
      }

      if ("redirect" in outcome) {
        target = requireHttps(outcome.redirect);
        continue;
      }
      return outcome;
    }
    throw new KizukiError("misconfigured", "kizuki.ics: too many redirects");
  };
}

// Called directly rather than passed by reference so scripts/verify-network.ts tracks this site.
const globalFetch: FetchLike = (input, init) => fetch(input, init);

export const fetchIcs: IcsFetcher = makeFetcher(globalFetch);
