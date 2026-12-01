import { addDays, isValidDate, parseNaturalDate } from "./time";

const MON = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec";
const WDAY = "monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun";

/**
 * Every calendar date a piece of text literally mentions, resolved deterministically relative to `today`.
 * Used to verify that an AI-proposed deadline actually appears in the source (the model may not invent dates).
 */
export function candidateDates(text: string, today: string): Set<string> {
  const out = new Set<string>();
  const t = text.toLowerCase();
  for (const m of t.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) if (isValidDate(m[1]!)) out.add(m[1]!);
  const patterns = [
    new RegExp(`\\b(\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MON})(?:\\s+\\d{4})?)\\b`, "g"),
    new RegExp(`\\b((?:${MON})\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)\\b`, "g"),
    new RegExp(`\\b((?:next\\s+|this\\s+)?(?:${WDAY}))\\b`, "g"),
    /\b(today|tomorrow|day after tomorrow)\b/g,
  ];
  for (const re of patterns) for (const m of t.matchAll(re)) {
    const d = parseNaturalDate(m[1]!, today);
    if (d) out.add(d);
  }
  // d/m/yy and d.m.yy numeric forms (Qatar/UK day-first)
  for (const m of t.matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{2}|\d{4})\b/g)) {
    const y = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const iso = `${y}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
    if (isValidDate(iso)) out.add(iso);
  }
  return out;
}

export const plausibleDue = (d: string, today: string) => isValidDate(d) && d >= addDays(today, -1) && d <= addDays(today, 400);
