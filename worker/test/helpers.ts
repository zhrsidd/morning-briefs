import { makeDb } from "./fakeD1";
import type { Env } from "../src/types";

export const OWNER = "424242";
export const PAGE_A = "11111111-1111-1111-1111-111111111111";
export const PAGE_B = "22222222-2222-2222-2222-222222222222";
export const DS = "00000000-aaaa-bbbb-cccc-000000000000";

export function makeEnv(over: Partial<Env> = {}): Env {
  return {
    DB: makeDb(), TELEGRAM_BOT_TOKEN: "123456:TESTTOKENTESTTOKENTESTTOKENTEST", TELEGRAM_CHAT_ID: OWNER, TELEGRAM_WEBHOOK_SECRET: "whsec_test_secret_value_1234567890",
    NOTION_API_KEY: "secret_test", ADMIN_TOKEN: "admin-token-admin-token-admin-token", INGEST_SECRET: "ingest-secret",
    TIMEZONE: "Asia/Qatar", DELIVERY_MODE: "live", NOTION_DATA_SOURCE_ID: DS, NOTION_DB_URL: "https://notion.example/db",
    NOTICES_DOC_ID: "DOCID", AI_MODEL: "@cf/test/model", ...over,
  };
}

export type Handler = (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;
export interface FakeFetch { fn: typeof fetch; calls: { url: string; method: string; body: unknown }[]; of: (re: RegExp) => { url: string; method: string; body: unknown }[] }

/** First matching handler wins; an unmatched request fails the test loudly (no accidental live calls). */
export function fakeFetch(handlers: Handler[]): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    let body: unknown = init.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* keep string */ } }
    calls.push({ url: url.href, method: init.method ?? "GET", body });
    for (const h of handlers) { const r = await h(url, init); if (r) return r; }
    throw new Error(`unexpected fetch: ${init.method ?? "GET"} ${url.href}`);
  }) as typeof fetch;
  return { fn, calls, of: (re) => calls.filter((c) => re.test(c.url)) };
}

export const jsonRes = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });

export const tgOk = (messageId = 1) => jsonRes({ ok: true, result: { message_id: messageId } });
export const tgHandler = (r: (n: number) => Response): Handler => { let n = 0; return (u) => (u.hostname === "api.telegram.org" && u.pathname.endsWith("/sendMessage") ? r(++n) : undefined); };
export const tgAny: Handler = (u) => (u.hostname === "api.telegram.org" ? jsonRes({ ok: true, result: { message_id: 99 } }) : undefined);

export function notionPage(id: string, title: string, o: { due?: string; scheduled?: string; priority?: string; done?: boolean; status?: string; parent?: string } = {}) {
  return {
    id, url: `https://notion.so/${id}`, archived: false, in_trash: false,
    parent: { type: "data_source_id", data_source_id: o.parent ?? DS },
    properties: {
      "Task Name": { title: [{ plain_text: title }] },
      Completed: { checkbox: o.done ?? false },
      Status: { select: o.status ? { name: o.status } : null },
      Priority: { select: o.priority ? { name: o.priority } : null },
      "Due Date": { date: o.due ? { start: o.due } : null },
      "Scheduled Date": { date: o.scheduled ? { start: o.scheduled } : null },
    },
  };
}

export const notionQuery = (pages: unknown[]): Handler => (u, i) =>
  u.hostname === "api.notion.com" && u.pathname.endsWith("/query") && i.method === "POST" ? jsonRes({ results: pages, has_more: false }) : undefined;

export const EXAMS_DS = "11111111-eeee-4444-8888-000000000000";

/** A page of the (synthetic) Exams & Assessments data source. */
export function examPage(id: string, title: string, o: { date?: string | null; type?: string; priority?: string; done?: boolean; status?: string; classroom?: string; archived?: boolean } = {}) {
  return {
    id, url: `https://notion.so/${id}`, archived: o.archived ?? false, in_trash: false,
    parent: { type: "data_source_id", data_source_id: EXAMS_DS },
    properties: {
      Assessment: { title: [{ plain_text: title }] },
      "Assessment Type": { select: o.type ? { name: o.type } : null },
      Date: { date: o.date === null ? null : { start: o.date ?? "2026-12-08" } },
      Status: { select: { name: o.status ?? "Upcoming" } },
      Completed: { checkbox: o.done ?? false },
      Priority: { select: o.priority ? { name: o.priority } : null },
      Classroom: { url: o.classroom ?? null },
    },
  };
}

/** Answers only queries against the exams data source, so a tasks query is never satisfied by it. */
export const examsQuery = (pages: unknown[]): Handler => (u, i) =>
  u.hostname === "api.notion.com" && u.pathname === `/v1/data_sources/${EXAMS_DS}/query` && i.method === "POST" ? jsonRes({ results: pages, has_more: false }) : undefined;

export const noSleep = async () => undefined;

/** Fake Workers AI that records calls and returns a scripted answer. */
export function fakeAi(answer: unknown | ((i: number) => unknown)) {
  const calls: unknown[] = [];
  const ai = { run: async (_m: string, input: unknown) => {
    calls.push(input);
    const a = typeof answer === "function" ? (answer as (i: number) => unknown)(calls.length) : answer;
    if (a instanceof Error) throw a;
    return { response: typeof a === "string" ? a : JSON.stringify(a) };
  } } as unknown as Ai;
  return { ai, calls };
}
