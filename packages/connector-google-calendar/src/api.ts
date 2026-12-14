import { failure, object } from "./state";

export type CalendarFetch = (request: Request) => Promise<Response>;
export const CALENDAR_API = "https://www.googleapis.com/calendar/v3/calendars/";
export const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);

export class HttpFailure extends Error {
  constructor(readonly status: number, readonly retrySeconds = 60) { super("Calendar HTTP request refused"); }
}

export class Budget {
  readonly deadline: number;
  private calls = 0;
  constructor(timeoutMs = 45000) { this.deadline = Date.now() + timeoutMs; }
  remaining(): number {
    const left = this.deadline - Date.now();
    if (left <= 0) throw failure("timeout");
    return left;
  }
  requestMs(): number {
    if (++this.calls > 25) throw failure("unavailable");
    return Math.min(5000, this.remaining());
  }
}

async function read(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    await response.body?.cancel();
    throw failure();
  }
  if (!response.body) throw failure();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw failure(); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw failure(); }
}

export async function getJson(url: URL, token: string, budget: Budget, transport: CalendarFetch = (request) => fetch(request)): Promise<Record<string, unknown>> {
  if (!(url.href === USERINFO || url.href.startsWith(CALENDAR_API)) || url.username || url.password || url.hash) throw failure("misconfigured");
  const requestMs = budget.requestMs();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure("timeout")); }, requestMs);
    });
    return await Promise.race([timeout, (async () => {
      let response: Response;
      try {
        response = await transport(new Request(url, { method: "GET", redirect: "error", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: controller.signal }));
      } catch { throw failure("unreachable"); }
      if (response.status !== 200) {
        if (response.status === 403) {
          const errors = object(object(await read(response)).error).errors;
          if (Array.isArray(errors) && errors.some((e) => RATE_REASONS.has(object(e).reason as string))) throw new HttpFailure(429, retrySeconds(response));
          throw failure("provider_error");
        }
        await response.body?.cancel();
        if (response.status === 429) throw new HttpFailure(429, retrySeconds(response));
        throw new HttpFailure(response.status);
      }
      return object(await read(response));
    })()]);
  } catch (error) {
    if (error instanceof HttpFailure || (error instanceof Error && error.name === "KizukiError")) throw error;
    throw failure("unreachable");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function retrySeconds(response: Response): number {
  const value = response.headers.get("retry-after");
  return value !== null && /^[0-9]+$/.test(value) ? Math.max(1, Math.min(3600, Number(value))) : 60;
}
