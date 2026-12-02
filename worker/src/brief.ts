import { all } from "./db";
import { loadHealth } from "./sources/health";
import { activeNotices, extractUpcoming } from "./sources/notices";
import type { Keyboard } from "./telegram";
import { addDays, diffDays, formatDay, formatQatarTime, qatarDate, qatarInstant } from "./time";
import type { CalEvent, Env, ExamItem, HealthKind, Priority, SourceHealth, Task } from "./types";
import { collapse, escapeHtml } from "./util";
import { pendingReview } from "./obligations";

export interface BriefData {
  now: Date;
  today: string;
  tasks: Task[];
  tasksHealthy: boolean;
  events: CalEvent[];
  notices: { fresh: { topic: string; date: string; summary: string; amended: boolean }[]; upcoming: { date: string; topic: string }[]; removed: number };
  emails: { subject: string; domain: string; link: string; needsResponse: boolean }[];
  review: { id: number; title: string; due: string | null; note: string | null; link: string | null }[];
  exams: ExamItem[];
  health: SourceHealth[];
  late: boolean;
  noticesUrl: string;
  notionUrl: string;
}

const ORDER: Record<Priority, number> = { High: 0, Medium: 1, Low: 2 };
const when = (t: Task): { date: string | null; kind: string } => {
  if (t.due && t.scheduled) return t.scheduled < t.due ? { date: t.scheduled, kind: "scheduled" } : { date: t.due, kind: "due" };
  if (t.due) return { date: t.due, kind: "due" };
  if (t.scheduled) return { date: t.scheduled, kind: "scheduled" };
  return { date: null, kind: "" };
};

/**
 * A Master Tasks entry whose only date is a timed Scheduled Date is a calendar-like event, not a to-do: it is shown in
 * the day's schedule and never nags as overdue afterwards.
 */
export const isTimedEvent = (t: Task): boolean => !!t.scheduledTime && !!t.scheduled && !t.due;

export function groupTasks(tasks: Task[], today: string) {
  const g = { overdue: [] as Task[], today: [] as Task[], week: [] as Task[], later: [] as Task[], undatedHigh: [] as Task[] };
  for (const t of tasks) {
    const { date } = when(t);
    if (!date) { if (t.priority === "High") g.undatedHigh.push(t); continue; }
    if (date < today) { if (!isTimedEvent(t)) g.overdue.push(t); }
    else if (date === today) g.today.push(t);
    else if (date <= addDays(today, 7)) g.week.push(t);
    else if (date <= addDays(today, 14)) g.later.push(t);
  }
  const sort = (a: Task, b: Task) => (when(a).date ?? "9").localeCompare(when(b).date ?? "9") || ORDER[a.priority] - ORDER[b.priority] || a.title.localeCompare(b.title);
  for (const k of Object.keys(g) as (keyof typeof g)[]) g[k].sort(sort);
  return g;
}

export const taskLine = (t: Task, today: string, withDate = true): string => {
  const { date, kind } = when(t);
  const d = date && withDate ? ` <i>(${formatDay(date)}${t.scheduledTime && kind === "scheduled" ? " " + t.scheduledTime : ""}${date < today ? `, ${diffDays(today, date)}d late` : kind === "scheduled" ? ", scheduled" : ""})</i>` : "";
  const title = escapeHtml(collapse(t.title, 90));
  return `• ${t.priority === "High" ? "🔴 " : ""}${t.url ? `<a href="${escapeHtml(t.url)}">${title}</a>` : title}${d}`;
};

const HEALTH_LABEL: Record<HealthKind, string> = {
  ok: "✅ checked", no_change: "✅ checked, no changes", stale: "⚠️ stale", partial: "⚠️ partial", auth: "🔑 sign-in needed",
  rate_limit: "⏳ rate-limited", failed: "❌ check failed", not_configured: "⚪ not connected",
};
const SOURCE_LABEL = { notion: "Notion tasks", calendar: "Calendar", notices: "Notices", gmail: "Email", exams: "Exams" } as const;

/** One exam/assessment line with a countdown ("today", "tomorrow", "in 7d"). */
export const examLine = (e: ExamItem, today: string): string => {
  const n = diffDays(e.date, today);
  const rel = n === 0 ? "today" : n === 1 ? "tomorrow" : `in ${n}d`;
  const title = escapeHtml(collapse(e.title, 80));
  return `• ${e.priority === "High" ? "🔴 " : ""}${e.url ? `<a href="${escapeHtml(e.url)}">${title}</a>` : title} — ${escapeHtml(e.type ?? "Assessment")} <i>(${formatDay(e.date)}${e.time ? " " + e.time : ""}, ${rel})</i>`;
};

function ago(iso: string | null, now: Date): string {
  if (!iso) return "never";
  const h = Math.floor((now.getTime() - Date.parse(iso)) / 3600_000);
  return h < 1 ? "<1h ago" : h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export function healthLines(health: SourceHealth[], now: Date, onlyProblems: boolean): string[] {
  return health
    .filter((h) => !onlyProblems || !["ok", "no_change"].includes(h.kind))
    .map((h) => `${SOURCE_LABEL[h.source]}: ${HEALTH_LABEL[h.kind]}${h.kind === "ok" || h.kind === "no_change" ? "" : ` (last good ${ago(h.lastSuccess, now)})`}`);
}

/** Conflicts: two timed events overlapping. Returns ids of every event involved. */
export function findConflicts(events: CalEvent[]): Set<string> {
  const timed = events.filter((e) => !e.allDay).map((e) => ({ id: e.id, s: Date.parse(e.start), e: Date.parse(e.end) })).sort((a, b) => a.s - b.s);
  const bad = new Set<string>();
  for (let i = 0; i < timed.length; i++) for (let j = i + 1; j < timed.length && timed[j]!.s < timed[i]!.e; j++) { bad.add(timed[i]!.id); bad.add(timed[j]!.id); }
  return bad;
}

const eventDay = (e: CalEvent) => (e.allDay ? e.start : qatarDate(new Date(e.start)));

export function renderBrief(d: BriefData): { text: string; keyboard: Keyboard } {
  const g = groupTasks(d.tasks, d.today);
  const out: string[] = [];
  out.push(`📚 <b>Morning briefing • ${formatDay(d.today)}</b>${d.late ? "\n⏰ <i>Delivered late — an earlier stage was delayed.</i>" : ""}`);

  const problems = healthLines(d.health, d.now, true);
  if (problems.length) out.push("⚠️ <b>Heads-up</b>\n" + problems.map(escapeHtml).join("\n"));

  const dueToday = g.today.filter((t) => !isTimedEvent(t));
  const focus = [...g.overdue, ...dueToday].sort((a, b) => ORDER[a.priority] - ORDER[b.priority])[0];
  if (focus) out.push(`🎯 <b>Focus first:</b> ${escapeHtml(collapse(focus.title, 90))}`);
  else if (!d.tasksHealthy) out.push("🎯 Task list unavailable — priorities could not be computed.");

  const sec = (title: string, lines: string[]) => { if (lines.length) out.push(`${title}\n${lines.join("\n")}`); };
  const cap = (items: Task[], n: number, withDate = true) => {
    const lines = items.slice(0, n).map((t) => taskLine(t, d.today, withDate));
    if (items.length > n) lines.push(`…and ${items.length - n} more in Notion.`);
    return lines;
  };

  sec("🚨 <b>Overdue</b>", cap(g.overdue, 8));

  // Today's schedule: calendar events plus today's timed Notion events, in time order, with clash detection across both.
  const items: { ce: CalEvent; line: (clash: boolean) => string }[] = d.events.filter((e) => eventDay(e) === d.today).map((e) => ({
    ce: e,
    line: (clash) => {
      const time = e.allDay ? "All day" : `${formatQatarTime(e.start)}–${formatQatarTime(e.end)}`;
      const link = e.link ? `<a href="${escapeHtml(e.link)}">${escapeHtml(e.title)}</a>` : escapeHtml(e.title);
      return `• ${time} ${link}${e.location ? ` @ ${escapeHtml(e.location)}` : ""}${clash ? " ⚠️ clash" : ""}`;
    },
  }));
  for (const t of g.today.filter(isTimedEvent)) {
    const title = escapeHtml(collapse(t.title, 90));
    items.push({
      ce: { id: t.id, title: t.title, start: qatarInstant(d.today, t.scheduledTime!).toISOString(), end: qatarInstant(d.today, t.scheduledEnd ?? t.scheduledTime!, t.scheduledEnd ? 0 : 30).toISOString(), allDay: false },
      line: (clash) => `• ${t.scheduledEnd ? `${t.scheduledTime}–${t.scheduledEnd}` : t.scheduledTime} 🗓 ${t.url ? `<a href="${escapeHtml(t.url)}">${title}</a>` : title}${clash ? " ⚠️ clash" : ""}`,
    });
  }
  items.sort((a, b) => Date.parse(a.ce.start) - Date.parse(b.ce.start));
  if (items.length) {
    const conflicts = findConflicts(items.map((i) => i.ce));
    out.push("📅 <b>Today's schedule</b>\n" + items.map((i) => i.line(conflicts.has(i.ce.id))).join("\n"));
  } else if (d.health.find((h) => h.source === "calendar")?.kind === "not_configured") {
    // stay quiet: surfaced under Heads-up
  } else if (!problems.some((p) => p.startsWith("Calendar"))) out.push("📅 <b>Today's schedule</b>\nNothing scheduled.");

  sec("📍 <b>Due today</b>", cap(dueToday, 8, false));

  const upcomingEvents = d.events.filter((e) => { const dd = eventDay(e); return dd > d.today && dd <= addDays(d.today, 7); }).slice(0, 6);
  sec("🗓 <b>Next 7 days</b>", [
    ...cap(g.week, 10),
    ...upcomingEvents.map((e) => `• 📆 ${escapeHtml(collapse(e.title, 70))} <i>(${formatDay(eventDay(e))}${e.allDay ? "" : " " + formatQatarTime(e.start)})</i>`),
  ]);

  const exams = d.exams.filter((e) => e.date >= d.today && e.date <= addDays(d.today, 14))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? "").localeCompare(b.time ?? ""));
  if (exams.length) {
    const lines = exams.slice(0, 6).map((e) => examLine(e, d.today));
    if (exams.length > 6) lines.push(`…and ${exams.length - 6} more in Notion.`);
    out.push(`📝 <b>Exams &amp; assessments</b>\n${lines.join("\n")}`);
  }

  if (d.emails.length) {
    out.push("📧 <b>Important email</b>\n" + d.emails.slice(0, 5).map((m) =>
      `• ${m.needsResponse ? "↩️ " : ""}<a href="${escapeHtml(m.link)}">${escapeHtml(collapse(m.subject, 80))}</a> <i>(${escapeHtml(m.domain)})</i>`).join("\n"));
  }

  if (d.notices.fresh.length || d.notices.upcoming.length || d.notices.removed) {
    const lines = d.notices.fresh.slice(0, 5).map((n) => `• ${n.amended ? "✏️ updated: " : "🆕 "}<b>${escapeHtml(collapse(n.topic, 60))}</b> — ${escapeHtml(collapse(n.summary, 110))}`);
    if (d.notices.removed) lines.push(`• 🗑 ${d.notices.removed} notice(s) removed from the document`);
    for (const u of d.notices.upcoming.slice(0, 4)) lines.push(`• 📌 ${escapeHtml(collapse(u.topic, 60))} <i>(${formatDay(u.date)})</i>`);
    out.push(`📣 <b>School notices</b>\n${lines.join("\n")}\n<a href="${escapeHtml(d.noticesUrl)}">Open notices document</a>`);
  }

  if (d.review.length) {
    out.push("❓ <b>Needs your review</b>\n" + d.review.slice(0, 4).map((r) =>
      `• ${escapeHtml(collapse(r.title, 80))}${r.due ? ` <i>(${formatDay(r.due)})</i>` : ""}${r.note ? ` — ${escapeHtml(collapse(r.note, 60))}` : ""}`).join("\n"));
  }

  sec("🔭 <b>8–14 days ahead</b>", cap(g.later, 6));
  sec("⚠️ <b>High priority, no date</b>", cap(g.undatedHigh, 4, false));

  if (![g.overdue, g.today, g.week, g.later, g.undatedHigh].some((x) => x.length) && d.tasksHealthy) out.push("✨ No overdue or dated tasks in the next 14 days.");

  const okLines = healthLines(d.health, d.now, false);
  out.push(`<i>Sources — ${okLines.map(escapeHtml).join(" · ")}</i>\n<a href="${escapeHtml(d.notionUrl)}">Master Tasks</a>`);

  // Done buttons: use the legacy `d:<page id>` payload so buttons on older messages keep working.
  const picks = [...g.today, ...g.overdue, ...g.week, ...g.undatedHigh].filter((t) => t.id.length <= 36).slice(0, 8);
  const keyboard: Keyboard = picks.map((t) => [{ text: `✅ Done: ${collapse(t.title, 38)}`, callback_data: `d:${t.id}` }]);
  for (const r of d.review.slice(0, 2)) keyboard.push([{ text: `➕ Add: ${collapse(r.title, 28)}`, callback_data: `a:${r.id}` }, { text: "✖ Dismiss", callback_data: `z:${r.id}` }]);
  keyboard.push([{ text: "🔄 Refresh", callback_data: "r" }, { text: "📋 Tasks", callback_data: "t:0" }, { text: "📅 Week", callback_data: "w" }]);
  return { text: out.join("\n\n"), keyboard };
}

export async function loadBriefData(env: Env, now: Date, late: boolean): Promise<BriefData> {
  const today = qatarDate(now);
  const rows = await all<{ page_id: string; title: string; due: string | null; scheduled: string | null; scheduled_time: string | null; scheduled_end: string | null; priority: Priority; url: string | null }>(
    env.DB, "SELECT page_id,title,due,scheduled,scheduled_time,scheduled_end,priority,url FROM task_cache");
  const tasks: Task[] = rows.map((r) => ({ id: r.page_id, title: r.title, due: r.due, scheduled: r.scheduled, scheduledTime: r.scheduled_time, scheduledEnd: r.scheduled_end, priority: r.priority, url: r.url ?? undefined }));
  const health = await loadHealth(env.DB, now);
  const snap = async (s: string) => (await env.DB.prepare("SELECT payload FROM snapshots WHERE source=?").bind(s).first<{ payload: string }>())?.payload;
  const events = JSON.parse((await snap("calendar")) ?? "[]") as CalEvent[];
  const exams = JSON.parse((await snap("exams")) ?? "[]") as ExamItem[];

  const notices = await activeNotices(env.DB);
  // Fresh = not yet announced, or announced in today's own briefing (so /brief re-runs stay consistent).
  const fresh = notices.filter((n) => n.announced_on === null || n.announced_on === today);
  const upcoming = notices.flatMap((n) => extractUpcoming({ topic: n.topic, summary: n.summary }, today)).sort((a, b) => a.date.localeCompare(b.date));
  const amendedKeys = new Set((await all<{ notice_key: string }>(env.DB, "SELECT notice_key FROM notices WHERE status='superseded'")).map((r) => r.notice_key));
  const emails = (await all<{ subject: string; from_domain: string; link: string; needs_response: number }>(
    env.DB, "SELECT subject,from_domain,link,needs_response FROM emails WHERE relevance='important' AND processed_at >= ? ORDER BY needs_response DESC, received_at DESC LIMIT 5",
    new Date(now.getTime() - 36 * 3600_000).toISOString())).map((e) => ({ subject: e.subject, domain: e.from_domain, link: e.link, needsResponse: !!e.needs_response }));
  const review = (await pendingReview(env.DB, 4)).map((r) => ({ id: r.id, title: r.title, due: r.due_date, note: r.note, link: r.link }));
  const removed = (await env.DB.prepare("SELECT COUNT(*) AS n FROM notices WHERE status='removed' AND last_seen >= ?").bind(new Date(now.getTime() - 36 * 3600_000).toISOString()).first<{ n: number }>())?.n ?? 0;

  return {
    now, today, tasks, tasksHealthy: !!health.find((h) => h.source === "notion")?.lastSuccess, events, exams, late, health, emails, review,
    notices: {
      fresh: fresh.map((n) => ({ topic: n.topic, date: n.date_text, summary: n.summary, amended: amendedKeys.has(`${n.date_text}|${n.staff}|${n.topic}`.toLowerCase().replace(/\s+/g, " ").trim()) })),
      upcoming: upcoming.slice(0, 6), removed,
    },
    noticesUrl: `https://docs.google.com/document/d/${env.NOTICES_DOC_ID}/edit`, notionUrl: env.NOTION_DB_URL,
  };
}
