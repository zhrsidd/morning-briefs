// Telegram callback webhook for the private Notion morning briefing.
// Deploy as a Vercel Node.js function at /api/telegram.
const NOTION_SOURCE_ID = "421d6f67-939b-831f-9681-07cf1a2a96d0";
const NOTION_VERSION = "2025-09-03";
const PAGE_ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function credential(name) {
  // Preserve the existing sensitive Vercel value, whose key cannot be renamed.
  const value = process.env[name] || (name === "NOTION_API_KEY" ? process.env.NOITON_API_KEY : "");
  return (value || "").trim();
}

async function apiJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) throw new Error("Upstream request failed (" + response.status + ")");
  return body;
}
async function telegram(method, payload) {
  return apiJson("https://api.telegram.org/bot" + credential("TELEGRAM_BOT_TOKEN") + "/" + method, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
  });
}
async function notion(method, path, payload) {
  return apiJson("https://api.notion.com/v1/" + path, {
    method,
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + credential("NOTION_API_KEY"),
      "Notion-Version": NOTION_VERSION },
    ...(payload ? { body: JSON.stringify(payload) } : {})
  });
}
function belongsToMasterTasks(page) {
  const parent = page.parent || {};
  return parent.type === "data_source_id" && parent.data_source_id === NOTION_SOURCE_ID;
}
function pageTitle(page) {
  return (page.properties?.["Task Name"]?.title || []).map(t => t.plain_text || "").join("") || "Task";
}
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  const expected = credential("TELEGRAM_WEBHOOK_SECRET");
  if (!expected || req.headers["x-telegram-bot-api-secret-token"] !== expected) {
    console.warn("Telegram webhook authentication rejected", { configured: Boolean(expected), configurationWhitespace: process.env.TELEGRAM_WEBHOOK_SECRET !== expected });
    return res.status(403).end();
  }
  if (!credential("NOTION_API_KEY") || !credential("TELEGRAM_BOT_TOKEN") || !credential("TELEGRAM_CHAT_ID")) {
    return res.status(503).end();
  }
  const query = req.body?.callback_query;
  if (!query) return res.status(200).json({ ok: true });
  const chat = query.message?.chat;
  const isAuthorized = chat?.type === "private" &&
    String(chat.id) === credential("TELEGRAM_CHAT_ID") &&
    String(query.from?.id) === credential("TELEGRAM_CHAT_ID");
  if (!isAuthorized) return res.status(200).json({ ok: true });
  const data = String(query.data || "");
  if (data.startsWith("x:")) {
    await telegram("answerCallbackQuery", { callback_query_id: query.id, text: "Already completed." });
    return res.status(200).json({ ok: true });
  }
  if (!data.startsWith("d:") || !PAGE_ID_RE.test(data.slice(2))) {
    await telegram("answerCallbackQuery", { callback_query_id: query.id, text: "Invalid task button.", show_alert: true });
    return res.status(200).json({ ok: true });
  }
  try {
    const id = data.slice(2);
    const page = await notion("GET", "pages/" + id);
    if (!belongsToMasterTasks(page) || page.archived || page.in_trash) {
      await telegram("answerCallbackQuery", { callback_query_id: query.id, text: "Task is not in your Master Tasks.", show_alert: true });
      return res.status(200).json({ ok: true });
    }
    const already = page.properties?.Completed?.checkbox === true ||
      page.properties?.Status?.select?.name === "Done";
    if (!already) await notion("PATCH", "pages/" + id, { properties: {
      "Status": { select: { name: "Done" } }, "Completed": { checkbox: true }
    } });
    const oldRows = query.message?.reply_markup?.inline_keyboard || [];
    const rows = oldRows.map(row => row.map(button => button.callback_data === data ?
      { text: "✅ Completed", callback_data: "x:" + id } : button));
    if (query.message?.message_id && rows.length) {
      try {
        await telegram("editMessageReplyMarkup", {
          chat_id: chat.id, message_id: query.message.message_id, reply_markup: { inline_keyboard: rows }
        });
      } catch (error) {
        console.error("Task completed but Telegram button could not be refreshed:", error.message);
      }
    }
    await telegram("answerCallbackQuery", { callback_query_id: query.id,
      text: already ? "Already completed in Notion." : "Marked Done in Notion: " + pageTitle(page).slice(0, 100) });
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Task completion failed:", error.message);
    try { await telegram("answerCallbackQuery", { callback_query_id: query.id,
      text: "Could not update Notion. Please retry.", show_alert: true }); } catch {}
    return res.status(200).json({ ok: true });
  }
}

