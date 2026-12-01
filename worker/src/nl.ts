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
  | { type: "assessments"; range: "week" | "next_week" };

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

/** Deterministic phrase recogniser for the documented natural-language requests. Returns null when unsure. */
export function parseNatural(text: string, today: string): Intent | null {
  const t = text.trim();
  let m = /^(?:remind me to|remember to|i need to|add task|todo)\s+(.+)$/i.exec(t);
  if (m) return parseAddText(m[1]!, today);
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

const INTENTS = ["add", "done", "snooze", "week", "today", "tasks", "notices", "email", "assessments", "unknown"] as const;

/** LLM fallback: classifies only. The model never picks tools or ids; all arguments are re-parsed by deterministic code. */
export async function aiIntent(env: Env, settings: Settings, now: Date, today: string, text: string): Promise<Intent | null> {
  const r = await aiJson(env, settings, now, {
    task: "intent-v1", maxTokens: 150,
    system: `${SYSTEM_GUARD} Classify the student's message into one intent. Schema: {"intent": one of ${INTENTS.join("|")}, "title": string|null, "date_phrase": string|null, "query": string|null}.`,
    user: `Today is ${today}.\n${wrapUntrusted(collapse(text, 300))}`,
    validate: (raw) => {
      if (!raw || typeof raw !== "object") return null;
      const o = raw as Record<string, unknown>;
      if (!(INTENTS as readonly string[]).includes(String(o.intent))) return null;
      const s = (v: unknown) => (typeof v === "string" && v.trim() ? collapse(v, 150) : null);
      return { intent: String(o.intent), title: s(o.title), date_phrase: s(o.date_phrase), query: s(o.query) };
    },
  });
  if (!r.ok) return null;
  const v = r.value;
  const due = v.date_phrase ? parseNaturalDate(v.date_phrase, today) : null;
  switch (v.intent) {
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
