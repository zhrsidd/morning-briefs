import { describe, expect, it } from "vitest";
import { ApiError, backoffMs, requestJson } from "../src/http";
import { fakeFetch, jsonRes } from "./helpers";

const base = { service: "svc", sleep: async () => undefined, random: () => 0.5 };

describe("requestJson", () => {
  it("retries transient failures with jittered backoff then succeeds", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const f = fakeFetch([() => (++n < 3 ? new Response("x", { status: 503 }) : jsonRes({ ok: 1 }))]);
    const r = await requestJson("https://x.test/a", {}, { ...base, fetchImpl: f.fn, retries: 3, sleep: async (ms) => void sleeps.push(ms) });
    expect(r).toEqual({ ok: 1 });
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([backoffMs(0, () => 0.5), backoffMs(1, () => 0.5)]);
    expect(sleeps[1]!).toBeGreaterThan(sleeps[0]!);
  });
  it("honours Retry-After for 429 and classifies it as rate_limit", async () => {
    const sleeps: number[] = [];
    const f = fakeFetch([() => new Response("{}", { status: 429, headers: { "retry-after": "3" } })]);
    await expect(requestJson("https://x.test/a", {}, { ...base, fetchImpl: f.fn, retries: 1, sleep: async (m) => void sleeps.push(m) })).rejects.toMatchObject({ cls: "rate_limit" });
    expect(sleeps[0]).toBeGreaterThanOrEqual(3000);
  });
  it("does not retry auth or client errors", async () => {
    const f = fakeFetch([() => new Response("{}", { status: 401 })]);
    await expect(requestJson("https://x.test/a", {}, { ...base, fetchImpl: f.fn })).rejects.toMatchObject({ cls: "auth" });
    expect(f.calls).toHaveLength(1);
  });
  it("classifies timeouts and network errors as ambiguous", async () => {
    const t = (async () => { throw new DOMException("t", "TimeoutError"); }) as unknown as typeof fetch;
    const e = await requestJson("https://x.test/a", {}, { ...base, fetchImpl: t, retries: 0 }).catch((x) => x as ApiError);
    expect(e).toMatchObject({ cls: "timeout", ambiguous: true });
  });
  it("stops retrying when the total wait budget would be exceeded", async () => {
    const f = fakeFetch([() => new Response("{}", { status: 429, headers: { "retry-after": "60" } })]);
    await expect(requestJson("https://x.test/a", {}, { ...base, fetchImpl: f.fn, retries: 5, maxTotalWaitMs: 5000 })).rejects.toBeInstanceOf(ApiError);
    expect(f.calls).toHaveLength(1);
  });
  it("redacts bot tokens from error messages", () => {
    expect(new ApiError("client", "failed https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ/x").message).not.toContain("ABCDEFGHIJ");
  });
});
