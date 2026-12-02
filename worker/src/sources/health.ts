import { all, one, run } from "../db";
import type { ApiError } from "../http";
import type { HealthKind, SourceHealth, SourceName } from "../types";

export const SOURCES: SourceName[] = ["notion", "calendar", "notices", "gmail", "exams"];
export const STALE_AFTER_MS = 36 * 3600_000;

export async function recordSuccess(db: D1Database, source: SourceName, changed: boolean, now: Date, detail?: string) {
  const t = now.toISOString();
  await run(db, `INSERT INTO source_state (source,status,error_class,last_attempt_at,last_success_at,last_change_at,consecutive_failures,detail)
    VALUES (?,?,NULL,?,?,?,0,?)
    ON CONFLICT(source) DO UPDATE SET status=excluded.status, error_class=NULL, last_attempt_at=excluded.last_attempt_at,
      last_success_at=excluded.last_success_at, last_change_at=CASE WHEN ? THEN excluded.last_attempt_at ELSE source_state.last_change_at END,
      consecutive_failures=0, detail=excluded.detail`,
    source, changed ? "ok" : "no_change", t, t, changed ? t : null, detail ?? null, changed ? 1 : 0);
}

export async function recordFailure(db: D1Database, source: SourceName, err: Pick<ApiError, "cls" | "message">, now: Date) {
  await run(db, `INSERT INTO source_state (source,status,error_class,last_attempt_at,consecutive_failures,detail)
    VALUES (?,'failed',?,?,1,?)
    ON CONFLICT(source) DO UPDATE SET status='failed', error_class=excluded.error_class, last_attempt_at=excluded.last_attempt_at,
      consecutive_failures=source_state.consecutive_failures+1, detail=excluded.detail`,
    source, err.cls, now.toISOString(), err.message.slice(0, 200));
}

export async function recordNotConfigured(db: D1Database, source: SourceName, now: Date, why: string) {
  await run(db, `INSERT INTO source_state (source,status,error_class,last_attempt_at,consecutive_failures,detail)
    VALUES (?,'never','config',?,0,?)
    ON CONFLICT(source) DO UPDATE SET status=CASE WHEN source_state.last_success_at IS NULL THEN 'never' ELSE source_state.status END,
      error_class='config', last_attempt_at=excluded.last_attempt_at, detail=excluded.detail`, source, now.toISOString(), why);
}

interface Row { source: SourceName; status: string; error_class: string | null; last_success_at: string | null; last_attempt_at: string | null; detail: string | null }

/**
 * Honest freshness: a source is "ok"/"no_change" only if it succeeded recently. A failed latest attempt is
 * reported as its failure class even if an older snapshot is still being shown.
 */
export function classify(r: Row | undefined, now: Date): { kind: HealthKind; lastSuccess: string | null; note?: string } {
  if (!r || r.status === "never") return { kind: "not_configured", lastSuccess: r?.last_success_at ?? null, note: r?.detail ?? undefined };
  const age = r.last_success_at ? now.getTime() - Date.parse(r.last_success_at) : Infinity;
  if (r.status === "failed") {
    const kind: HealthKind = r.error_class === "auth" ? "auth" : r.error_class === "rate_limit" ? "rate_limit" : "failed";
    return { kind, lastSuccess: r.last_success_at, note: r.detail ?? undefined };
  }
  if (age > STALE_AFTER_MS) return { kind: "stale", lastSuccess: r.last_success_at };
  return { kind: r.status === "no_change" ? "no_change" : "ok", lastSuccess: r.last_success_at };
}

export async function loadHealth(db: D1Database, now: Date): Promise<SourceHealth[]> {
  const rows = await all<Row>(db, "SELECT source,status,error_class,last_success_at,last_attempt_at,detail FROM source_state");
  return SOURCES.map((s) => ({ source: s, ...classify(rows.find((r) => r.source === s), now) }));
}

export async function getSnapshot(db: D1Database, source: string) {
  return one<{ hash: string; payload: string; fetched_at: string }>(db, "SELECT hash,payload,fetched_at FROM snapshots WHERE source=?", source);
}
export async function putSnapshot(db: D1Database, source: string, hash: string, payload: string, now: Date) {
  await run(db, `INSERT INTO snapshots (source,hash,payload,fetched_at) VALUES (?,?,?,?)
    ON CONFLICT(source) DO UPDATE SET hash=excluded.hash,payload=excluded.payload,fetched_at=excluded.fetched_at`, source, hash, payload, now.toISOString());
}
