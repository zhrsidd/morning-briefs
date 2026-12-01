import { ApiError, requestJson } from "./http";
import type { Env, Priority, Task } from "./types";
import { toQatarDate } from "./time";

const VERSION = "2025-09-03";
const PAGE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
export const isPageId = (s: string) => PAGE_ID.test(s);

export interface NotionCtx { env: Env; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; onAttempt?: () => void }

async function call<T>(c: NotionCtx, method: string, path: string, body?: unknown, retries = 2): Promise<T> {
  return requestJson<T>(`https://api.notion.com/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${c.env.NOTION_API_KEY}`, "notion-version": VERSION, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, { service: "notion", timeoutMs: 9000, retries, fetchImpl: c.fetchImpl, sleep: c.sleep, onAttempt: c.onAttempt });
}

interface NotionPage {
  id: string; url?: string; archived?: boolean; in_trash?: boolean;
  parent?: { type?: string; data_source_id?: string };
  properties?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export function pageToTask(page: NotionPage): Task | null {
  const p = page.properties ?? {};
  if (p["Completed"]?.checkbox || p["Status"]?.select?.name === "Done") return null;
  const title = ((p["Task Name"]?.title ?? []) as { plain_text?: string }[]).map((t) => t.plain_text ?? "").join("").trim() || "Untitled task";
  const pr = p["Priority"]?.select?.name;
  const priority: Priority = pr === "High" || pr === "Low" ? pr : "Medium";
  return {
    id: page.id, title, priority, url: page.url,
    due: p["Due Date"]?.date?.start ? toQatarDate(p["Due Date"].date.start) : null,
    scheduled: p["Scheduled Date"]?.date?.start ? toQatarDate(p["Scheduled Date"].date.start) : null,
  };
}

/** All incomplete tasks. Throws rather than returning a partial list (a partial list would silently hide tasks). */
export async function queryActiveTasks(c: NotionCtx, maxPages = 6): Promise<Task[]> {
  const out: Task[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const r = await call<{ results: NotionPage[]; has_more: boolean; next_cursor?: string }>(
      c, "POST", `data_sources/${c.env.NOTION_DATA_SOURCE_ID}/query`,
      { page_size: 100, filter: { property: "Completed", checkbox: { equals: false } }, ...(cursor ? { start_cursor: cursor } : {}) });
    for (const pg of r.results) { const t = pageToTask(pg); if (t) out.push(t); }
    if (!r.has_more) return out;
    cursor = r.next_cursor;
    if (!cursor) throw new ApiError("invalid", "notion: incomplete pagination");
  }
  throw new ApiError("invalid", "notion: too many tasks to read within the request budget; refusing a partial list");
}

export async function getTaskPage(c: NotionCtx, id: string): Promise<NotionPage | null> {
  if (!isPageId(id)) return null;
  const pg = await call<NotionPage>(c, "GET", `pages/${id}`);
  if (pg.archived || pg.in_trash) return null;
  if (pg.parent?.type !== "data_source_id" || pg.parent.data_source_id !== c.env.NOTION_DATA_SOURCE_ID) return null;
  return pg;
}

export const isDone = (pg: NotionPage) => pg.properties?.["Completed"]?.checkbox === true || pg.properties?.["Status"]?.select?.name === "Done";
export const pageTitle = (pg: NotionPage) => pageToTask({ ...pg, properties: { ...pg.properties, Completed: { checkbox: false }, Status: {} } })?.title ?? "Task";

/** Mark done. Same two writes as the legacy Vercel handler so existing Notion views keep working. */
export async function completeTask(c: NotionCtx, id: string): Promise<"done" | "already_done" | "not_found"> {
  const pg = await getTaskPage(c, id);
  if (!pg) return "not_found";
  if (isDone(pg)) return "already_done";
  await call(c, "PATCH", `pages/${id}`, { properties: { Status: { select: { name: "Done" } }, Completed: { checkbox: true } } });
  return "done";
}

export async function setDueDate(c: NotionCtx, id: string, date: string): Promise<"ok" | "not_found"> {
  const pg = await getTaskPage(c, id);
  if (!pg) return "not_found";
  await call(c, "PATCH", `pages/${id}`, { properties: { "Due Date": { date: { start: date } } } });
  return "ok";
}

export interface NewTask { title: string; due: string | null; priority: Priority; taskType?: string; link?: string; notes?: string; inbox?: boolean; status?: string }

export function newTaskProperties(t: NewTask): Record<string, unknown> {
  const props: Record<string, unknown> = {
    "Task Name": { title: [{ text: { content: t.title.slice(0, 200) } }] },
    Priority: { select: { name: t.priority } },
    ...(t.due ? { "Due Date": { date: { start: t.due } } } : {}),
    ...(t.taskType ? { "Task Type": { select: { name: t.taskType } } } : {}),
    ...(t.link ? { Document: { url: t.link } } : {}),
    ...(t.notes ? { Notes: { rich_text: [{ text: { content: t.notes.slice(0, 1800) } }] } } : {}),
  };
  if (t.inbox) props["Status"] = { select: { name: "Inbox" } };
  else if (t.status) props["Status"] = { select: { name: t.status } };
  return props;
}

/** Look for an existing open task with the exact title; guards against a crash between create and our D1 mapping write. */
export async function findOpenByTitle(c: NotionCtx, title: string): Promise<string | null> {
  const r = await call<{ results: NotionPage[] }>(c, "POST", `data_sources/${c.env.NOTION_DATA_SOURCE_ID}/query`, {
    page_size: 5,
    filter: { and: [{ property: "Task Name", title: { equals: title.slice(0, 200) } }, { property: "Completed", checkbox: { equals: false } }] },
  });
  return r.results[0]?.id ?? null;
}

export async function createTask(c: NotionCtx, t: NewTask): Promise<{ id: string; url?: string }> {
  // Create is not idempotent upstream: never auto-retry it (a retry after a timeout could duplicate).
  const pg = await call<NotionPage>(c, "POST", "pages", {
    parent: { type: "data_source_id", data_source_id: c.env.NOTION_DATA_SOURCE_ID },
    properties: newTaskProperties(t),
  }, 0);
  return { id: pg.id, url: pg.url };
}

/** Update only the fields the sync owns. Idempotent (PATCH), so safe to retry. */
export async function updateTaskFields(c: NotionCtx, id: string, f: { due: string | null; priority: Priority }): Promise<void> {
  await call(c, "PATCH", `pages/${id}`, { properties: { "Due Date": { date: f.due ? { start: f.due } : null }, Priority: { select: { name: f.priority } } } });
}
