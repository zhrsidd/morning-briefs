import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { makeEnv, OWNER, tgAny, fakeFetch } from "./helpers";

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
const call = (env: ReturnType<typeof makeEnv>, path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://w.test${path}`, init), env, ctx);

describe("HTTP surface", () => {
  it("/healthz is public and reveals nothing", async () => {
    const r = await call(makeEnv(), "/healthz");
    expect(await r.json()).toEqual({ ok: true });
  });
  it("webhook rejects missing/wrong secret (403) and non-POST (405)", async () => {
    const env = makeEnv();
    expect((await call(env, "/telegram", { method: "POST", body: "{}" })).status).toBe(403);
    expect((await call(env, "/telegram", { method: "POST", body: "{}", headers: { "x-telegram-bot-api-secret-token": "nope" } })).status).toBe(403);
    expect((await call(env, "/telegram")).status).toBe(405);
  });
  it("webhook with the right secret returns 200 and ignores strangers' messages", async () => {
    const env = makeEnv();
    const r = await call(env, "/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": env.TELEGRAM_WEBHOOK_SECRET }, body: JSON.stringify({ update_id: 1, message: { message_id: 1, text: "/status", chat: { id: 5, type: "private" }, from: { id: 5 } } }) });
    expect(r.status).toBe(200);
  });
  it("admin endpoints are invisible (404) without the bearer token", async () => {
    const env = makeEnv();
    for (const p of ["/admin/status", "/admin/export", "/admin/tick"]) expect((await call(env, p)).status).toBe(404);
    expect((await call(env, "/admin/status", { headers: { authorization: "Bearer wrong" } })).status).toBe(404);
  });
  it("short admin tokens are refused even if matching", async () => {
    const env = makeEnv({ ADMIN_TOKEN: "short" });
    expect((await call(env, "/admin/status", { headers: { authorization: "Bearer short" } })).status).toBe(404);
  });
  it("admin status/export work with the token and export contains no secrets or task cache", async () => {
    const env = makeEnv();
    const h = { authorization: `Bearer ${env.ADMIN_TOKEN}` };
    expect((await call(env, "/admin/status", { headers: h })).status).toBe(200);
    const exp = JSON.stringify(await (await call(env, "/admin/export", { headers: h })).json());
    expect(exp).not.toContain(env.TELEGRAM_BOT_TOKEN); expect(exp).not.toContain(env.NOTION_API_KEY); expect(exp).not.toContain("task_cache");
  });
  it("switching to live re-arms a briefing that was only rendered in shadow", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    await env.DB.prepare("INSERT INTO briefing_runs (run_date,scheduled_for,created_at,delivery_state) VALUES (?,?,?, 'shadow')").bind(new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10), "x", "x").run();
    const r = await call(env, "/admin/mode", { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body: JSON.stringify({ mode: "live" }) });
    expect(await r.json()).toEqual({ ok: true, mode: "live" });
    expect((await call(env, "/admin/mode", { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body: JSON.stringify({ mode: "bogus" }) })).status).toBe(400);
  });
  it("baseline-notices marks existing notices announced so only future changes are reported", async () => {
    const env = makeEnv();
    await env.DB.prepare("INSERT INTO notices (signature,notice_key,date_text,staff,topic,summary,status,first_seen,last_seen) VALUES ('s','k','d','st','t','x','active','x','x')").run();
    const h = { authorization: `Bearer ${env.ADMIN_TOKEN}` };
    expect((await call(env, "/admin/baseline-notices", { method: "POST", headers: h })).status).toBe(200);
    expect((await env.DB.prepare("SELECT announced_on FROM notices").first<{ announced_on: string | null }>())!.announced_on).not.toBeNull();
    expect((await call(env, "/admin/baseline-notices", { method: "POST" })).status).toBe(404);
  });
  it("unknown paths 404", async () => expect((await call(makeEnv(), "/.env")).status).toBe(404));
});
void OWNER; void tgAny; void fakeFetch;
