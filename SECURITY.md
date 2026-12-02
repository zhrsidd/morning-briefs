# Security and privacy

## Threat model in one paragraph
A single-owner personal assistant that reads private school email/notices and can modify a Notion task list. Attackers: anyone who can send you email or edit the notices document (prompt injection), anyone who finds the Worker URL, anyone who can message the bot.

## Controls
* **Secrets**: Cloudflare encrypted secrets only (`wrangler secret put`). Nothing in git, `.env.example` has names only. Logs and stored errors pass through `redact()` (bot tokens, bearer/Notion/Google tokens, e-mail addresses).
* **Telegram**: webhook requires `X-Telegram-Bot-Api-Secret-Token` (constant-time compare, 403 otherwise). Every update must be from a *private* chat whose chat id **and** sender id equal `TELEGRAM_CHAT_ID`; others are silently ignored with no outbound call. Updates are de-duplicated by `update_id`. Ambiguous/state-changing text commands need a single-use, 10-minute confirmation token.
* **Admin/diagnostic endpoints** (`/admin/*`): bearer `ADMIN_TOKEN` (≥24 chars, constant-time); respond **404** otherwise so they are not discoverable. `/healthz` returns `{"ok":true}` only. Export contains state/metadata, never credentials, snapshots or task titles.
* **Ingest** (`/ingest/*`): HMAC-SHA256 over `timestamp.source.body`, 5-minute replay window, 200 kB cap, source-bound signature, schema validation and field truncation. Disabled unless `INGEST_SECRET` is set.
* **Prompt injection / unauthorised actions**: model output is data, not instructions. Output is schema-validated; evidence must be a literal quote; deadlines must appear in the text; the model cannot select tools, ids, recipients or URLs; extracted items need human approval unless sender-trusted + high-confidence + verified date. Notion writes are limited to the Master Tasks data source (page parent is verified before every write) and never delete.
* **Least privilege**: Notion integration needs access to Master Tasks (read + update + insert content) and to the Exams & Assessments database (read only; the Worker has no code path that writes to it). Google: `calendar.readonly`, `documents.readonly`, `gmail.readonly` — no send/modify scopes exist in this system. The Worker cannot send e-mail.
* **Privacy**: no full emails or documents stored; D1 keeps subject (≤140 chars), sender *domain*, thread link, a hash, ≤280-char notice summaries, and obligation title/due/evidence (≤200 chars). Retention schedule in DEPLOYMENT.md.
* **AI data-processing**: AI is **off by default**. Workers AI terms (checked Dec 2026): no training on customer content, no retention of inputs/outputs for standard inference. Whether sending school e-mail snippets to Cloudflare as a processor is acceptable under *your school's* acceptable-use/data policy is **your** decision; turn on with `/settings ai on` only after checking. The deterministic path works without it.
* **Dependencies**: runtime has zero npm dependencies; dev dependencies only (typescript, vitest, eslint, wrangler).

## Known limits
* The webhook secret and bot token are shared secrets: rotate via BotFather (token) / `wrangler secret put` + `/admin/register-webhook` (secret).
* Telegram messages are not end-to-end encrypted; do not use for sensitive records.
* Workers Free has no built-in alerting. The system reports its own failures in the briefing and `/status`, but if the Worker itself is not running you will notice by absence — use Cloudflare's email notification for failed cron invocations if available.

Report problems privately to the repository owner.
