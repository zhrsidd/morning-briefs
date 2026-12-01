// Asia/Qatar is UTC+3 with no DST. All business dates are Qatar-local calendar days (YYYY-MM-DD).
export const QATAR_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY = 86_400_000;

const pad = (n: number) => String(n).padStart(2, "0");

/** Qatar-local date of an instant. */
export function qatarDate(now: Date): string {
  return new Date(now.getTime() + QATAR_OFFSET_MS).toISOString().slice(0, 10);
}

/** Minutes since Qatar-local midnight. */
export function qatarMinutes(now: Date): number {
  const d = new Date(now.getTime() + QATAR_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function isValidHM(s: string): boolean {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  return !!m && Number(m[1]) < 24 && Number(m[2]) < 60;
}

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY);
}

/** 0 = Sunday … 6 = Saturday */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** The UTC instant at which a Qatar-local date/time occurs. */
export function qatarInstant(date: string, hm: string, addMinutes = 0): Date {
  const [h, m] = hm.split(":").map(Number) as [number, number];
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, mo - 1, d, h, m + addMinutes) - QATAR_OFFSET_MS);
}

/** Qatar-local date of an arbitrary ISO timestamp or date-only string. */
export function toQatarDate(iso: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return isValidDate(iso) ? iso : null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : qatarDate(new Date(t));
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatDay(date: string): string {
  const [, mo, d] = date.split("-").map(Number) as [number, number, number];
  return `${DAYS[weekday(date)]} ${pad(d)} ${MONTHS[mo - 1]}`;
}

export function formatQatarTime(iso: string): string {
  const d = new Date(Date.parse(iso) + QATAR_OFFSET_MS);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const WD: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const MON: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};

/**
 * Deterministic natural-date parser (never an LLM). Returns null when the phrase is not understood,
 * so ambiguity is surfaced instead of guessed. Weekday names resolve to the NEXT occurrence strictly
 * after today ("Thursday" said on a Thursday means next Thursday; use "today" for today).
 */
export function parseNaturalDate(text: string, today: string): string | null {
  const s = text.trim().toLowerCase().replace(/^(by|on|for|due|until|before)\s+/, "").replace(/[.,!]+$/, "");
  if (isValidDate(s)) return s;
  if (s === "today" || s === "tonight") return today;
  if (s === "tomorrow" || s === "tmr" || s === "tmrw") return addDays(today, 1);
  if (s === "day after tomorrow") return addDays(today, 2);
  let m = /^(?:in\s+)?(\d{1,2})\s+days?(?:\s+time)?$/.exec(s);
  if (m) return addDays(today, Number(m[1]));
  m = /^(?:in\s+)?(\d{1,2})\s+weeks?$/.exec(s);
  if (m) return addDays(today, Number(m[1]) * 7);
  m = /^(next\s+|this\s+|coming\s+)?([a-z]+)$/.exec(s);
  if (m && m[2] !== undefined && m[2] in WD) {
    const target = WD[m[2]] as number;
    let delta = (target - weekday(today) + 7) % 7;
    if (delta === 0) delta = 7;
    // "next <weekday>" means the one in the following Mon–Sun week when the plain occurrence is still this week.
    if (m[1]?.trim() === "next") {
      const daysToSunday = (7 - weekday(today)) % 7; // days until end of this week (Sunday)
      if (delta <= daysToSunday) delta += 7;
    }
    return addDays(today, delta);
  }
  if (s === "next week") return addDays(today, ((8 - weekday(today)) % 7) || 7); // next Monday
  if (s === "end of week" || s === "this weekend") return addDays(today, ((5 - weekday(today) + 7) % 7) || 7);
  const year = Number(today.slice(0, 4));
  let day: number | undefined, mon: number | undefined, yr: number | undefined;
  const dm = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:\s+(\d{4}))?$/.exec(s);
  const md = /^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(s);
  if (dm && dm[2] !== undefined && dm[2] in MON) { day = Number(dm[1]); mon = MON[dm[2]]; yr = dm[3] ? Number(dm[3]) : undefined; }
  else if (md && md[1] !== undefined && md[1] in MON) { mon = MON[md[1]]; day = Number(md[2]); yr = md[3] ? Number(md[3]) : undefined; }
  if (day !== undefined && mon !== undefined) {
    const cand = `${yr ?? year}-${pad(mon)}-${pad(day)}`;
    if (!isValidDate(cand)) return null;
    if (yr === undefined && cand < today) {
      const next = `${year + 1}-${pad(mon)}-${pad(day)}`;
      return isValidDate(next) ? next : null;
    }
    return cand;
  }
  return null;
}
