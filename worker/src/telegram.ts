import { ApiError, requestJson } from "./http";
import type { Env } from "./types";
import { safeEqual } from "./util";

export interface InlineButton { text: string; callback_data?: string; url?: string }
export type Keyboard = InlineButton[][];

export type SendOutcome =
  | { kind: "sent"; messageId: number }
  /** Telegram definitively rejected (4xx other than 429); nothing was delivered. */
  | { kind: "failed"; cls: string; message: string }
  /** 429 persisted after bounded retries; definitely not delivered. */
  | { kind: "rate_limited"; message: string }
  /** Timeout, network or 5xx: the message MAY have been delivered. Never blindly resend. */
  | { kind: "unknown"; cls: string };

const MAX_PART = 3600; // Telegram hard limit is 4096; leave room for entity escaping.

export async function tg<T = unknown>(env: Env, method: string, payload: Record<string, unknown>, o: { retries?: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<T> {
  const res = await requestJson<{ ok: boolean; result: T; description?: string }>(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) },
    {
      service: "telegram", timeoutMs: 8000, retries: o.retries ?? 0, fetchImpl: o.fetchImpl, sleep: o.sleep,
      // Only a 429 is safe to retry for a send: Telegram guarantees it was not processed.
      retryable: (e) => e.cls === "rate_limit",
    },
  );
  if (!res.ok) throw new ApiError("client", `telegram ${method}: ${res.description ?? "rejected"}`);
  return res.result;
}

export async function sendMessage(env: Env, text: string, keyboard?: Keyboard, opts: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<SendOutcome> {
  try {
    const r = await tg<{ message_id: number }>(env, "sendMessage", {
      chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
      ...(keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    }, { retries: 2, ...opts });
    return { kind: "sent", messageId: r.message_id };
  } catch (e) {
    if (!(e instanceof ApiError)) return { kind: "unknown", cls: "network" };
    if (e.cls === "rate_limit") return { kind: "rate_limited", message: e.message };
    if (e.cls === "auth" || e.cls === "client") return { kind: "failed", cls: e.cls, message: e.message };
    return { kind: "unknown", cls: e.cls };
  }
}

export type TgDeps = { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> };

export const answerCallback = (env: Env, id: string, text: string, alert = false, d: TgDeps = {}) =>
  tg(env, "answerCallbackQuery", { callback_query_id: id, text: text.slice(0, 190), show_alert: alert }, d).catch(() => undefined);

export const editMessage = (env: Env, messageId: number, text: string, keyboard?: Keyboard, d: TgDeps = {}) =>
  tg(env, "editMessageText", {
    chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: keyboard ?? [] },
  }, d);

export const editKeyboard = (env: Env, messageId: number, keyboard: Keyboard, d: TgDeps = {}) =>
  tg(env, "editMessageReplyMarkup", { chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId, reply_markup: { inline_keyboard: keyboard } }, d);

/**
 * Split on whole sections first (blank-line separated), then whole lines, and only as a last resort
 * inside a line. Never cuts mid-section when it can avoid it and never drops content.
 */
export function splitMessage(text: string, limit = MAX_PART): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let cur = "";
  const push = () => { if (cur.trim()) parts.push(cur.trimEnd()); cur = ""; };
  const add = (chunk: string, sep: string) => {
    if (cur && (cur + sep + chunk).length > limit) push();
    cur = cur ? cur + sep + chunk : chunk;
  };
  for (const section of text.split("\n\n")) {
    if (section.length <= limit) { add(section, "\n\n"); continue; }
    push();
    for (const line of section.split("\n")) {
      if (line.length <= limit) { add(line, "\n"); continue; }
      push();
      for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
    }
    push();
  }
  push();
  return parts;
}

export interface TgUpdate {
  update_id: number;
  message?: { message_id: number; text?: string; chat: { id: number; type: string }; from?: { id: number } };
  callback_query?: { id: string; data?: string; from: { id: number }; message?: { message_id: number; chat: { id: number; type: string }; reply_markup?: { inline_keyboard?: Keyboard } } };
}

export function verifyWebhookSecret(env: Env, header: string | null): boolean {
  return !!env.TELEGRAM_WEBHOOK_SECRET && header !== null && safeEqual(header, env.TELEGRAM_WEBHOOK_SECRET);
}

/** Only the owner's private chat, from the owner's own user id. */
export function isAuthorized(env: Env, u: TgUpdate): boolean {
  const owner = String(env.TELEGRAM_CHAT_ID);
  if (u.message) return u.message.chat.type === "private" && String(u.message.chat.id) === owner && String(u.message.from?.id) === owner;
  const q = u.callback_query;
  if (q) return q.message?.chat.type === "private" && String(q.message.chat.id) === owner && String(q.from.id) === owner;
  return false;
}
