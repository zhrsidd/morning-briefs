import { getSnapshot, putSnapshot } from "./sources/health";
import { hmacHex, safeEqual, sha256Hex } from "./util";
import type { Env } from "./types";

// Signed handoff endpoint: used while the school Workspace blocks direct OAuth, by an Apps Script or the
// existing ChatGPT automation. Payloads are validated, size-capped and stored as snapshots (latest only).
export const INGEST_MAX_BYTES = 200_000;
export const INGEST_MAX_AGE_MS = 5 * 60_000;
export const INGEST_FRESH_MS = 26 * 3600_000;

export type IngestSource = "calendar" | "notices" | "gmail";
const SOURCES = new Set<string>(["calendar", "notices", "gmail"]);

export async function handleIngest(env: Env, source: string, req: Request, now: Date): Promise<Response> {
  if (!SOURCES.has(source)) return new Response("not found", { status: 404 });
  if (!env.INGEST_SECRET) return new Response("ingest disabled", { status: 503 });
  const ts = req.headers.get("x-timestamp") ?? "";
  const sig = req.headers.get("x-signature") ?? "";
  if (!/^\d{10,13}$/.test(ts)) return new Response("bad request", { status: 400 });
  const tms = ts.length === 10 ? Number(ts) * 1000 : Number(ts);
  if (Math.abs(now.getTime() - tms) > INGEST_MAX_AGE_MS) return new Response("expired", { status: 401 });
  const body = await req.text();
  if (body.length > INGEST_MAX_BYTES) return new Response("too large", { status: 413 });
  const expected = await hmacHex(env.INGEST_SECRET, `${ts}.${source}.${body}`);
  if (!safeEqual(expected, sig)) return new Response("forbidden", { status: 403 });
  let data: unknown;
  try { data = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }
  const clean = validateIngest(source as IngestSource, data);
  if (!clean) return new Response("invalid payload", { status: 422 });
  const payload = JSON.stringify(clean);
  await putSnapshot(env.DB, `ingest:${source}`, await sha256Hex(payload), payload, now);
  return Response.json({ ok: true });
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export function validateIngest(source: IngestSource, d: unknown): Record<string, unknown> | null {
  if (!d || typeof d !== "object") return null;
  const o = d as Record<string, unknown>;
  if (source === "notices") return typeof o.text === "string" && o.text.length > 0 ? { text: o.text.slice(0, 150_000) } : null;
  if (source === "calendar") {
    if (!Array.isArray(o.events)) return null;
    return { events: o.events.slice(0, 80).flatMap((e: Record<string, unknown>) => {
      const start = str(e?.start, 40), end = str(e?.end, 40), id = str(e?.id, 100);
      if (!id || !start || !end || Number.isNaN(Date.parse(start))) return [];
      return [{ id, title: str(e.title, 120) || "(no title)", start, end, allDay: e.allDay === true, location: str(e.location, 80) || undefined, link: str(e.link, 300) || undefined }];
    }) };
  }
  if (!Array.isArray(o.messages)) return null;
  return { messages: o.messages.slice(0, 40).flatMap((m: Record<string, unknown>) => {
    const id = str(m?.messageId, 80), thread = str(m?.threadId, 80);
    if (!id || !thread) return [];
    return [{ messageId: id, threadId: thread, subject: str(m.subject, 140), fromDomain: str(m.fromDomain, 80).toLowerCase(), receivedAt: str(m.receivedAt, 40) || new Date().toISOString(), link: str(m.link, 300), snippet: str(m.snippet, 300) }];
  }) };
}

/** Latest handoff for a source, only if it is recent enough to call "checked". */
export async function readIngest(db: D1Database, source: IngestSource, now: Date): Promise<Record<string, unknown> | null> {
  const s = await getSnapshot(db, `ingest:${source}`);
  if (!s || now.getTime() - Date.parse(s.fetched_at) > INGEST_FRESH_MS) return null;
  return JSON.parse(s.payload) as Record<string, unknown>;
}
