import { describe, expect, it } from "vitest";
import { handleIngest, validateIngest } from "../src/ingest";
import { hmacHex } from "../src/util";
import { getSnapshot } from "../src/sources/health";
import { makeEnv } from "./helpers";

const now = new Date("2026-12-01T02:30:00Z");
async function signed(env: ReturnType<typeof makeEnv>, source: string, body: string, ts = String(Math.floor(now.getTime() / 1000)), sig?: string) {
  const s = sig ?? (await hmacHex(env.INGEST_SECRET!, `${ts}.${source}.${body}`));
  return new Request(`https://w.test/ingest/${source}`, { method: "POST", body, headers: { "x-timestamp": ts, "x-signature": s } });
}

describe("signed handoff endpoint", () => {
  it("accepts a correctly signed payload and stores the latest snapshot", async () => {
    const env = makeEnv();
    const body = JSON.stringify({ text: "Date: 1.12.26\nTopic: x" });
    expect((await handleIngest(env, "notices", await signed(env, "notices", body), now)).status).toBe(200);
    expect((await getSnapshot(env.DB, "ingest:notices"))!.payload).toContain("Topic: x");
  });
  it("accepts the Apps Script ASCII-escaped body with emoji, a split surrogate pair and curly quotes", async () => {
    const env = makeEnv();
    // Same escaping as apps-script/Code.gs post_(): every non-ASCII UTF-16 unit becomes \uXXXX before signing.
    const escapeAscii = (s: string) => s.replace(/[\u007f-￿]/g, (c) => "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4));
    const subject = "Trip \u{1F600} ’quoted’ café";
    const cutSnippet = "snippet ends mid-emoji \ud83d"; // a 300-char slice can split a surrogate pair
    const body = escapeAscii(JSON.stringify({ messages: [{ messageId: "m1", threadId: "t1", subject, fromDomain: "example.org", receivedAt: "2026-12-01T01:00:00Z", link: "https://mail.test/t1", snippet: cutSnippet }] }));
    expect([...body].every((ch) => ch.charCodeAt(0) < 128)).toBe(true);
    expect((await handleIngest(env, "gmail", await signed(env, "gmail", body), now)).status).toBe(200);
    const stored = JSON.parse((await getSnapshot(env.DB, "ingest:gmail"))!.payload) as { messages: { subject: string }[] };
    expect(stored.messages[0]!.subject).toBe(subject);
  });
  it.each([["bad signature", "0".repeat(64), undefined], ["tampered body", undefined, "tamper"]])("rejects %s", async (_n, sig, tamper) => {
    const env = makeEnv();
    const body = JSON.stringify({ text: "hello" });
    const req = tamper ? new Request("https://w.test/ingest/notices", { method: "POST", body: body + " ", headers: (await signed(env, "notices", body)).headers }) : await signed(env, "notices", body, undefined, sig);
    expect((await handleIngest(env, "notices", req, now)).status).toBe(403);
  });
  it("rejects replays outside the 5-minute window", async () => {
    const env = makeEnv();
    const body = JSON.stringify({ text: "hello" });
    const old = String(Math.floor(now.getTime() / 1000) - 600);
    expect((await handleIngest(env, "notices", await signed(env, "notices", body, old), now)).status).toBe(401);
  });
  it("signature binds the source: a calendar signature cannot be replayed against notices", async () => {
    const env = makeEnv();
    const body = JSON.stringify({ text: "hello" });
    const req = await signed(env, "calendar", body);
    expect((await handleIngest(env, "notices", new Request("https://w.test/ingest/notices", { method: "POST", body, headers: req.headers }), now)).status).toBe(403);
  });
  it("is disabled without a secret, 404s unknown sources, caps size", async () => {
    expect((await handleIngest(makeEnv({ INGEST_SECRET: undefined }), "notices", new Request("https://w.test/", { method: "POST", body: "{}" }), now)).status).toBe(503);
    expect((await handleIngest(makeEnv(), "secrets", new Request("https://w.test/", { method: "POST", body: "{}" }), now)).status).toBe(404);
    const env = makeEnv();
    expect((await handleIngest(env, "notices", await signed(env, "notices", "x".repeat(300_000)), now)).status).toBe(413);
  });
  it("validates and truncates payloads", () => {
    expect(validateIngest("notices", { text: "" })).toBeNull();
    expect(validateIngest("calendar", { events: "no" })).toBeNull();
    const c = validateIngest("calendar", { events: [{ id: "1", title: "x".repeat(500), start: "2026-12-01T05:00:00Z", end: "2026-12-01T06:00:00Z" }, { id: "2", start: "garbage", end: "x" }, null] })!;
    expect((c.events as { title: string }[])).toHaveLength(1);
    expect((c.events as { title: string }[])[0]!.title.length).toBe(120);
  });
});
