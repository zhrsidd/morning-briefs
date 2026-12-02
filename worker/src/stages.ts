import { Budget } from "./budget";
import { all, getSetting, logError, one, run, setSetting } from "./db";
import { ApiError } from "./http";
import { extractFromEmail, flagPossibleCancellation, isCancellation, upsertObligation, taskTypeFor } from "./obligations";
import * as notion from "./notion";
import { loadSettings } from "./settings";
import { getSnapshot, putSnapshot, recordFailure, recordNotConfigured, recordSuccess } from "./sources/health";
import * as google from "./sources/google";
import { diffAndStore, markAnnounced, NoticeParseError, parseNoticeText, toNoticeItems } from "./sources/notices";
import { readIngest } from "./ingest";
import { addDays, qatarDate, qatarInstant } from "./time";
import type { CalEvent, EmailItem, Env, NoticeItem, SourceName } from "./types";
import { sha256Hex } from "./util";
import { purgeAiCache } from "./ai";

export interface StageCtx { env: Env; now: Date; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }
export interface StageResult { status: "done" | "partial"; retry: boolean; note?: string }

const asApiError = (e: unknown): ApiError => (e instanceof ApiError ? e : new ApiError("server", e instanceof Error ? e.message : String(e)));

async function isolate(ctx: StageCtx, source: SourceName, fn: () => Promise<void>, failures: SourceName[], retryable: SourceName[]) {
  try { await fn(); } catch (e) {
    const err = asApiError(e);
    failures.push(source);
    if (err.transient || err.cls === "quota") retryable.push(source);
    await recordFailure(ctx.env.DB, source, err, ctx.now);
    await logError(ctx.env.DB, `collect:${source}`, err.cls, err.message);
  }
}

/** Direct Google when OAuth is configured, otherwise the signed handoff (Apps Script / ChatGPT) if it is fresh. */
async function googleOrIngest<T>(ctx: StageCtx, source: "calendar" | "notices" | "gmail", viaGoogle: (token: string, c: google.GCtx) => Promise<T>, getToken: () => Promise<string>, c: google.GCtx): Promise<T | { ingested: unknown } | null> {
  if (google.googleConfigured(ctx.env)) return viaGoogle(await getToken(), c);
  const ing = await readIngest(ctx.env.DB, source, ctx.now);
  return ing ? { ingested: ing } : null;
}

/** Stage 1 — fetch raw source state with per-source failure isolation. */
export async function collectStage(ctx: StageCtx): Promise<StageResult> {
  const { env, now } = ctx;
  const budget = new Budget();
  const c: google.GCtx = { env, fetchImpl: ctx.fetchImpl, sleep: ctx.sleep, onAttempt: budget.spend };
  const failures: SourceName[] = [];
  const retryable: SourceName[] = [];
  const today = qatarDate(now);
  let tokenP: Promise<string> | undefined;
  const getToken = () => (tokenP ??= google.accessToken(c));

  // Notion tasks (the only source that must be read live; the cache is the degraded fallback)
  await isolate(ctx, "notion", async () => {
    const tasks = await notion.queryActiveTasks({ env, fetchImpl: ctx.fetchImpl, sleep: ctx.sleep, onAttempt: budget.spend });
    const payload = JSON.stringify(tasks.map((t) => [t.id, t.title, t.due, t.scheduled, t.scheduledTime ?? null, t.scheduledEnd ?? null, t.priority]).sort());
    const hash = await sha256Hex(payload);
    const prev = await getSnapshot(env.DB, "tasks");
    const changed = prev?.hash !== hash;
    if (changed) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM task_cache"),
        ...tasks.map((t) => env.DB.prepare("INSERT INTO task_cache (page_id,title,due,scheduled,scheduled_time,scheduled_end,priority,url,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
          .bind(t.id, t.title, t.due, t.scheduled, t.scheduledTime ?? null, t.scheduledEnd ?? null, t.priority, t.url ?? null, now.toISOString())),
      ]);
      await putSnapshot(env.DB, "tasks", hash, JSON.stringify({ n: tasks.length }), now);
    }
    await recordSuccess(env.DB, "notion", changed, now, `${tasks.length} active tasks`);
  }, failures, retryable);

  // Exams & Assessments database (read-only): upcoming items for the next 30 days. A snapshot keeps the last good copy.
  await isolate(ctx, "exams", async () => {
    if (!env.NOTION_EXAMS_DATA_SOURCE_ID) { await recordNotConfigured(env.DB, "exams", now, "NOTION_EXAMS_DATA_SOURCE_ID not set"); return; }
    const items = await notion.queryExams({ env, fetchImpl: ctx.fetchImpl, sleep: ctx.sleep, onAttempt: budget.spend }, today);
    const payload = JSON.stringify(items);
    const hash = await sha256Hex(payload);
    const prev = await getSnapshot(env.DB, "exams");
    if (prev?.hash !== hash) await putSnapshot(env.DB, "exams", hash, payload, now);
    await recordSuccess(env.DB, "exams", prev?.hash !== hash, now, `${items.length} upcoming`);
  }, failures, retryable);

  // Calendar: today .. +8 days (Qatar-local)
  await isolate(ctx, "calendar", async () => {
    const r = await googleOrIngest(ctx, "calendar",
      (tok, cc) => google.calendarEvents(cc, tok, qatarInstant(today, "00:00").toISOString(), qatarInstant(addDays(today, 8), "00:00").toISOString()),
      getToken, c);
    if (!r) { await recordNotConfigured(env.DB, "calendar", now, "No Google OAuth and no recent handoff"); return; }
    const events: CalEvent[] = Array.isArray(r) ? r : ((r as { ingested: { events?: CalEvent[] } }).ingested.events ?? []);
    const hash = await sha256Hex(JSON.stringify(events));
    const prev = await getSnapshot(env.DB, "calendar");
    if (prev?.hash !== hash) await putSnapshot(env.DB, "calendar", hash, JSON.stringify(events), now);
    await recordSuccess(env.DB, "calendar", prev?.hash !== hash, now, `${events.length} events`);
  }, failures, retryable);

  // Notices document: hash first, parse only when changed. Raw text is never persisted.
  await isolate(ctx, "notices", async () => {
    const r = await googleOrIngest(ctx, "notices", (tok, cc) => google.docText(cc, tok, env.NOTICES_DOC_ID), getToken, c);
    if (r === null) { await recordNotConfigured(env.DB, "notices", now, "No Google OAuth and no recent handoff"); return; }
    const text = typeof r === "string" ? r : String((r as { ingested: { text?: string } }).ingested.text ?? "");
    const hash = await sha256Hex(text);
    const prev = await getSnapshot(env.DB, "notices");
    if (prev?.hash === hash) { await recordSuccess(env.DB, "notices", false, now); return; }
    const items = await toNoticeItems(parseNoticeText(text));
    await putSnapshot(env.DB, "notices", hash, JSON.stringify(items), now);
    await setSetting(env.DB, "notices_pending", hash);
    await recordSuccess(env.DB, "notices", true, now, `${items.length} notices`);
  }, failures, retryable);

  // Gmail: metadata + snippet of messages we have not processed
  await isolate(ctx, "gmail", async () => {
    const known = new Set((await all<{ message_id: string }>(env.DB, "SELECT message_id FROM emails WHERE processed_at >= ?", new Date(now.getTime() - 10 * 86400_000).toISOString())).map((r) => r.message_id));
    const r = await googleOrIngest(ctx, "gmail", (tok, cc) => google.gmailRecent(cc, tok, "newer_than:3d -category:promotions -category:social", 15, known), getToken, c);
    if (r === null) { await recordNotConfigured(env.DB, "gmail", now, "No Google OAuth and no recent handoff"); return; }
    const items: EmailItem[] = (Array.isArray(r) ? r : ((r as { ingested: { messages?: EmailItem[] } }).ingested.messages ?? [])).filter((m) => !known.has(m.messageId));
    await putSnapshot(env.DB, "gmail_new", await sha256Hex(JSON.stringify(items.map((i) => i.messageId))), JSON.stringify(items), now);
    await recordSuccess(env.DB, "gmail", items.length > 0, now, `${items.length} new`);
  }, failures, retryable);

  const status = failures.length ? "partial" : "done";
  return { status, retry: retryable.length > 0, note: failures.length ? `failed: ${failures.join(",")}` : undefined };
}

/** Stage 2 — diff notices, classify and extract from new email. AI optional; deterministic fallback always available. */
export async function analyseStage(ctx: StageCtx): Promise<StageResult> {
  const { env, now } = ctx;
  const today = qatarDate(now);
  const settings = await loadSettings(env);
  const failures: string[] = [];

  const pending = await getSetting(env.DB, "notices_pending");
  if (pending) {
    try {
      const snap = await getSnapshot(env.DB, "notices");
      const items = JSON.parse(snap?.payload ?? "[]") as NoticeItem[];
      await diffAndStore(env.DB, items, now);
      await run(env.DB, "DELETE FROM settings WHERE key='notices_pending'");
    } catch (e) {
      failures.push("notices");
      const err = e instanceof NoticeParseError ? new ApiError("invalid", e.message) : asApiError(e);
      await recordFailure(env.DB, "notices", err, now);
      await logError(env.DB, "analyse:notices", err.cls, err.message);
    }
  }

  const snap = await getSnapshot(env.DB, "gmail_new");
  const emails = (snap ? (JSON.parse(snap.payload) as EmailItem[]) : []);
  const trusted = ((await getSetting(env.DB, "auto_sync_domains")) ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const left: EmailItem[] = [];
  for (const [i, email] of emails.entries()) {
    if (i >= 10) { left.push(email); continue; } // bound AI/DB work per tick; the rest resume next tick
    try {
      const { extraction } = await extractFromEmail(env, settings, now, today, email);
      for (const o of extraction.obligations) await upsertObligation(env.DB, o, trusted.includes(email.fromDomain), now);
      if (isCancellation(email)) await flagPossibleCancellation(env.DB, email.threadId, now);
      await run(env.DB, `INSERT OR IGNORE INTO emails (message_id,thread_id,subject,from_domain,received_at,link,content_hash,relevance,needs_response,processed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, email.messageId, email.threadId, email.subject, email.fromDomain, email.receivedAt, email.link,
        await sha256Hex(email.subject + email.snippet), extraction.relevant ? "important" : "ignore", extraction.needsResponse ? 1 : 0, now.toISOString());
    } catch (e) {
      failures.push("gmail");
      left.push(email);
      await logError(env.DB, "analyse:email", "error", e instanceof Error ? e.message : String(e));
    }
  }
  if (snap) await putSnapshot(env.DB, "gmail_new", snap.hash, JSON.stringify(left), now);

  await retention(env, now);
  return { status: failures.length ? "partial" : "done", retry: failures.length > 0, note: failures.length ? `analyse issues: ${[...new Set(failures)].join(",")}` : undefined };
}

/** Retention: keep only what the briefing needs (see SECURITY.md). Runs daily with the analyse stage. */
export async function retention(env: Env, now: Date) {
  const ago = (days: number) => new Date(now.getTime() - days * 86400_000).toISOString();
  await purgeAiCache(env.DB, ago(30));
  await run(env.DB, "DELETE FROM error_log WHERE at < ?", ago(30));
  await run(env.DB, "DELETE FROM processed_updates WHERE at < ?", ago(7));
  await run(env.DB, "DELETE FROM pending_actions WHERE expires_at < ?", now.toISOString());
  await run(env.DB, "DELETE FROM emails WHERE processed_at < ?", ago(120));
  await run(env.DB, "DELETE FROM delivery_attempts WHERE attempted_at < ?", ago(90));
  await run(env.DB, "DELETE FROM notices WHERE status IN ('removed','superseded') AND last_seen < ?", ago(90));
  await run(env.DB, "DELETE FROM obligations WHERE status IN ('dismissed','cancelled') AND updated_at < ?", ago(180));
  await run(env.DB, "DELETE FROM ai_usage WHERE day < ?", ago(60).slice(0, 10));
}

/** Stage 3 — push approved obligations to Notion without overwriting anything a human changed. */
export async function syncStage(ctx: StageCtx): Promise<StageResult> {
  const { env, now } = ctx;
  const budget = new Budget();
  const nctx = { env, fetchImpl: ctx.fetchImpl, sleep: ctx.sleep, onAttempt: budget.spend };
  const rows = await all<{ id: number; title: string; due_date: string | null; kind: string; priority: "High" | "Medium" | "Low"; evidence: string | null; link: string | null; confidence: number; notion_page_id: string | null; synced_due: string | null; synced_priority: string | null; note: string | null }>(
    env.DB, "SELECT id,title,due_date,kind,priority,evidence,link,confidence,notion_page_id,synced_due,synced_priority,note FROM obligations WHERE status='approved' ORDER BY id LIMIT 8");
  let failed = 0;
  for (const o of rows) {
    try {
      if (!o.notion_page_id) {
        // Adopt an identically-titled open task (crash-recovery / manual duplicate) instead of creating another.
        const existing = await notion.findOpenByTitle(nctx, o.title);
        const id = existing ?? (await notion.createTask(nctx, {
          title: o.title, due: o.due_date, priority: o.priority, taskType: taskTypeFor(o.kind), link: o.link ?? undefined, inbox: true,
          notes: `Auto-added from email (confidence ${Math.round(o.confidence * 100)}%). Evidence: “${o.evidence ?? ""}”`,
        })).id;
        await run(env.DB, "UPDATE obligations SET status='synced', notion_page_id=?, synced_due=?, synced_priority=?, updated_at=? WHERE id=?", id, o.due_date, o.priority, now.toISOString(), o.id);
        continue;
      }
      const page = await notion.getTaskPage(nctx, o.notion_page_id);
      if (!page) { await run(env.DB, "UPDATE obligations SET status='needs_attention', note='Linked Notion task not found', updated_at=? WHERE id=?", now.toISOString(), o.id); continue; }
      if (notion.isDone(page)) { await run(env.DB, "UPDATE obligations SET status='synced', note='Already completed in Notion', updated_at=? WHERE id=?", now.toISOString(), o.id); continue; }
      const curDue: string | null = page.properties?.["Due Date"]?.date?.start?.slice(0, 10) ?? null;
      const curPri: string | null = page.properties?.["Priority"]?.select?.name ?? null;
      const manual = curDue !== o.synced_due || curPri !== o.synced_priority;
      if (manual) {
        await run(env.DB, "UPDATE obligations SET status='needs_attention', note=?, updated_at=? WHERE id=?", "Notion was edited by hand; amended details not applied. Review.", now.toISOString(), o.id);
        continue;
      }
      await notion.updateTaskFields(nctx, o.notion_page_id, { due: o.due_date, priority: o.priority });
      await run(env.DB, "UPDATE obligations SET status='synced', synced_due=?, synced_priority=?, updated_at=? WHERE id=?", o.due_date, o.priority, now.toISOString(), o.id);
    } catch (e) {
      failed++;
      const err = asApiError(e);
      await recordFailure(env.DB, "notion", err, now);
      await logError(env.DB, "sync", err.cls, err.message);
      if (err.cls === "auth" || err.cls === "quota") break;
    }
  }
  const remaining = (await one<{ n: number }>(env.DB, "SELECT COUNT(*) n FROM obligations WHERE status='approved'"))?.n ?? 0;
  return { status: failed ? "partial" : "done", retry: failed > 0 || remaining > 0, note: failed ? `${failed} sync failures` : undefined };
}

export { markAnnounced };
