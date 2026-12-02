import { aiJson, SYSTEM_GUARD, wrapUntrusted } from "./ai";
import type { Settings } from "./settings";
import { parseNaturalDate } from "./time";
import type { Env, Priority } from "./types";
import { collapse } from "./util";

export type Intent =
  | { type: "add"; title: string; dueText: string | null; due: string | null; priority: Priority }
  | { type: "done"; query: string }
  | { type: "snooze"; query: string; dueText: string | null; due: string | null }
  | { type: "week" | "today" | "tasks" | "notices" | "email" | "status" | "help" | "brief" }
  | { type: "assessments"; range: "week" | "next_week" }
  /** A timed calendar-like entry (meeting, appointment, session). `date` is null when the day could not be understood. */
  | { type: "schedule"; title: string; date: string | null; dateText: string | null; start: string; end: string | null; taskType: string };

const DATE_TAIL = /\s+(?:by|on|before|until|due|for)\s+(.+?)\s*$/i;

/** "finish physics by Thursday !high" → title, date phrase, priority. Nothing is guessed: unparseable dates stay as text. */
export function parseAddText(raw: string, today: string): Extract<Intent, { type: "add" }> | null {
  let text = raw.trim();
  let priority: Priority = "Medium";
  const pm = /(?:^|\s)!(high|low|medium)\b/i.exec(text);
  if (pm) { priority = (pm[1]![0]!.toUpperCase() + pm[1]!.slice(1).toLowerCase()) as Priority; text = text.replace(pm[0], " ").trim(); }
  let dueText: string | null = null;
  // Date can be at the end ("… by Thursday") or "tomorrow/today" bare at the end.
  const m = DATE_TAIL.exec(text);
  if (m) { dueText = m[1]!; text = text.slice(0, m.index).trim(); }
  else {
    const bare = /\s+(today|tomorrow|tonight)\s*$/i.exec(text);
    if (bare) { dueText = bare[1]!; text = text.slice(0, bare.index).trim(); }
  }
  const title = collapse(text.replace(/^(to\s+)/i, ""), 150);
  if (title.length < 2) return null;
  return { type: "add", title: title[0]!.toUpperCase() + title.slice(1), dueText, due: dueText ? parseNaturalDate(dueText, today) : null, priority };
}

// ---- scheduling: "I have a meeting with Mr Smith at 11:40 AM today", "book a call on Thursday 14:30-15:00" ----
const MONTHS_RE = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DAYS_RE = "(?:mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)(?:day|sday|nesday|rsday|urday)?";
/** A clock time must be unambiguous: 11:40, 17:30, 3pm, 4:15 pm or noon. A bare "at 5" is not accepted. */
const CLOCK_SRC = String.raw`(?:(?:\bat|@)\s*)?(?:\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b|\b(noon)\b)`;
const MEETING_RE = /\b(meeting|meet|call|appointment|interview|lesson|session|class|catch-?up|chat|check-?in|briefing|rehearsal|seminar|webinar|tutorial)\b/i;
const pad2 = (n: number) => String(n).padStart(2, "0");

function clockHM(m: RegExpExecArray | RegExpMatchArray): string | null {
  if (m[6]) return "12:00";
  if (m[3]) {
    const h = Number(m[1]), min = Number(m[2] ?? 0);
    if (h < 1 || h > 12 || min > 59) return null;
    return `${pad2(m[3].toLowerCase() === "pm" ? (h % 12) + 12 : h % 12)}:${pad2(min)}`;
  }
  const h = Number(m[4]), min = Number(m[5]);
  return h > 23 || min > 59 ? null : `${pad2(h)}:${pad2(min)}`;
}

/** Qatar HH:MM from a short phrase such as "11:40", "3 pm" or "noon" (used for AI-supplied time phrases). */
export function parseClockPhrase(phrase: string): string | null {
  const m = new RegExp(CLOCK_SRC, "i").exec(phrase.trim());
  return m ? clockHM(m) : null;
}

const addMinutesHM = (hm: string, mins: number): string | null => {
  const total = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)) + mins;
  return total > 0 && total < 24 * 60 ? `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}` : null;
};
const cleanTitle = (s: string): string => {
  let t = s.replace(/\b(?:on|in|to)\s+my\s+(?:notion\s+)?calendar\b/gi, " ").replace(/\b(?:on|in|to)\s+notion\b/gi, " ").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) t = t.replace(/^(?:an?|the|to)\s+/i, "").replace(/\s+(?:at|on|for|from|to|until|till|by|in|@|-|–|,)\s*$/i, "").replace(/[\s,.-]+$/, "");
  return t ? t[0]!.toUpperCase() + t.slice(1) : "";
};

export function parseSchedule(raw: string, today: string): Extract<Intent, { type: "schedule" }> | null {
  const t = raw.trim();
  const m1 = /^(?:please\s+|can you\s+|could you\s+)?(?:schedule|book|set up|put|add|create|plan|pencil in|block out)\s+(.+)$/i.exec(t);
  const m2 = /^(?:i(?:'ve| have)(?:\s+got)?|i got|there(?:'s| is)|we(?:'ve| have)(?:\s+got)?)\s+(.+)$/i.exec(t);
  let rest = (m1 ?? m2)?.[1];
  if (!rest) return null;

  // Time (and optional end via "10:00-11:00" / "from 10:00 to 11:00") — a clock time is required.
  const clocks = [...rest.matchAll(new RegExp(CLOCK_SRC, "gi"))];
  const c0 = clocks[0];
  if (!c0) return null;
  const start = clockHM(c0);
  if (!start) return null;
  // "by 5pm", "before 5pm", "due at 5pm" is a deadline, not an event: leave it to the task path.
  if (/\b(?:by|before|due(?:\s+at)?|until|till)\s*$/i.test(rest.slice(0, c0.index!))) return null;
  let end: string | null = null;
  let remove: [number, number][] = [[c0.index!, c0.index! + c0[0].length]];
  const c1 = clocks[1];
  if (c1 && /^\s*(?:-|–|—|to|until|till)\s*$/i.test(rest.slice(c0.index! + c0[0].length, c1.index!))) {
    const e = clockHM(c1);
    if (e && e > start) end = e;
    remove = [[c0.index!, c1.index! + c1[0].length]];
  }
  const dur = /\bfor\s+(?:(\d+(?:\.\d+)?)|(an?)|(half an))\s*(minutes?|mins?|hours?|hrs?|h)\b/i.exec(rest);
  if (dur) {
    const n = dur[3] ? 0.5 : dur[2] ? 1 : Number(dur[1]);
    const mins = /^h/i.test(dur[4]!) ? n * 60 : n;
    if (!end && mins > 0 && mins <= 12 * 60) end = addMinutesHM(start, Math.round(mins));
    remove.push([dur.index, dur.index + dur[0].length]);
  }
  for (const [a, b] of remove.sort((x, y) => y[0] - x[0])) rest = rest.slice(0, a) + " " + rest.slice(b);

  // Day: today/tomorrow, weekday, "8 December", "December 8", ISO. A day that is present but invalid stays as text.
  const dayPatterns: RegExp[] = [
    /\b(?:on\s+)?(day after tomorrow)\b/i,
    /\b(?:on\s+)?(today|tonight|tomorrow|tmrw|tmr)\b/i,
    new RegExp(String.raw`\b(?:on\s+)?((?:(?:next|this|coming)\s+)?${DAYS_RE})\b`, "i"),
    new RegExp(String.raw`\b(?:on\s+)?(\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:${MONTHS_RE})[a-z]*(?:\s+\d{4})?)\b`, "i"),
    new RegExp(String.raw`\b(?:on\s+)?((?:${MONTHS_RE})[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)\b`, "i"),
    /\b(?:on\s+)?(\d{4}-\d{2}-\d{2})\b/i,
  ];
  let date: string | null = today;
  let dateText: string | null = null;
  for (const re of dayPatterns) {
    const dm = re.exec(rest);
    if (!dm) continue;
    dateText = dm[1]!;
    date = parseNaturalDate(dm[1]!.replace(/\bof\s+/i, ""), today);
    rest = rest.slice(0, dm.index) + " " + rest.slice(dm.index + dm[0].length);
    break;
  }

  const title = cleanTitle(rest);
  if (title.length < 2) return null;
  return { type: "schedule", title: collapse(title, 150), date, dateText, start, end, taskType: MEETING_RE.test(title) ? "Meeting" : "Other" };
}

/** Deterministic phrase recogniser for the documented natural-language requests. Returns null when unsure. */
export function parseNatural(text: string, today: string): Intent | null {
  const t = text.trim();
  let m = /^(?:remind me to|remember to|i need to|add task|todo)\s+(.+)$/i.exec(t);
  if (m) return parseAddText(m[1]!, today);
  const scheduled = parseSchedule(t, today);
  if (scheduled) return scheduled;
  if (/\bassessments?\b.*\bnext week\b|\bnext week\b.*\bassessments?\b/i.test(t)) return { type: "assessments", range: "next_week" };
  if (/\b(assessments?|tests?|exams?|deadlines?)\b.*\b(this week|coming up|upcoming)\b|\bwhat assessments\b/i.test(t)) return { type: "assessments", range: "week" };
  if (/\bemails?\b.*\b(respon|repl|answer)/i.test(t) || /\bwhat emails\b/i.test(t)) return { type: "email" };
  if (/\b(what'?s|what is|anything)\b.*\btoday\b/i.test(t)) return { type: "today" };
  m = /^(?:move|push|reschedule|snooze|postpone)\s+(?:my\s+)?(.+?)\s+(?:to|until|till|for)\s+(.+)$/i.exec(t);
  if (m) return { type: "snooze", query: m[1]!.trim(), dueText: m[2]!.trim(), due: parseNaturalDate(m[2]!, today) };
  m = /^(?:mark\s+)?(.+?)\s+(?:as\s+)?(?:done|finished|complete(?:d)?)$/i.exec(t) ?? /^(?:i(?:'ve| have)?\s+)?(?:finished|completed|done with)\s+(.+)$/i.exec(t);
  if (m) return { type: "done", query: m[1]!.replace(/^mark\s+/i, "").trim() };
  return null;
}

const INTENTS = ["add", "done", "snooze", "schedule", "week", "today", "tasks", "notices", "email", "assessments", "unknown"] as const;

/** LLM fallback: classifies only. The model never picks tools or ids; all arguments are re-parsed by deterministic code. */
export async function aiIntent(env: Env, settings: Settings, now: Date, today: string, text: string): Promise<Intent | null> {
  const r = await aiJson(env, settings, now, {
    task: "intent-v2", maxTokens: 200,
    system: `${SYSTEM_GUARD} Classify the student's message into one intent. Use "schedule" when the student mentions a meeting, appointment, lesson or other event at a specific clock time. Schema: {"intent": one of ${INTENTS.join("|")}, "title": string|null, "date_phrase": string|null, "time_phrase": string|null, "duration_minutes": number|null, "query": string|null}.`,
    user: `Today is ${today}.\n${wrapUntrusted(collapse(text, 300))}`,
    validate: (raw) => {
      if (!raw || typeof raw !== "object") return null;
      const o = raw as Record<string, unknown>;
      if (!(INTENTS as readonly string[]).includes(String(o.intent))) return null;
      const s = (v: unknown) => (typeof v === "string" && v.trim() ? collapse(v, 150) : null);
      const dm = typeof o.duration_minutes === "number" && Number.isFinite(o.duration_minutes) ? Math.round(o.duration_minutes) : null;
      return { intent: String(o.intent), title: s(o.title), date_phrase: s(o.date_phrase), time_phrase: s(o.time_phrase), duration_minutes: dm, query: s(o.query) };
    },
  });
  if (!r.ok) return null;
  const v = r.value;
  const due = v.date_phrase ? parseNaturalDate(v.date_phrase, today) : null;
  switch (v.intent) {
    case "schedule": {
      if (!v.title) return null;
      const start = v.time_phrase ? parseClockPhrase(v.time_phrase) : null;
      // No usable clock time → it is just a dated task, handled (and confirmed) by the normal add path.
      if (!start) return { type: "add", title: v.title, dueText: v.date_phrase, due, priority: "Medium" };
      const mins = v.duration_minutes && v.duration_minutes >= 5 && v.duration_minutes <= 12 * 60 ? v.duration_minutes : null;
      return { type: "schedule", title: v.title, date: v.date_phrase ? due : today, dateText: v.date_phrase, start, end: mins ? addMinutesHM(start, mins) : null, taskType: MEETING_RE.test(v.title) ? "Meeting" : "Other" };
    }
    case "add": return v.title ? { type: "add", title: v.title, dueText: v.date_phrase, due, priority: "Medium" } : null;
    case "done": return v.query ?? v.title ? { type: "done", query: (v.query ?? v.title)! } : null;
    case "snooze": return v.query ?? v.title ? { type: "snooze", query: (v.query ?? v.title)!, dueText: v.date_phrase, due } : null;
    case "week": case "today": case "tasks": case "notices": case "email": return { type: v.intent };
    case "assessments": return { type: "assessments", range: /next week/i.test(text) ? "next_week" : "week" };
    default: return null;
  }
}

export function scoreMatch(query: string, title: string): number {
  const q = query.toLowerCase().split(/\W+/).filter((w) => w.length > 1);
  if (!q.length) return 0;
  const t = title.toLowerCase();
  return q.filter((w) => t.includes(w)).length / q.length;
}
