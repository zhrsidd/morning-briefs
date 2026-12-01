import { aiJson, SYSTEM_GUARD, wrapUntrusted } from "./ai";
import { candidateDates, plausibleDue } from "./dates";
import { all, one, run } from "./db";
import type { Settings } from "./settings";
import type { EmailItem, Env, Obligation, Priority } from "./types";
import { collapse, shortHash } from "./util";

export const KINDS = ["assignment", "assessment", "deadline", "meeting", "application", "response", "event", "other"] as const;
export type Kind = (typeof KINDS)[number];

const TASK_TYPE: Record<string, string> = {
  assignment: "Assignment", assessment: "Preparation", deadline: "Admin", meeting: "Meeting", application: "Application", response: "Admin", event: "Other", other: "Other",
};
export const taskTypeFor = (k: string) => TASK_TYPE[k] ?? "Other";

export interface Extraction { relevant: boolean; needsResponse: boolean; obligations: Obligation[] }

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Validate raw model output into obligations. Anything not literally supported by the source is demoted or dropped. */
export function validateExtraction(raw: unknown, email: EmailItem, today: string): Extraction | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.relevant !== "boolean" || !Array.isArray(r.obligations)) return null;
  const source = norm(`${email.subject}\n${email.snippet}`);
  const dates = candidateDates(`${email.subject}\n${email.snippet}`, today);
  const out: Obligation[] = [];
  for (const o of r.obligations.slice(0, 3)) {
    if (!o || typeof o !== "object") continue;
    const x = o as Record<string, unknown>;
    const title = typeof x.title === "string" ? collapse(x.title, 120) : "";
    const kind = (KINDS as readonly string[]).includes(String(x.kind)) ? String(x.kind) : "other";
    const priority: Priority = x.priority === "High" || x.priority === "Low" ? x.priority : "Medium";
    let confidence = typeof x.confidence === "number" && x.confidence >= 0 && x.confidence <= 1 ? x.confidence : 0;
    const evidence = typeof x.evidence === "string" ? collapse(x.evidence, 200) : "";
    if (title.length < 3 || !evidence) continue;
    if (!source.includes(norm(evidence).replace(/…$/, ""))) continue; // evidence must be a literal quote
    let due: string | null = typeof x.due_date === "string" && x.due_date ? x.due_date : null;
    if (due && !(plausibleDue(due, today) && dates.has(due))) { due = null; confidence = Math.min(confidence, 0.4); }
    out.push({ sourceKey: `gmail:${email.threadId}:${kind}`, sourceType: "gmail", title, due, kind, priority, confidence, evidence, link: email.link });
  }
  return { relevant: r.relevant, needsResponse: r.needs_response === true, obligations: out };
}

const SCHEMA_HELP =
  `Schema: {"relevant": boolean, "needs_response": boolean, "obligations": [{"title": string (<=100 chars, imperative), ` +
  `"kind": one of ${KINDS.join("|")}, "due_date": "YYYY-MM-DD" or null, "priority": "High"|"Medium"|"Low", ` +
  `"confidence": number 0..1, "evidence": exact quote from the text supporting this}]}. ` +
  `Only include obligations the student must act on. General announcements are relevant=true with an empty list. Use due_date null unless a date is explicitly stated.`;

const RESPONSE_RE = /\b(please\s+(reply|respond|confirm)|let us know|rsvp|your response|reply by|respond by|confirm (your )?(attendance|place))\b/i;
const OBLIGATION_RE = /\b(deadline|due|submit|submission|hand[- ]?in|assessment|test|exam|quiz|coursework|assignment|homework|application|apply|register|sign[- ]?up|meeting|interview|bring|complete|must)\b/i;
const CANCEL_RE = /\b(cancell?ed|postponed|no longer (required|needed|going ahead)|rescheduled)\b/i;
export const isCancellation = (e: Pick<EmailItem, "subject" | "snippet">) => CANCEL_RE.test(`${e.subject} ${e.snippet}`);

/** Deterministic fallback used when AI is disabled, over budget or failing. Conservative: always low confidence → review. */
export function deterministicExtract(email: EmailItem, today: string): Extraction {
  const text = `${email.subject}. ${email.snippet}`;
  const needsResponse = RESPONSE_RE.test(text);
  const hasObligation = OBLIGATION_RE.test(text);
  const dates = [...candidateDates(text, today)].filter((d) => plausibleDue(d, today)).sort();
  const obligations: Obligation[] = [];
  if (hasObligation && (dates.length > 0 || needsResponse)) {
    const kind: Kind = /assessment|test|exam|quiz/i.test(text) ? "assessment" : /meeting|interview/i.test(text) ? "meeting" : /application|apply/i.test(text) ? "application" : needsResponse ? "response" : "deadline";
    obligations.push({
      sourceKey: `gmail:${email.threadId}:${kind}`, sourceType: "gmail", title: collapse(email.subject, 100), due: dates[0] ?? null, kind,
      priority: kind === "assessment" ? "High" : "Medium", confidence: 0.5, evidence: collapse(email.snippet || email.subject, 200), link: email.link,
    });
  }
  return { relevant: hasObligation || needsResponse, needsResponse, obligations };
}

export async function extractFromEmail(env: Env, settings: Settings, now: Date, today: string, email: EmailItem): Promise<{ extraction: Extraction; usedAi: boolean }> {
  const ai = await aiJson<Extraction>(env, settings, now, {
    task: "email-extract-v1", system: `${SYSTEM_GUARD} ${SCHEMA_HELP}`, maxTokens: 400,
    user: `Today is ${today} (Asia/Qatar). Email from domain ${email.fromDomain}.\nSubject: ${collapse(email.subject, 200)}\n${wrapUntrusted(email.snippet)}`,
    validate: (raw) => validateExtraction(raw, email, today),
  });
  if (ai.ok) return { extraction: ai.value, usedAi: true };
  return { extraction: deterministicExtract(email, today), usedAi: false };
}

interface Row { id: number; source_key: string; title: string; due_date: string | null; priority: string; confidence: number; content_hash: string; status: string; notion_page_id: string | null; synced_due: string | null }

/**
 * Insert or amend an obligation. Returns what happened so the caller can report it.
 * Identity is source_key (thread + kind), so an amended deadline in the same thread updates in place.
 */
export async function upsertObligation(db: D1Database, o: Obligation, autoApprove: boolean, now: Date): Promise<"created" | "amended" | "unchanged" | "ignored"> {
  const t = now.toISOString();
  const hash = await shortHash(`${o.title}|${o.due}|${o.priority}`);
  const row = await one<Row>(db, "SELECT * FROM obligations WHERE source_key=?", o.sourceKey);
  if (!row) {
    const status = autoApprove && o.confidence >= 0.85 && o.due ? "approved" : "pending_review";
    await run(db, `INSERT INTO obligations (source_key,source_type,title,due_date,kind,priority,confidence,evidence,link,content_hash,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, o.sourceKey, o.sourceType, o.title, o.due, o.kind, o.priority, o.confidence, o.evidence, o.link, hash, status, t, t);
    return "created";
  }
  if (row.content_hash === hash) return "unchanged";
  if (row.status === "dismissed") return "ignored"; // the user said no; do not nag
  // Amended: keep Notion linkage, let the sync stage apply it (respecting manual edits).
  const status = row.notion_page_id ? "approved" : row.status === "approved" ? "approved" : "pending_review";
  await run(db, `UPDATE obligations SET title=?,due_date=?,priority=?,confidence=?,evidence=?,content_hash=?,status=?,note=?,updated_at=? WHERE id=?`,
    o.title, o.due, o.priority, o.confidence, o.evidence, hash, status, `amended ${t.slice(0, 10)}${row.due_date !== o.due ? `: due ${row.due_date ?? "none"} → ${o.due ?? "none"}` : ""}`, t, row.id);
  return "amended";
}

/** A later email says the thread's obligation is cancelled/postponed: flag it for the user, never delete or complete. */
export async function flagPossibleCancellation(db: D1Database, threadId: string, now: Date): Promise<number> {
  return run(db, `UPDATE obligations SET status='needs_attention', note=?, updated_at=? WHERE source_key LIKE ? AND status IN ('approved','synced','pending_review')`,
    "A newer email in this thread mentions cancellation/postponement — please check.", now.toISOString(), `gmail:${threadId}:%`);
}

export const pendingReview = (db: D1Database, limit = 5) =>
  all<{ id: number; title: string; due_date: string | null; link: string | null; status: string; note: string | null }>(
    db, "SELECT id,title,due_date,link,status,note FROM obligations WHERE status IN ('pending_review','needs_attention') ORDER BY updated_at DESC LIMIT ?", limit);
