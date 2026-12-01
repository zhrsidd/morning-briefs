import { all, run } from "../db";
import type { NoticeItem } from "../types";
import { addDays, diffDays, isValidDate } from "../time";
import { collapse, shortHash } from "../util";

const MONTHS: Record<string, number> = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

export const normKey = (date: string, staff: string, topic: string) =>
  [date, staff, topic].map((s) => s.toLowerCase().replace(/\s+/g, " ").trim()).join("|");

/** d.m.yy / dd.mm.yyyy → YYYY-MM-DD, else null */
export function parseNoticeDate(raw: string): string | null {
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/.exec(raw.trim());
  if (!m) return null;
  const y = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const iso = `${y}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  return isValidDate(iso) ? iso : null;
}

interface Block { date: string; staff: string; topic: string; body: string }

/** Parse the plain text of the Form Time Notices document (Google Docs text or its Markdown export). */
export function parseNoticeText(text: string): Block[] {
  const lines = text.replace(/\r/g, "").split("\n").map((l) => l.replace(/\*/g, "").trim());
  const blocks: Block[] = [];
  let cur: { date: string; staff: string; topic: string; body: string[] } | null = null;
  for (const line of lines) {
    const d = /^Date:\s*(.*)$/i.exec(line);
    if (d) {
      if (cur) blocks.push({ ...cur, body: cur.body.join("\n") });
      cur = { date: d[1]!.trim(), staff: "", topic: "", body: [] };
      continue;
    }
    if (!cur) continue;
    const s = /^Member of staff:\s*(.*)$/i.exec(line);
    if (s) { cur.staff = s[1]!.trim(); continue; }
    const t = /^Topic:\s*(.*)$/i.exec(line);
    if (t) { cur.topic = t[1]!.trim(); continue; }
    if (/^Message\s*:?$/i.test(line) || line === "") continue;
    cur.body.push(line);
  }
  if (cur) blocks.push({ ...cur, body: cur.body.join("\n") });
  return blocks;
}

export async function toNoticeItems(blocks: Block[]): Promise<NoticeItem[]> {
  const out: NoticeItem[] = [];
  for (const b of blocks) {
    const iso = parseNoticeDate(b.date) ?? b.date;
    const key = normKey(iso, b.staff, b.topic);
    // The signature covers identity + body: any edit changes it, an unchanged notice never does.
    const signature = await shortHash(`${key}\n${b.body.replace(/\s+/g, " ").trim()}`);
    out.push({ signature, key, date: iso, staff: b.staff, topic: b.topic || "(no topic)", summary: collapse(b.body, 280) });
  }
  return out;
}

export interface NoticeDiff { added: NoticeItem[]; amended: NoticeItem[]; removed: { key: string; topic: string }[]; unchanged: number }

/** Parsing zero blocks from a previously populated document means the parse (or fetch) is bad, never "everything was deleted". */
export class NoticeParseError extends Error {}

export async function diffAndStore(db: D1Database, items: NoticeItem[], now: Date): Promise<NoticeDiff> {
  const t = now.toISOString();
  const known = await all<{ signature: string; notice_key: string; topic: string | null; status: string }>(
    db, "SELECT signature,notice_key,topic,status FROM notices WHERE status='active'");
  if (items.length === 0 && known.length > 0) throw new NoticeParseError("parsed 0 notices from a document that previously had some");
  const byKey = new Map(known.map((k) => [k.notice_key, k]));
  const seenKeys = new Set<string>();
  const diff: NoticeDiff = { added: [], amended: [], removed: [], unchanged: 0 };

  for (const it of items) {
    seenKeys.add(it.key);
    const prev = byKey.get(it.key);
    if (prev && prev.signature === it.signature) {
      diff.unchanged++;
      await run(db, "UPDATE notices SET last_seen=? WHERE signature=?", t, it.signature);
      continue;
    }
    if (prev && prev.signature.startsWith("legacy:")) {
      // Imported from the v1 handoff: adopt silently so migration does not announce every old notice as edited.
      await run(db, "UPDATE notices SET signature=?, summary=?, last_seen=? WHERE signature=?", it.signature, it.summary, t, prev.signature);
      diff.unchanged++;
      continue;
    }
    if (prev) {
      await run(db, "UPDATE notices SET status='superseded' WHERE signature=?", prev.signature);
      diff.amended.push(it);
    } else diff.added.push(it);
    await run(db, `INSERT INTO notices (signature,notice_key,date_text,staff,topic,summary,status,first_seen,last_seen,announced_on)
      VALUES (?,?,?,?,?,?,'active',?,?,NULL) ON CONFLICT(signature) DO UPDATE SET status='active', last_seen=excluded.last_seen`,
      it.signature, it.key, it.date, it.staff, it.topic, it.summary, t, t);
  }
  for (const k of known) {
    if (!seenKeys.has(k.notice_key)) {
      await run(db, "UPDATE notices SET status='removed' WHERE signature=?", k.signature);
      diff.removed.push({ key: k.notice_key, topic: k.topic ?? "" });
    }
  }
  return diff;
}

export interface UpcomingItem { date: string; topic: string }

/** Deterministic "3rd December" style date extraction from notice text; only dates within [today, today+horizon]. */
export function extractUpcoming(item: Pick<NoticeItem, "topic" | "summary">, today: string, horizonDays = 28): UpcomingItem[] {
  const re = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(january|february|march|april|may|june|july|august|september|october|november|december)\b/gi;
  const found = new Map<string, UpcomingItem>();
  const year = Number(today.slice(0, 4));
  for (const m of item.summary.matchAll(re)) {
    const mon = MONTHS[m[2]!.toLowerCase()]!;
    for (const y of [year, year + 1]) {
      const iso = `${y}-${String(mon).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
      if (!isValidDate(iso)) continue;
      const d = diffDays(iso, today);
      if (d >= 0 && d <= horizonDays) { found.set(iso, { date: iso, topic: item.topic }); break; }
    }
  }
  return [...found.values()];
}

export async function markAnnounced(db: D1Database, signatures: string[], day: string) {
  for (const s of signatures) await run(db, "UPDATE notices SET announced_on=? WHERE signature=?", day, s);
}

export async function activeNotices(db: D1Database) {
  return all<{ signature: string; date_text: string; staff: string; topic: string; summary: string; first_seen: string; announced_on: string | null }>(
    db, "SELECT signature,date_text,staff,topic,summary,first_seen,announced_on FROM notices WHERE status='active' ORDER BY date_text DESC");
}

export { addDays };
