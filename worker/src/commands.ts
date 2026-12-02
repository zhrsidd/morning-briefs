import { aiUsageToday } from "./ai";
import { examLine, groupTasks, healthLines, taskLine, loadBriefData, renderBrief } from "./brief";
import { all, one, run } from "./db";
import { ApiError } from "./http";
import * as notion from "./notion";
import { aiIntent, parseAddText, parseNatural, scoreMatch, type Intent } from "./nl";
import { analyseStage, collectStage, syncStage } from "./stages";
import { loadSettings, setAiEnabled, setBriefTime } from "./settings";
import { activeNotices, extractUpcoming } from "./sources/notices";
import { loadHealth } from "./sources/health";
import { answerCallback as ackCb, editKeyboard as editKb, editMessage as editMsg, isAuthorized, sendMessage, splitMessage, type Keyboard, type TgUpdate } from "./telegram";
import { addDays, formatDay, formatQatarTime, parseNaturalDate, qatarDate, qatarInstant } from "./time";
import type { CalEvent, Env, ExamItem, Task } from "./types";
import { collapse, escapeHtml, randomToken } from "./util";

export interface CmdDeps { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: Date }
const PAGE = 8;

const reply = async (env: Env, text: string, kb?: Keyboard, deps: CmdDeps = {}) => {
  for (const [i, part] of splitMessage(text).entries()) await sendMessage(env, part, i === splitMessage(text).length - 1 ? kb : undefined, deps);
};

/** Live tasks with a cache fallback, so commands still work (and say so) when Notion is down. */
async function tasksNow(env: Env, deps: CmdDeps): Promise<{ tasks: Task[]; cached: boolean }> {
  try {
    return { tasks: await notion.queryActiveTasks({ env, fetchImpl: deps.fetchImpl, sleep: deps.sleep }), cached: false };
  } catch {
    const rows = await all<{ page_id: string; title: string; due: string | null; scheduled: string | null; scheduled_time: string | null; scheduled_end: string | null; priority: Task["priority"]; url: string | null }>(env.DB, "SELECT page_id,title,due,scheduled,scheduled_time,scheduled_end,priority,url FROM task_cache");
    return { tasks: rows.map((r) => ({ id: r.page_id, title: r.title, due: r.due, scheduled: r.scheduled, scheduledTime: r.scheduled_time, scheduledEnd: r.scheduled_end, priority: r.priority, url: r.url ?? undefined })), cached: true };
  }
}
const cachedNote = (c: boolean) => (c ? "\n⚠️ <i>Notion unreachable — showing last saved copy.</i>" : "");

function tasksPage(tasks: Task[], page: number, today: string) {
  const g = groupTasks(tasks, today);
  const ordered = [...g.overdue, ...g.today, ...g.week, ...g.later, ...g.undatedHigh];
  const slice = ordered.slice(page * PAGE, page * PAGE + PAGE);
  const text = ordered.length
    ? `📋 <b>Active tasks</b> (${page * PAGE + 1}–${page * PAGE + slice.length} of ${ordered.length})\n` + slice.map((t) => taskLine(t, today)).join("\n")
    : "📋 No active dated tasks.";
  const kb: Keyboard = slice.map((t) => [{ text: `✅ ${collapse(t.title, 40)}`, callback_data: `d:${t.id}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: "◀ Prev", callback_data: `t:${page - 1}` });
  if ((page + 1) * PAGE < ordered.length) nav.push({ text: "Next ▶", callback_data: `t:${page + 1}` });
  if (nav.length) kb.push(nav);
  return { text, kb };
}

async function savePending(env: Env, action: unknown, now: Date): Promise<string> {
  const token = randomToken(6);
  await run(env.DB, "INSERT INTO pending_actions (token,action_json,expires_at) VALUES (?,?,?)", token, JSON.stringify(action), new Date(now.getTime() + 10 * 60_000).toISOString());
  return token;
}

const confirmKb = (token: string): Keyboard => [[{ text: "✅ Confirm", callback_data: `c:${token}` }, { text: "✖ Cancel", callback_data: `n:${token}` }]];

async function runRefresh(env: Env, now: Date, deps: CmdDeps) {
  const ctx = { env, now, fetchImpl: deps.fetchImpl, sleep: deps.sleep };
  await collectStage(ctx); await analyseStage(ctx); await syncStage(ctx);
  const data = await loadBriefData(env, now, false);
  return renderBrief(data);
}

async function sendBrief(env: Env, now: Date, deps: CmdDeps) {
  const { text, keyboard } = await runRefresh(env, now, deps);
  await reply(env, text, keyboard, deps); // manual briefs are separate messages and never touch the scheduled run's state
}

function findMatches(tasks: Task[], query: string): Task[] {
  return tasks.map((t) => ({ t, s: scoreMatch(query, t.title) })).filter((x) => x.s >= 0.6).sort((a, b) => b.s - a.s).map((x) => x.t);
}

async function doDone(env: Env, query: string, now: Date, deps: CmdDeps) {
  const { tasks } = await tasksNow(env, deps);
  const m = findMatches(tasks, query);
  if (!m.length) return reply(env, `I couldn't find an active task matching “${escapeHtml(query)}”. Try /tasks.`, undefined, deps);
  if (m.length === 1) {
    const token = await savePending(env, { type: "done", id: m[0]!.id, title: m[0]!.title }, now);
    return reply(env, `Mark this done?\n<b>${escapeHtml(m[0]!.title)}</b>`, confirmKb(token), deps);
  }
  return reply(env, `Several tasks match “${escapeHtml(query)}” — tap the one you finished:`, m.slice(0, 6).map((t) => [{ text: `✅ ${collapse(t.title, 44)}`, callback_data: `d:${t.id}` }]), deps);
}

async function doSnooze(env: Env, i: Extract<Intent, { type: "snooze" }>, now: Date, today: string, deps: CmdDeps) {
  const due = i.due ?? (i.dueText ? null : addDays(today, 1));
  if (!due) return reply(env, `I couldn't understand the date “${escapeHtml(i.dueText ?? "")}”. Try “tomorrow”, “Thursday” or “15 Dec”.`, undefined, deps);
  const { tasks } = await tasksNow(env, deps);
  const m = findMatches(tasks, i.query);
  if (!m.length) return reply(env, `No active task matches “${escapeHtml(i.query)}”.`, undefined, deps);
  if (m.length > 1) {
    const kb = await Promise.all(m.slice(0, 5).map(async (t) => [{ text: collapse(t.title, 44), callback_data: `c:${await savePending(env, { type: "snooze", id: t.id, title: t.title, due }, now)}` }]));
    return reply(env, `Which task should move to <b>${formatDay(due)}</b>?`, kb, deps);
  }
  const token = await savePending(env, { type: "snooze", id: m[0]!.id, title: m[0]!.title, due }, now);
  return reply(env, `Move <b>${escapeHtml(m[0]!.title)}</b> to <b>${formatDay(due)}</b>?`, confirmKb(token), deps);
}

async function doAdd(env: Env, i: Extract<Intent, { type: "add" }>, now: Date, deps: CmdDeps) {
  if (i.dueText && !i.due) {
    const token = await savePending(env, { type: "add", title: i.title, due: null, priority: i.priority }, now);
    return reply(env, `I couldn't understand the date “${escapeHtml(i.dueText)}”. Add <b>${escapeHtml(i.title)}</b> with no due date?`, confirmKb(token), deps);
  }
  const page = await notion.createTask({ env, fetchImpl: deps.fetchImpl, sleep: deps.sleep }, { title: i.title, due: i.due, priority: i.priority, status: "To Do" });
  return reply(env, `➕ Added <b>${escapeHtml(i.title)}</b>${i.due ? ` — due ${formatDay(i.due)}` : ""}${i.priority !== "Medium" ? ` (${i.priority})` : ""}.`, [[{ text: "✅ Done", callback_data: `d:${page.id}` }]], deps);
}

interface ScheduleArgs { title: string; date: string; start: string; end: string | null; taskType: string }
const qatarIso = (date: string, hm: string) => `${date}T${hm}:00+03:00`;

/** Things already in that window: timed calendar events (last snapshot) and other timed Notion events. Informational only. */
async function scheduleClashes(env: Env, a: ScheduleArgs): Promise<string[]> {
  const s0 = qatarInstant(a.date, a.start).getTime();
  const e0 = a.end ? qatarInstant(a.date, a.end).getTime() : s0 + 30 * 60_000;
  const hit = (s: number, e: number) => s < e0 && e > s0;
  const out: string[] = [];
  const snap = await env.DB.prepare("SELECT payload FROM snapshots WHERE source='calendar'").first<{ payload: string }>();
  for (const e of JSON.parse(snap?.payload ?? "[]") as CalEvent[]) {
    if (e.allDay) continue;
    if (hit(Date.parse(e.start), Date.parse(e.end))) out.push(`${e.title} (${formatQatarTime(e.start)}–${formatQatarTime(e.end)})`);
  }
  const rows = await all<{ title: string; scheduled_time: string; scheduled_end: string | null }>(env.DB,
    "SELECT title,scheduled_time,scheduled_end FROM task_cache WHERE scheduled=? AND scheduled_time IS NOT NULL AND due IS NULL", a.date);
  for (const r of rows) {
    const s = qatarInstant(a.date, r.scheduled_time).getTime();
    if (hit(s, r.scheduled_end ? qatarInstant(a.date, r.scheduled_end).getTime() : s + 30 * 60_000)) out.push(`${r.title} (${r.scheduled_time}${r.scheduled_end ? "–" + r.scheduled_end : ""})`);
  }
  return out;
}

/** Creates the Master Tasks entry (create-only; never edits or deletes) with a timed Scheduled Date. */
async function createScheduled(env: Env, a: ScheduleArgs, deps: CmdDeps) {
  const clashes = await scheduleClashes(env, a);
  const page = await notion.createTask({ env, fetchImpl: deps.fetchImpl, sleep: deps.sleep }, {
    title: a.title, due: null, priority: "Medium", status: "To Do", taskType: a.taskType,
    scheduled: { start: qatarIso(a.date, a.start), ...(a.end ? { end: qatarIso(a.date, a.end) } : {}) },
  });
  return { page, clashes };
}

const whenText = (a: ScheduleArgs) => `${formatDay(a.date)} ${a.start}${a.end ? "–" + a.end : ""}`;

async function doSchedule(env: Env, i: Extract<Intent, { type: "schedule" }>, now: Date, deps: CmdDeps) {
  if (!i.date) return reply(env, `I couldn't understand the day “${escapeHtml(i.dateText ?? "")}”. Try e.g. “… tomorrow at 3pm” or “… on Thursday 14:30”.`, undefined, deps);
  const a: ScheduleArgs = { title: i.title, date: i.date, start: i.start, end: i.end, taskType: i.taskType };
  // A time that has already passed is far more likely a typo than intent: ask before writing anything.
  if (qatarInstant(a.date, a.start).getTime() < now.getTime() - 5 * 60_000) {
    const token = await savePending(env, { type: "schedule", ...a }, now);
    return reply(env, `That time has already passed (${whenText(a)}). Schedule <b>${escapeHtml(a.title)}</b> anyway?`, confirmKb(token), deps);
  }
  const { page, clashes } = await createScheduled(env, a, deps);
  return reply(env, `🗓 Scheduled <b>${escapeHtml(a.title)}</b> — ${whenText(a)}.\nSaved to Notion (Master Tasks${a.taskType === "Meeting" ? ", type Meeting" : ""}).` +
    (clashes.length ? `\n⚠️ Clashes with: ${escapeHtml(clashes.join("; "))}` : "") + (page.url ? `\n<a href="${escapeHtml(page.url)}">Open in Notion</a>` : ""), undefined, deps);
}

async function execPending(env: Env, token: string, deps: CmdDeps): Promise<string> {
  const row = await one<{ action_json: string; expires_at: string }>(env.DB, "SELECT action_json,expires_at FROM pending_actions WHERE token=?", token);
  // Single-use: only the invocation whose DELETE changes a row may execute.
  if (!row || (await run(env.DB, "DELETE FROM pending_actions WHERE token=?", token)) !== 1) return "That confirmation expired or was already used.";
  if (Date.parse(row.expires_at) < (deps.now ?? new Date()).getTime()) return "That confirmation expired.";
  const a = JSON.parse(row.action_json) as { type: string; id?: string; title: string; due?: string | null; priority?: Task["priority"] };
  const nctx = { env, fetchImpl: deps.fetchImpl, sleep: deps.sleep };
  if (a.type === "done" && a.id) {
    const r = await notion.completeTask(nctx, a.id);
    return r === "not_found" ? "Task not found in Master Tasks." : r === "already_done" ? "Already completed." : `✅ Done: ${a.title}`;
  }
  if (a.type === "snooze" && a.id && a.due) return (await notion.setDueDate(nctx, a.id, a.due)) === "ok" ? `📆 Moved “${a.title}” to ${formatDay(a.due)}.` : "Task not found.";
  if (a.type === "schedule") {
    const sa = a as unknown as ScheduleArgs;
    const { clashes } = await createScheduled(env, sa, deps);
    return `🗓 Scheduled “${sa.title}” — ${whenText(sa)}.` + (clashes.length ? ` Clashes with: ${clashes.join("; ")}.` : "");
  }
  if (a.type === "add") { await notion.createTask(nctx, { title: a.title, due: a.due ?? null, priority: a.priority ?? "Medium", status: "To Do" }); return `➕ Added “${a.title}”.`; }
  return "Unknown action.";
}

const HELP = [
  "<b>Commands</b>",
  "/brief — fresh briefing now", "/today — today's tasks &amp; schedule", "/week — next 7 days", "/tasks — active tasks",
  "/notices — latest school notices", "/email — important email", "/add &lt;task&gt; [by date] [!high] — create a task",
  "/done &lt;text&gt; — complete a task", "/snooze &lt;text&gt; [to date] — reschedule", "/status — health &amp; delivery",
  "/settings — preferences", "", "You can also just write: “remind me to finish physics by Thursday”, “what assessments do I have next week?”, “what emails need a response?”, “move maths practice to tomorrow”, “I have a meeting with Mr Smith at 11:40 tomorrow” (adds it to your Notion calendar).",
].join("\n");

async function showToday(env: Env, now: Date, deps: CmdDeps) {
  const today = qatarDate(now);
  const { tasks, cached } = await tasksNow(env, deps);
  const g = groupTasks(tasks, today);
  const data = await loadBriefData(env, now, false);
  const ev = data.events.filter((e) => (e.allDay ? e.start : qatarDate(new Date(e.start))) === today);
  const lines = [`📍 <b>Today • ${formatDay(today)}</b>${cachedNote(cached)}`];
  if (g.overdue.length) lines.push("🚨 Overdue\n" + g.overdue.slice(0, 8).map((t) => taskLine(t, today)).join("\n"));
  lines.push(g.today.length ? "Due today\n" + g.today.map((t) => taskLine(t, today, false)).join("\n") : "Nothing due today.");
  if (ev.length) lines.push("📅 Schedule\n" + ev.map((e) => `• ${e.allDay ? "All day" : new Date(Date.parse(e.start) + 3 * 3600_000).toISOString().slice(11, 16)} ${escapeHtml(e.title)}${e.location ? ` @ ${escapeHtml(e.location)}` : ""}`).join("\n"));
  const kb = [...g.today, ...g.overdue].slice(0, 8).map((t) => [{ text: `✅ ${collapse(t.title, 40)}`, callback_data: `d:${t.id}` }]);
  await reply(env, lines.join("\n\n"), kb, deps);
}

async function showWeek(env: Env, now: Date, deps: CmdDeps, onlyAssess = false, nextWeek = false) {
  const today = qatarDate(now);
  const from = nextWeek ? addDays(today, 7 - ((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7)) : today; // next Monday
  const to = nextWeek ? addDays(from, 6) : addDays(today, 7);
  const { tasks, cached } = await tasksNow(env, deps);
  const re = /\b(test|exam|assess|quiz|coursework|essay|presentation|paper|mock|deadline)\b/i;
  const inRange = tasks.filter((t) => { const d = t.due ?? t.scheduled; return d && d >= from && d <= to && (!onlyAssess || re.test(t.title)); })
    .sort((a, b) => (a.due ?? a.scheduled ?? "").localeCompare(b.due ?? b.scheduled ?? ""));
  // Assessments also come from the Exams & Assessments database (last good snapshot; read-only, no live call here).
  const exams = onlyAssess
    ? (JSON.parse((await env.DB.prepare("SELECT payload FROM snapshots WHERE source='exams'").first<{ payload: string }>())?.payload ?? "[]") as ExamItem[])
        .filter((e) => e.date >= from && e.date <= to).sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? "").localeCompare(b.time ?? ""))
    : [];
  const title = onlyAssess ? `🧪 <b>Assessments & deadlines ${formatDay(from)} – ${formatDay(to)}</b>` : `🗓 <b>Next 7 days</b>`;
  const lines = [...exams.map((e) => examLine(e, today)), ...inRange.map((t) => taskLine(t, today))];
  await reply(env, `${title}${cachedNote(cached)}\n` + (lines.length ? lines.join("\n") : "Nothing found."), inRange.slice(0, 6).map((t) => [{ text: `✅ ${collapse(t.title, 40)}`, callback_data: `d:${t.id}` }]), deps);
}

async function showEmail(env: Env, deps: CmdDeps) {
  const emails = await all<{ subject: string; from_domain: string; link: string; needs_response: number }>(env.DB, "SELECT subject,from_domain,link,needs_response FROM emails WHERE relevance='important' ORDER BY needs_response DESC, received_at DESC LIMIT 8");
  const h = (await loadHealth(env.DB, new Date())).find((x) => x.source === "gmail");
  const warn = h && !["ok", "no_change"].includes(h.kind) ? `\n⚠️ <i>Email check: ${h.kind.replace("_", " ")}.</i>` : "";
  await reply(env, `📧 <b>Important email</b>${warn}\n` + (emails.length ? emails.map((e) => `• ${e.needs_response ? "↩️ " : ""}<a href="${escapeHtml(e.link)}">${escapeHtml(collapse(e.subject, 80))}</a> <i>(${escapeHtml(e.from_domain)})</i>`).join("\n") : "Nothing important found recently."), undefined, deps);
}

async function showNotices(env: Env, now: Date, deps: CmdDeps) {
  const n = (await activeNotices(env.DB)).slice(0, 6);
  const today = qatarDate(now);
  const up = n.flatMap((x) => extractUpcoming({ topic: x.topic, summary: x.summary }, today));
  await reply(env, "📣 <b>Latest notices</b>\n" + (n.length ? n.map((x) => `• <b>${escapeHtml(collapse(x.topic, 60))}</b> <i>(${escapeHtml(x.date_text)})</i> — ${escapeHtml(collapse(x.summary, 140))}`).join("\n") : "No notices stored yet.") +
    (up.length ? "\n\n📌 Coming up\n" + up.map((u) => `• ${escapeHtml(u.topic)} (${formatDay(u.date)})`).join("\n") : "") +
    `\n<a href="https://docs.google.com/document/d/${env.NOTICES_DOC_ID}/edit">Open document</a>`, undefined, deps);
}

async function showStatus(env: Env, now: Date, deps: CmdDeps) {
  const s = await loadSettings(env);
  const today = qatarDate(now);
  const run_ = await one<{ delivery_state: string; delivered_at: string | null }>(env.DB, "SELECT delivery_state,delivered_at FROM briefing_runs WHERE run_date=?", today);
  const stages = await all<{ stage: string; status: string; attempts: number }>(env.DB, "SELECT stage,status,attempts FROM stage_runs WHERE run_date=?", today);
  const ai = await aiUsageToday(env.DB, now);
  const errors = (await one<{ n: number }>(env.DB, "SELECT COUNT(*) n FROM error_log WHERE at >= ?", new Date(now.getTime() - 86400_000).toISOString()))?.n ?? 0;
  const health = healthLines(await loadHealth(env.DB, now), now, false);
  await reply(env, [
    `🩺 <b>Status</b>`, `Mode: <b>${s.deliveryMode}</b> • brief at ${s.briefTime} Qatar • AI ${s.aiEnabled ? "on" : "off"} (${ai.est_neurons}/${s.aiDailyNeuronBudget} est. neurons today)`,
    `Today's briefing: <b>${run_?.delivery_state ?? "not started"}</b>${run_?.delivered_at ? ` (${run_.delivered_at.slice(11, 16)}Z)` : ""}`,
    stages.length ? "Stages: " + stages.map((x) => `${x.stage} ${x.status}${x.attempts > 1 ? `×${x.attempts}` : ""}`).join(" · ") : "Stages: not started",
    health.map(escapeHtml).join("\n"), `Errors (24h): ${errors}`,
  ].join("\n"), undefined, deps);
}

async function showSettings(env: Env, deps: CmdDeps) {
  const s = await loadSettings(env);
  await reply(env, `⚙️ <b>Settings</b>\nBriefing time: <b>${s.briefTime}</b> (Qatar) — change: <code>/settings time 06:30</code>\nAI assistance: <b>${s.aiEnabled ? "on" : "off"}</b>\nDelivery mode: <b>${s.deliveryMode}</b>\n\nAI is off by default. When on, short email snippets and notice text are sent to Cloudflare Workers AI (no retention, no training).`,
    [[{ text: s.aiEnabled ? "Turn AI off" : "Turn AI on", callback_data: `s:ai:${s.aiEnabled ? 0 : 1}` }]], deps);
}

async function handleSettings(env: Env, args: string, deps: CmdDeps) {
  const m = /^time\s+(\d{1,2}:\d{2})$/i.exec(args.trim());
  if (m) {
    const hm = m[1]!.padStart(5, "0");
    const err = await setBriefTime(env, hm);
    return reply(env, err ?? `✅ Briefing time set to ${hm} Qatar. Takes effect from the next run.`, undefined, deps);
  }
  const a = /^ai\s+(on|off)$/i.exec(args.trim());
  if (a) { await setAiEnabled(env, a[1]!.toLowerCase() === "on"); return reply(env, `AI assistance ${a[1]!.toLowerCase()}.`, undefined, deps); }
  return showSettings(env, deps);
}

async function runIntent(env: Env, i: Intent, now: Date, deps: CmdDeps) {
  const today = qatarDate(now);
  switch (i.type) {
    case "add": return doAdd(env, i, now, deps);
    case "done": return doDone(env, i.query, now, deps);
    case "snooze": return doSnooze(env, i, now, today, deps);
    case "schedule": return doSchedule(env, i, now, deps);
    case "week": return showWeek(env, now, deps);
    case "assessments": return showWeek(env, now, deps, true, i.range === "next_week");
    case "today": return showToday(env, now, deps);
    case "tasks": { const { tasks, cached } = await tasksNow(env, deps); const p = tasksPage(tasks, 0, today); return reply(env, p.text + cachedNote(cached), p.kb, deps); }
    case "notices": return showNotices(env, now, deps);
    case "email": return showEmail(env, deps);
    case "status": return showStatus(env, now, deps);
    case "brief": return sendBrief(env, now, deps);
    case "help": return reply(env, HELP, undefined, deps);
  }
}

async function handleText(env: Env, text: string, now: Date, deps: CmdDeps) {
  const today = qatarDate(now);
  const cmd = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (cmd) {
    const name = cmd[1]!.toLowerCase();
    const args = (cmd[2] ?? "").trim();
    switch (name) {
      case "start": case "help": return reply(env, HELP, undefined, deps);
      case "brief": return sendBrief(env, now, deps);
      case "today": return showToday(env, now, deps);
      case "week": return showWeek(env, now, deps);
      case "tasks": return runIntent(env, { type: "tasks" }, now, deps);
      case "notices": return showNotices(env, now, deps);
      case "email": return showEmail(env, deps);
      case "status": return showStatus(env, now, deps);
      case "settings": return handleSettings(env, args, deps);
      case "add": { const i = args ? parseAddText(args, today) : null; return i ? doAdd(env, i, now, deps) : reply(env, "Usage: /add finish physics by Thursday !high", undefined, deps); }
      case "done": return args ? doDone(env, args, now, deps) : reply(env, "Usage: /done <part of the task name>", undefined, deps);
      case "snooze": {
        const m = /^(.+?)(?:\s+(?:to|until|till|for)\s+(.+))?$/i.exec(args);
        if (!m) return reply(env, "Usage: /snooze maths practice to tomorrow", undefined, deps);
        return doSnooze(env, { type: "snooze", query: m[1]!, dueText: m[2] ?? null, due: m[2] ? parseNaturalDate(m[2], today) : null }, now, today, deps);
      }
      default: return reply(env, "Unknown command. /help lists what I can do.", undefined, deps);
    }
  }
  const det = parseNatural(text, today);
  if (det) return runIntent(env, det, now, deps);
  const ai = await aiIntent(env, await loadSettings(env), now, today, text);
  if (ai) return runIntent(env, ai, now, deps);
  return reply(env, "I didn't understand that. Try /help, or e.g. “remind me to finish physics by Thursday”.", undefined, deps);
}

async function handleCallback(env: Env, q: NonNullable<TgUpdate["callback_query"]>, now: Date, deps: CmdDeps) {
  const data = q.data ?? "";
  const mid = q.message?.message_id;
  const nctx = { env, fetchImpl: deps.fetchImpl, sleep: deps.sleep };
  // Bind the injected fetch/sleep so every Telegram call in this handler is testable and uses one code path.
  const answerCallback = (e: Env, id: string, text: string, alert = false) => ackCb(e, id, text, alert, deps);
  const editMessage = (e: Env, m: number, text: string, kb?: Keyboard) => editMsg(e, m, text, kb, deps);
  const [kind, ...rest] = data.split(":");
  const arg = rest.join(":");
  try {
    if (kind === "x") return void (await answerCallback(env, q.id, "Already completed."));
    if (kind === "d" && notion.isPageId(arg)) {
      const r = await notion.completeTask(nctx, arg);
      if (r === "not_found") return void (await answerCallback(env, q.id, "Task is not in your Master Tasks.", true));
      await run(env.DB, "DELETE FROM task_cache WHERE page_id=?", arg);
      await answerCallback(env, q.id, r === "done" ? "Marked Done in Notion." : "Already completed in Notion.");
      if (mid) await refreshButtons(env, q, arg, deps);
      return;
    }
    if (kind === "r") { await answerCallback(env, q.id, "Refreshing…"); return sendBrief(env, now, deps); }
    if (kind === "w") { await answerCallback(env, q.id, ""); return showWeek(env, now, deps); }
    if (kind === "t") {
      const { tasks, cached } = await tasksNow(env, deps);
      const p = tasksPage(tasks, Math.max(0, Number(arg) || 0), qatarDate(now));
      await answerCallback(env, q.id, "");
      return void (mid ? await editMessage(env, mid, p.text + cachedNote(cached), p.kb) : reply(env, p.text, p.kb, deps));
    }
    if (kind === "c") { const out = await execPending(env, arg, { ...deps, now }); await answerCallback(env, q.id, out.slice(0, 190), false); if (mid) await editMessage(env, mid, escapeHtml(out)); return; }
    if (kind === "n") { await run(env.DB, "DELETE FROM pending_actions WHERE token=?", arg); await answerCallback(env, q.id, "Cancelled."); if (mid) await editMessage(env, mid, "Cancelled."); return; }
    if ((kind === "a" || kind === "z") && /^\d+$/.test(arg)) {
      const st = kind === "a" ? "approved" : "dismissed";
      const n = await run(env.DB, "UPDATE obligations SET status=?, updated_at=? WHERE id=? AND status IN ('pending_review','needs_attention')", st, now.toISOString(), Number(arg));
      await answerCallback(env, q.id, n ? (kind === "a" ? "Approved — adding to Notion." : "Dismissed.") : "Already handled.");
      if (n && kind === "a") await syncStage({ env, now, fetchImpl: deps.fetchImpl, sleep: deps.sleep });
      return;
    }
    if (kind === "s" && rest[0] === "ai") { await setAiEnabled(env, rest[1] === "1"); await answerCallback(env, q.id, `AI ${rest[1] === "1" ? "on" : "off"}.`); return; }
    await answerCallback(env, q.id, "Unknown button.", true);
  } catch (e) {
    await answerCallback(env, q.id, e instanceof ApiError && e.cls === "auth" ? "Notion rejected the request (check integration access)." : "Could not complete that. Please retry.", true);
  }
}

/** Turn the pressed Done button into “Completed” (same `x:` payload as the legacy handler) and keep the others. */
async function refreshButtons(env: Env, q: NonNullable<TgUpdate["callback_query"]>, id: string, deps: CmdDeps) {
  const rows = q.message?.reply_markup?.inline_keyboard ?? [];
  const next = rows.map((r) => r.map((b) => (b.callback_data === `d:${id}` ? { text: "✅ Completed", callback_data: `x:${id}` } : b)));
  if (q.message?.message_id && rows.length) await editKb(env, q.message.message_id, next, deps).catch(() => undefined);
}

/** Entry point for every Telegram update. Authorisation and de-duplication happen before anything else. */
export async function handleUpdate(env: Env, u: TgUpdate, deps: CmdDeps = {}): Promise<"ignored" | "duplicate" | "handled"> {
  if (!isAuthorized(env, u)) return "ignored";
  const fresh = await run(env.DB, "INSERT OR IGNORE INTO processed_updates (update_id,at) VALUES (?,?)", u.update_id, new Date().toISOString());
  if (fresh === 0) return "duplicate";
  const now = deps.now ?? new Date();
  if (u.callback_query) await handleCallback(env, u.callback_query, now, deps);
  else if (u.message?.text) {
    try { await handleText(env, u.message.text, now, deps); }
    catch (e) { await reply(env, e instanceof ApiError ? `⚠️ ${escapeHtml(e.message)}` : "⚠️ Something went wrong. Please try again.", undefined, deps); }
  }
  return "handled";
}
