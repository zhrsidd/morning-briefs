import { redact, nowIso } from "./util";

export async function one<T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...args).first<T>()) ?? null;
}
export async function all<T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...args).all<T>()).results;
}
export async function run(db: D1Database, sql: string, ...args: unknown[]): Promise<number> {
  const r = await db.prepare(sql).bind(...args).run();
  return r.meta.changes ?? 0;
}

export async function logError(db: D1Database, scope: string, cls: string, message: string): Promise<void> {
  try {
    await run(db, "INSERT INTO error_log (at, scope, class, message) VALUES (?,?,?,?)", nowIso(), scope, cls, redact(message).slice(0, 300));
  } catch { /* logging must never throw */ }
}

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  return (await one<{ value: string }>(db, "SELECT value FROM settings WHERE key=?", key))?.value ?? null;
}
export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await run(db, "INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", key, value, nowIso());
}
