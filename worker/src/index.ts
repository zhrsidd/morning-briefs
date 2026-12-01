import { handleUpdate } from "./commands";
import { all, logError, run } from "./db";
import { handleIngest } from "./ingest";
import { tick } from "./orchestrator";
import { setDeliveryMode } from "./settings";
import { loadHealth } from "./sources/health";
import { tg, verifyWebhookSecret, type TgUpdate } from "./telegram";
import { qatarDate } from "./time";
import type { Env } from "./types";
import { safeEqual } from "./util";

const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { "cache-control": "no-store" } });

function isAdmin(env: Env, req: Request): boolean {
  const h = req.headers.get("authorization") ?? "";
  return !!env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 24 && h.startsWith("Bearer ") && safeEqual(h.slice(7), env.ADMIN_TOKEN);
}

async function admin(env: Env, req: Request, path: string, now: Date): Promise<Response> {
  if (path === "/admin/status" && req.method === "GET") {
    const runs = await all(env.DB, "SELECT run_date,delivery_state,delivered_at,late FROM briefing_runs ORDER BY run_date DESC LIMIT 7");
    const stages = await all(env.DB, "SELECT run_date,stage,status,attempts,last_error FROM stage_runs ORDER BY run_date DESC LIMIT 15");
    return json({ now: now.toISOString(), qatarDate: qatarDate(now), health: await loadHealth(env.DB, now), runs, stages });
  }
  if (path === "/admin/tick" && req.method === "POST") return json(await tick(env, now));
  if (path === "/admin/mode" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { mode?: string };
    if (body.mode !== "live" && body.mode !== "shadow") return json({ error: "mode must be live|shadow" }, 400);
    await setDeliveryMode(env, body.mode);
    // Cutover convenience: a briefing that was only rendered in shadow today becomes deliverable.
    if (body.mode === "live") await run(env.DB, "UPDATE briefing_runs SET delivery_state='pending' WHERE run_date=? AND delivery_state='shadow'", qatarDate(now));
    return json({ ok: true, mode: body.mode });
  }
  if (path === "/admin/baseline-notices" && req.method === "POST") {
    // First-run helper: treat every notice currently in the document as already announced, so only future
    // changes appear in briefings (the v1 notices state no longer exists to import).
    const n = await run(env.DB, "UPDATE notices SET announced_on=? WHERE status='active' AND announced_on IS NULL", qatarDate(now));
    return json({ ok: true, baselined: n });
  }
  if (path === "/admin/register-webhook" && req.method === "POST") {
    const url = new URL(req.url);
    await tg(env, "setWebhook", { url: `${url.origin}/telegram`, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"], drop_pending_updates: false });
    return json({ ok: true, webhook: `${url.origin}/telegram` });
  }
  if (path === "/admin/webhook-info" && req.method === "GET") {
    const i = await tg<Record<string, unknown>>(env, "getWebhookInfo", {});
    // host + counters only; never echo the secret or full URL query
    return json({ host: i.url ? new URL(String(i.url)).host : null, pending: i.pending_update_count, last_error: i.last_error_message ?? null, allowed_updates: i.allowed_updates });
  }
  if (path === "/admin/export" && req.method === "GET") {
    // Operational backup: state and metadata only. Secrets, task titles cache and snapshots are deliberately excluded.
    const tables = ["settings", "briefing_runs", "stage_runs", "source_state", "notices", "obligations", "emails", "ai_usage", "delivery_attempts"];
    const out: Record<string, unknown[]> = {};
    for (const t of tables) out[t] = await all(env.DB, `SELECT * FROM ${t}`);
    return json({ exported_at: now.toISOString(), schema: 1, tables: out });
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const now = new Date();
    try {
      if (url.pathname === "/healthz") return json({ ok: true });
      if (url.pathname === "/telegram") {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        if (!verifyWebhookSecret(env, req.headers.get("x-telegram-bot-api-secret-token"))) return new Response(null, { status: 403 });
        const update = (await req.json().catch(() => null)) as TgUpdate | null;
        if (!update || typeof update.update_id !== "number") return json({ ok: true });
        try { await handleUpdate(env, update); } catch (e) { await logError(env.DB, "telegram", "exception", e instanceof Error ? e.message : String(e)); }
        return json({ ok: true }); // always 200 once authenticated: Telegram must not retry-storm
      }
      if (url.pathname.startsWith("/ingest/") && req.method === "POST") return await handleIngest(env, url.pathname.slice(8), req, now);
      if (url.pathname.startsWith("/admin/")) return isAdmin(env, req) ? await admin(env, req, url.pathname, now) : new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    } catch (e) {
      await logError(env.DB, "fetch", "exception", e instanceof Error ? e.message : String(e));
      return json({ error: "internal" }, 500);
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(tick(env, new Date()).then(() => undefined, (e) => logError(env.DB, "cron", "exception", e instanceof Error ? e.message : String(e))));
  },
} satisfies ExportedHandler<Env>;
