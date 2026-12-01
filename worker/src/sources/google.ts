import { ApiError, requestJson } from "../http";
import type { CalEvent, EmailItem, Env } from "../types";
import { collapse } from "../util";

export interface GCtx { env: Env; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; onAttempt?: () => void }

export const googleConfigured = (env: Env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);

// Least-privilege read-only scopes (requested once, at consent time — see DEPLOYMENT.md).
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/documents.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
];

export async function accessToken(c: GCtx): Promise<string> {
  if (!googleConfigured(c.env)) throw new ApiError("config", "google: OAuth credentials are not configured");
  const f = c.fetchImpl ?? fetch;
  c.onAttempt?.();
  let res: Response;
  try {
    res = await f("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.env.GOOGLE_CLIENT_ID!, client_secret: c.env.GOOGLE_CLIENT_SECRET!, refresh_token: c.env.GOOGLE_REFRESH_TOKEN!, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(8000),
    });
  } catch { throw new ApiError("network", "google oauth unreachable", undefined, undefined, true); }
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (res.ok && body.access_token) return body.access_token;
  // invalid_grant = revoked/expired refresh token or workspace policy change: needs a human.
  if (body.error === "invalid_grant" || res.status === 400 || res.status === 401) throw new ApiError("auth", `google oauth refused (${body.error ?? res.status}); re-authorise`);
  throw new ApiError(res.status === 429 ? "rate_limit" : "server", `google oauth HTTP ${res.status}`, res.status);
}

const g = <T>(c: GCtx, token: string, url: string) =>
  requestJson<T>(url, { headers: { authorization: `Bearer ${token}` } }, { service: "google", timeoutMs: 9000, retries: 2, fetchImpl: c.fetchImpl, sleep: c.sleep, onAttempt: c.onAttempt });

interface GEvent { id: string; summary?: string; location?: string; htmlLink?: string; status?: string; start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string } }

export function mapEvent(e: GEvent): CalEvent | null {
  if (e.status === "cancelled") return null;
  const start = e.start?.dateTime ?? e.start?.date;
  const end = e.end?.dateTime ?? e.end?.date ?? start;
  if (!start || !end) return null;
  return { id: e.id, title: collapse(e.summary ?? "(no title)", 120), start, end, allDay: !e.start?.dateTime, location: e.location ? collapse(e.location, 80) : undefined, link: e.htmlLink };
}

export async function calendarEvents(c: GCtx, token: string, timeMinIso: string, timeMaxIso: string): Promise<CalEvent[]> {
  const q = new URLSearchParams({ timeMin: timeMinIso, timeMax: timeMaxIso, singleEvents: "true", orderBy: "startTime", maxResults: "60", fields: "items(id,summary,location,htmlLink,status,start,end)" });
  const r = await g<{ items?: GEvent[] }>(c, token, `https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`);
  return (r.items ?? []).map(mapEvent).filter((e): e is CalEvent => !!e);
}

interface DocEl { paragraph?: { elements?: { textRun?: { content?: string } }[] }; table?: { tableRows?: { tableCells?: { content?: DocEl[] }[] }[] } }
export function docPlainText(content: DocEl[]): string {
  const out: string[] = [];
  const walk = (els: DocEl[]) => {
    for (const el of els) {
      if (el.paragraph) out.push((el.paragraph.elements ?? []).map((x) => x.textRun?.content ?? "").join("").replace(/\n$/, ""));
      for (const row of el.table?.tableRows ?? []) for (const cell of row.tableCells ?? []) walk(cell.content ?? []);
    }
  };
  walk(content);
  return out.join("\n");
}

export async function docText(c: GCtx, token: string, docId: string): Promise<string> {
  const d = await g<{ body?: { content?: DocEl[] } }>(c, token, `https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}?fields=body.content`);
  return docPlainText(d.body?.content ?? []);
}

interface GMsg { id: string; threadId: string; snippet?: string; internalDate?: string; payload?: { headers?: { name: string; value: string }[] } }

/** Metadata + snippet only: full bodies are never fetched or stored. */
export async function gmailRecent(c: GCtx, token: string, query: string, max: number, skipIds: Set<string>): Promise<EmailItem[]> {
  const q = new URLSearchParams({ q: query, maxResults: String(max) });
  const list = await g<{ messages?: { id: string; threadId: string }[] }>(c, token, `https://gmail.googleapis.com/gmail/v1/users/me/messages?${q}`);
  const fresh = (list.messages ?? []).filter((m) => !skipIds.has(m.id)).slice(0, max);
  const out: EmailItem[] = [];
  for (const m of fresh) {
    const mm = await g<GMsg>(c, token, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,threadId,snippet,internalDate,payload/headers`);
    const h = (n: string) => mm.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value ?? "";
    const from = /<([^>]+)>/.exec(h("from"))?.[1] ?? h("from");
    out.push({
      messageId: mm.id, threadId: mm.threadId, subject: collapse(h("subject") || "(no subject)", 140),
      fromDomain: (from.split("@")[1] ?? "unknown").toLowerCase(),
      receivedAt: new Date(Number(mm.internalDate ?? Date.now())).toISOString(),
      link: `https://mail.google.com/mail/u/0/#all/${mm.threadId}`, snippet: collapse(mm.snippet ?? "", 300),
    });
  }
  return out;
}
