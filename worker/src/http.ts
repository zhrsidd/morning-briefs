import { redact } from "./util";

export type ErrorClass = "auth" | "rate_limit" | "timeout" | "network" | "server" | "client" | "config" | "invalid" | "quota";

export class ApiError extends Error {
  constructor(
    public readonly cls: ErrorClass,
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
    /** True when the request may have been processed upstream (timeouts, 5xx on writes). */
    public readonly ambiguous = false,
  ) {
    super(redact(message));
    this.name = "ApiError";
  }
  get transient(): boolean {
    return this.cls === "rate_limit" || this.cls === "timeout" || this.cls === "network" || this.cls === "server";
  }
}

export interface HttpOptions {
  timeoutMs?: number;
  /** Retries after the first attempt. Writes must pass 0 unless idempotent. */
  retries?: number;
  /** Total time we are willing to sleep across retries (Worker wall time is generous, subrequests are not). */
  maxTotalWaitMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  service: string;
  /** Called per attempt so callers can enforce the subrequest budget. */
  onAttempt?: () => void;
  /** Override which failures are retried (default: ApiError.transient). */
  retryable?: (e: ApiError) => boolean;
}

export function classifyStatus(status: number): ErrorClass {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "client";
}

export function backoffMs(attempt: number, random: () => number, base = 400, cap = 8000): number {
  // Full jitter: uniform(0, min(cap, base * 2^attempt)).
  return Math.floor(random() * Math.min(cap, base * 2 ** attempt));
}

export async function requestJson<T = unknown>(url: string, init: RequestInit, o: HttpOptions): Promise<T> {
  const f = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = o.random ?? Math.random;
  const retries = o.retries ?? 2;
  const maxWait = o.maxTotalWaitMs ?? 10_000;
  let waited = 0;
  let last: ApiError | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    o.onAttempt?.();
    try {
      const res = await f(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
      if (res.ok) {
        try {
          return (await res.json()) as T;
        } catch {
          throw new ApiError("invalid", `${o.service}: response was not JSON`, res.status);
        }
      }
      const cls = classifyStatus(res.status);
      let retryAfter: number | undefined;
      const ra = res.headers.get("retry-after");
      if (ra && /^\d+$/.test(ra)) retryAfter = Number(ra) * 1000;
      // Telegram reports retry_after in the body as well.
      let bodyMsg = "";
      try {
        const b = (await res.json()) as { parameters?: { retry_after?: number }; description?: string; message?: string };
        if (b.parameters?.retry_after) retryAfter ??= b.parameters.retry_after * 1000;
        bodyMsg = String(b.description ?? b.message ?? "").slice(0, 120);
      } catch { /* ignore */ }
      last = new ApiError(cls, `${o.service} HTTP ${res.status}${bodyMsg ? `: ${bodyMsg}` : ""}`, res.status, retryAfter, cls === "server");
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const isTimeout = e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
      last = new ApiError(isTimeout ? "timeout" : "network", `${o.service} ${isTimeout ? "timed out" : "unreachable"}`, undefined, undefined, true);
    }
    if (!(o.retryable ? o.retryable(last) : last.transient) || attempt === retries) throw last;
    const delay = Math.max(last.retryAfterMs ?? 0, backoffMs(attempt, random));
    if (waited + delay > maxWait) throw last;
    waited += delay;
    await sleep(delay);
  }
  throw last ?? new ApiError("network", `${o.service} failed`);
}
