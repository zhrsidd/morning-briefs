import { loadBriefData, renderBrief } from "./brief";
import { all, logError, one, run } from "./db";
import { loadSettings } from "./settings";
import { markAnnounced } from "./sources/notices";
import { loadHealth } from "./sources/health";
import { sendMessage, splitMessage, type Keyboard } from "./telegram";
import { qatarDate } from "./time";
import type { Env } from "./types";

export type DeliveryState = "pending" | "sending" | "sent" | "partial_sent" | "unknown" | "failed" | "skipped_late" | "shadow";

interface Rendered { parts: string[]; keyboard: Keyboard }
interface RunRow { run_date: string; delivery_state: DeliveryState; rendered_json: string | null; late: number }

export interface DeliverDeps { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }

/** Render (or reuse) the day's briefing. Stored so recovery resends the SAME text, not a fresh variant. */
async function ensureRendered(env: Env, now: Date, row: RunRow): Promise<Rendered> {
  if (row.rendered_json) return JSON.parse(row.rendered_json) as Rendered;
  const data = await loadBriefData(env, now, row.late === 1);
  const { text, keyboard } = renderBrief(data);
  const rendered: Rendered = { parts: splitMessage(text), keyboard };
  await run(env.DB, "UPDATE briefing_runs SET rendered_json=?, health_json=? WHERE run_date=?", JSON.stringify(rendered), JSON.stringify(await loadHealth(env.DB, now)), row.run_date);
  return rendered;
}

/**
 * Deliver today's briefing exactly once. Atomic claim on delivery_state prevents concurrent senders;
 * per-part attempt rows make recovery resume after the last CONFIRMED part; ambiguous outcomes are never resent.
 */
export async function deliverBriefing(env: Env, now: Date, runDate: string, deps: DeliverDeps = {}): Promise<DeliveryState> {
  const settings = await loadSettings(env);
  const claim = await run(env.DB, "UPDATE briefing_runs SET delivery_state='sending' WHERE run_date=? AND delivery_state IN ('pending','failed','partial_sent')", runDate);
  const row = await one<RunRow>(env.DB, "SELECT run_date,delivery_state,rendered_json,late FROM briefing_runs WHERE run_date=?", runDate);
  if (!row) return "pending";
  if (claim === 0) return row.delivery_state; // sent / unknown / skipped / being sent by someone else: leave untouched

  const rendered = await ensureRendered(env, now, row);
  if (settings.deliveryMode !== "live") {
    await run(env.DB, "UPDATE briefing_runs SET delivery_state='shadow' WHERE run_date=?", runDate);
    return "shadow";
  }

  const sentParts = new Set((await all<{ part_index: number }>(env.DB, "SELECT part_index FROM delivery_attempts WHERE run_date=? AND state='sent'", runDate)).map((r) => r.part_index));
  let outcome: DeliveryState = "sent";
  for (const [i, text] of rendered.parts.entries()) {
    if (sentParts.has(i)) continue;
    const attemptId = (await env.DB.prepare("INSERT INTO delivery_attempts (run_date,part_index,state,attempted_at) VALUES (?,?,'sending',?)").bind(runDate, i, now.toISOString()).run()).meta.last_row_id;
    const kb = i === rendered.parts.length - 1 ? rendered.keyboard : undefined;
    const r = await sendMessage(env, text, kb, deps);
    if (r.kind === "sent") {
      await run(env.DB, "UPDATE delivery_attempts SET state='sent', message_id=? WHERE id=?", r.messageId, attemptId);
      continue;
    }
    if (r.kind === "unknown") {
      await run(env.DB, "UPDATE delivery_attempts SET state='unknown', error_class=? WHERE id=?", r.cls, attemptId);
      outcome = "unknown";
    } else {
      await run(env.DB, "UPDATE delivery_attempts SET state='failed', error_class=? WHERE id=?", r.kind === "failed" ? r.cls : "rate_limit", attemptId);
      outcome = sentParts.size > 0 || i > 0 ? "partial_sent" : "failed";
      await logError(env.DB, "deliver", r.kind, r.message);
    }
    break;
  }
  await run(env.DB, "UPDATE briefing_runs SET delivery_state=?, delivered_at=CASE WHEN ?='sent' THEN ? ELSE delivered_at END WHERE run_date=?", outcome, outcome, now.toISOString(), runDate);
  if (outcome === "sent") {
    const sigs = (await all<{ signature: string }>(env.DB, "SELECT signature FROM notices WHERE status='active' AND announced_on IS NULL")).map((r) => r.signature);
    await markAnnounced(env.DB, sigs, qatarDate(now));
  }
  return outcome;
}

/** Called by verify: a "sending" state that never finished means the invocation died mid-send → ambiguous, never resent. */
export async function resolveStuckSending(env: Env, now: Date, runDate: string, staleMs = 5 * 60_000): Promise<boolean> {
  const row = await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs WHERE run_date=?", runDate);
  if (row?.delivery_state !== "sending") return false;
  const last = await one<{ attempted_at: string }>(env.DB, "SELECT attempted_at FROM delivery_attempts WHERE run_date=? ORDER BY id DESC LIMIT 1", runDate);
  if (last && now.getTime() - Date.parse(last.attempted_at) < staleMs) return false;
  await run(env.DB, "UPDATE delivery_attempts SET state='unknown', error_class='interrupted' WHERE run_date=? AND state='sending'", runDate);
  await run(env.DB, "UPDATE briefing_runs SET delivery_state='unknown' WHERE run_date=? AND delivery_state='sending'", runDate);
  return true;
}

export async function sendLateNotice(env: Env, deps: DeliverDeps = {}): Promise<boolean> {
  const r = await sendMessage(env, "⏰ Today's scheduled briefing could not be prepared in time. Send /brief for a fresh one, or /status to see what went wrong.", undefined, deps);
  return r.kind === "sent";
}

export async function sendUnknownNotice(env: Env, deps: DeliverDeps = {}): Promise<boolean> {
  const r = await sendMessage(env, "⚠️ I couldn't confirm that this morning's briefing reached you (Telegram didn't answer). I haven't resent it to avoid a duplicate. If you didn't receive it, send /brief.", undefined, deps);
  return r.kind === "sent";
}
