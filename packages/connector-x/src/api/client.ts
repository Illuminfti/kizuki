import { failure, failureRule, object, type XApiSelection } from "./state";

export const X_API_ORIGIN = "https://api.x.com";
export const X_API_OPERATION_MS = 45_000;
export const X_API_REQUEST_MS = 5_000;
export const X_API_REQUEST_LIMIT = 5;
export const X_API_RESPONSE_BYTES = 2 * 1024 * 1024;
export const X_API_HEADER_COUNT = 64;
export const X_API_HEADER_BYTES = 16 * 1024;
export const X_API_RETRY_SECONDS = 86_400;
export type XApiFetch = (request: Request) => Promise<Response>;

const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const drain = (response: Response): void => { void response.body?.cancel().catch(() => undefined); };

export class ApiBudget {
  private readonly end: number;
  private requests = 0;
  constructor(private readonly clock: () => number = Date.now, duration = X_API_OPERATION_MS) { this.end = clock() + duration; }
  remaining(): number {
    const left = this.end - this.clock();
    if (!Number.isFinite(left) || left <= 0) throw failure("timeout");
    return left;
  }
  requestMs(): number {
    const ms = Math.min(X_API_REQUEST_MS, this.remaining());
    if (this.requests >= X_API_REQUEST_LIMIT) throw failure("request_limit");
    this.requests++;
    return ms;
  }
}
export class HttpFailure extends Error {
  constructor(readonly status: number, readonly retrySeconds: number | null = null) { super("X API request refused"); }
}
function retrySeconds(response: Response, now: number): number {
  const clamp = (seconds: number) => Math.max(1, Math.min(X_API_RETRY_SECONDS, seconds));
  const after = response.headers.get("retry-after");
  if (after !== null) {
    if (/^\d+$/.test(after)) return clamp(Number(after));
    if (after.length === 29 && HTTP_DATE.test(after)) {
      const when = Date.parse(after);
      if (Number.isFinite(when) && new Date(when).toUTCString() === after) return clamp(Math.ceil((when - now) / 1000));
    }
    return 60;
  }
  const reset = response.headers.get("x-rate-limit-reset");
  return reset !== null && /^\d+$/.test(reset) ? clamp(Number(reset) - Math.floor(now / 1000)) : 60;
}
function boundedHeaders(response: Response): void {
  let count = 0, bytes = 0;
  for (const [name, value] of response.headers) {
    if (++count > X_API_HEADER_COUNT || (bytes += Buffer.byteLength(name) + Buffer.byteLength(value) + 4) > X_API_HEADER_BYTES) {
      drain(response); throw failure("response_limit");
    }
  }
}
async function readJson(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  const length = response.headers.get("content-length");
  if ((length !== null && (!/^\d{1,10}$/.test(length) || Number(length) > X_API_RESPONSE_BYTES)) || response.body === null) {
    drain(response); throw failure("response_limit");
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (signal.aborted) throw failure("timeout");
    for (;;) {
      const part = await reader.read();
      if (signal.aborted) throw failure("timeout");
      if (part.done) break;
      if ((size += part.value.byteLength) > X_API_RESPONSE_BYTES) throw failure("response_limit");
      chunks.push(part.value);
    }
  } finally { signal.removeEventListener("abort", cancel); cancel(); reader.releaseLock(); }
  try { return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)))); }
  catch { throw failure(); }
}
/** GET only, fixed sanctioned origin and routes, with a single whole-response timeout. */
export async function request(url: URL, accessToken: string, budget: ApiBudget, fetcher: XApiFetch = request => fetch(request), now: () => number = Date.now): Promise<Record<string, unknown>> {
  if (url.origin !== X_API_ORIGIN || url.username || url.password || url.hash || url.href.length > 8192 ||
    !(url.pathname === "/2/users/me" || url.pathname === "/2/tweets" || /^\/2\/users\/[1-9][0-9]{0,18}\/tweets$/.test(url.pathname))) throw failure("misconfigured");
  const ms = budget.requestMs(), controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(failure("timeout")); }, ms); }),
      (async () => {
        const response = await fetcher(new Request(url, {
          method: "GET", redirect: "error", signal: controller.signal,
          headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        }));
        if (controller.signal.aborted || response.redirected || (response.url !== "" && response.url !== url.href)) {
          drain(response); throw failure(controller.signal.aborted ? "timeout" : "provider_error");
        }
        boundedHeaders(response);
        if (response.status !== 200) {
          drain(response); throw new HttpFailure(response.status, response.status === 429 ? retrySeconds(response, now()) : null);
        }
        return readJson(response, controller.signal);
      })(),
    ]);
  } catch (error) {
    if (error instanceof HttpFailure) throw error;
    throw failure(failureRule(error) ?? "unreachable");
  } finally { clearTimeout(timer); controller.abort(); }
}
export function fieldsQuery(selected: XApiSelection): URLSearchParams {
  const has = (field: XApiSelection["fields"][number]) => selected.fields.includes(field);
  const fields = ["id", "text", "author_id", "created_at", "edit_history_tweet_ids", "note_tweet"];
  const expansions: string[] = [];
  if (has("relationships")) fields.push("referenced_tweets", "in_reply_to_user_id");
  if (has("relationships") || has("links")) fields.push("entities");
  if (has("media")) fields.push("attachments");
  const query = new URLSearchParams({ "tweet.fields": fields.join(",") });
  if (has("relationships")) { expansions.push("entities.mentions.username"); query.set("user.fields", "id,username"); }
  if (has("media")) { expansions.push("attachments.media_keys"); query.set("media.fields", "media_key,type,url,preview_image_url"); }
  if (expansions.length !== 0) query.set("expansions", expansions.join(","));
  return query;
}
