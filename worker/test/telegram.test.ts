import { describe, expect, it } from "vitest";
import { isAuthorized, sendMessage, splitMessage, verifyWebhookSecret, type TgUpdate } from "../src/telegram";
import { fakeFetch, jsonRes, makeEnv, noSleep, OWNER, tgOk } from "./helpers";

describe("splitMessage", () => {
  it("keeps short text whole", () => expect(splitMessage("hello")).toEqual(["hello"]));
  it("splits on section boundaries without losing or cutting content", () => {
    const sections = Array.from({ length: 12 }, (_, i) => `Section ${i}\n` + "• item line ".repeat(30).trim());
    const parts = splitMessage(sections.join("\n\n"), 1000);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 1000)).toBe(true);
    expect(parts.join("\n\n")).toBe(sections.join("\n\n")); // nothing dropped, order kept, sections intact
    for (const p of parts) expect(p.split("\n\n").every((s) => sections.includes(s))).toBe(true);
  });
  it("falls back to lines, then hard-splits only a single oversized line", () => {
    const longLine = "x".repeat(2500);
    const parts = splitMessage(`head\n\n${longLine}`, 1000);
    expect(parts.join("")).toContain(longLine);
    expect(parts.every((p) => p.length <= 1000)).toBe(true);
  });
});

describe("webhook authentication", () => {
  const env = makeEnv();
  it("accepts only the exact secret token", () => {
    expect(verifyWebhookSecret(env, env.TELEGRAM_WEBHOOK_SECRET)).toBe(true);
    expect(verifyWebhookSecret(env, "wrong")).toBe(false);
    expect(verifyWebhookSecret(env, null)).toBe(false);
    expect(verifyWebhookSecret({ ...env, TELEGRAM_WEBHOOK_SECRET: "" }, "")).toBe(false);
  });
  const msg = (chatId: number, type: string, fromId: number): TgUpdate => ({ update_id: 1, message: { message_id: 1, text: "/brief", chat: { id: chatId, type }, from: { id: fromId } } });
  it("authorises only the owner's private chat AND user id", () => {
    expect(isAuthorized(env, msg(Number(OWNER), "private", Number(OWNER)))).toBe(true);
    expect(isAuthorized(env, msg(Number(OWNER), "group", Number(OWNER)))).toBe(false);
    expect(isAuthorized(env, msg(999, "private", Number(OWNER)))).toBe(false);
    expect(isAuthorized(env, msg(Number(OWNER), "private", 999))).toBe(false);
    const cb = (chat: number, from: number): TgUpdate => ({ update_id: 2, callback_query: { id: "q", data: "d:x", from: { id: from }, message: { message_id: 1, chat: { id: chat, type: "private" } } } });
    expect(isAuthorized(env, cb(Number(OWNER), Number(OWNER)))).toBe(true);
    expect(isAuthorized(env, cb(Number(OWNER), 1))).toBe(false);
    expect(isAuthorized(env, { update_id: 3 })).toBe(false);
  });
});

describe("sendMessage outcome classification (never guess delivery)", () => {
  const env = makeEnv();
  it("sent on 200", async () => {
    const f = fakeFetch([() => tgOk(77)]);
    expect(await sendMessage(env, "hi", undefined, { fetchImpl: f.fn, sleep: noSleep })).toEqual({ kind: "sent", messageId: 77 });
  });
  it("retries a 429 (provably not delivered) and then sends", async () => {
    let n = 0;
    const f = fakeFetch([() => (++n === 1 ? jsonRes({ ok: false, parameters: { retry_after: 1 } }, 429) : tgOk(5))]);
    expect((await sendMessage(env, "hi", undefined, { fetchImpl: f.fn, sleep: noSleep })).kind).toBe("sent");
    expect(f.calls).toHaveLength(2);
  });
  it("reports a confirmed failure for 4xx (bad token / chat)", async () => {
    const f = fakeFetch([() => jsonRes({ ok: false, description: "chat not found" }, 400)]);
    expect((await sendMessage(env, "hi", undefined, { fetchImpl: f.fn, sleep: noSleep })).kind).toBe("failed");
    expect(f.calls).toHaveLength(1);
  });
  it("treats 5xx as UNKNOWN and sends exactly once (no blind resend)", async () => {
    const f = fakeFetch([() => new Response("bad gateway", { status: 502 })]);
    expect((await sendMessage(env, "hi", undefined, { fetchImpl: f.fn, sleep: noSleep })).kind).toBe("unknown");
    expect(f.calls).toHaveLength(1);
  });
  it("treats timeouts as UNKNOWN and sends exactly once", async () => {
    const calls: number[] = [];
    const f = (async () => { calls.push(1); throw new DOMException("t", "TimeoutError"); }) as unknown as typeof fetch;
    expect((await sendMessage(env, "hi", undefined, { fetchImpl: f, sleep: noSleep })).kind).toBe("unknown");
    expect(calls).toHaveLength(1);
  });
  it("reports persistent 429 as rate_limited (confirmed not delivered)", async () => {
    const f = fakeFetch([() => jsonRes({ ok: false, parameters: { retry_after: 1 } }, 429)]);
    expect((await sendMessage(env, "hi", undefined, { fetchImpl: f.fn, sleep: noSleep })).kind).toBe("rate_limited");
  });
});
