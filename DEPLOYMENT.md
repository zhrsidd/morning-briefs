# Deployment (Cloudflare Worker + D1)

Everything below is **free**. Nothing here enables billing. Steps marked 👤 need you; this session could not do them (no Cloudflare API token, no Telegram/Notion secrets, no Google consent are available to the agent).

## 0. Prerequisites
* Node 22+, a free Cloudflare account (the account used in this session currently has no Workers/D1).
* Existing: Telegram bot token + your private chat id, Notion integration token with access to Master Tasks.

## 1. Create the database 👤
```bash
cd worker && npm ci
npx wrangler login                      # opens a browser; or export CLOUDFLARE_API_TOKEN
npx wrangler d1 create morning-brief     # copy database_id into wrangler.toml
npx wrangler d1 migrations apply morning-brief --remote   # also re-run after every upgrade that adds a migration, before `wrangler deploy`
```

## 2. Secrets 👤 (encrypted platform secrets – never commit)
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put NOTION_API_KEY
npx wrangler secret put NOTION_DATA_SOURCE_ID    # Master Tasks data-source id (kept out of git)
npx wrangler secret put NOTION_DB_URL            # link shown under the briefing
npx wrangler secret put NOTION_EXAMS_DATA_SOURCE_ID   # optional: Exams & Assessments data-source id (read-only); in Notion open the database, ••• → Connections, and add the same integration first
npx wrangler secret put NOTICES_DOC_ID           # id from the notices Google Doc URL
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET   # 32+ chars: A-Z a-z 0-9 _ -  (new value; do not reuse the Vercel one if you want clean rollback)
npx wrangler secret put ADMIN_TOKEN               # 32+ random chars; protects /admin/*
npx wrangler secret put INGEST_SECRET             # only if using the Apps Script / ChatGPT handoff
# Optional direct Google access (see §5):
npx wrangler secret put GOOGLE_CLIENT_ID && npx wrangler secret put GOOGLE_CLIENT_SECRET && npx wrangler secret put GOOGLE_REFRESH_TOKEN
```

## 3. Deploy in **shadow** mode (default: sends nothing) 👤
```bash
npx wrangler deploy
curl https://morning-brief.<subdomain>.workers.dev/healthz        # {"ok":true}
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://…/admin/status
```
On a brand-new Cloudflare account the first `wrangler deploy` asks you to register a `workers.dev` subdomain (an interactive yes/name prompt; it fails in non-interactive shells). If you pipe a generated value into `wrangler secret put` (e.g. `ADMIN_TOKEN`), strip the trailing newline with `tr -d '\n'`, otherwise the stored value never matches what you send.

Alternatively use the manual **Worker Deploy** GitHub workflow (needs `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` secrets) — `wrangler deploy` from your machine or Cloudflare *Workers Builds* (git integration) work without Actions minutes.

In shadow mode the cron runs the real pipeline each morning and stores the rendered briefing, but sends nothing and does **not** touch the Telegram webhook, so the old Vercel webhook keeps working. Compare `/admin/status` and the stored briefing with what you expect for a couple of days. For an on-demand preview without waiting: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" …/admin/tick` (only runs stages that are due).

## 4. Baseline the notices (so old notices aren't announced as new) 👤
After the first successful collect+analyse (shadow mode is fine; run `…/admin/tick` after 05:45 Qatar, or wait a morning), mark everything currently in the document as already announced:
```bash
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://…/admin/baseline-notices   # {"ok":true,"baselined":N}
```
From then on only new, edited or removed notices appear. (Do this before going live.)

## 5. Google access
Preferred, least privilege, read-only: an OAuth client in a Google Cloud project with scopes `calendar.readonly`, `documents.readonly`, `gmail.readonly`, then a one-time consent (👤) to obtain a refresh token. **School Workspace accounts frequently block third-party OAuth apps and Apps Script external requests.** If consent is refused with an admin-policy error, do not try to bypass it: ask the Workspace administrator to allow the app, or use the fallbacks, in order:
1. `worker/apps-script/Code.gs` run from your own account (needs Apps Script + `UrlFetchApp` allowed), posting to `/ingest/*` with an HMAC signature. It pushes Calendar, the notices Doc and recent Gmail metadata; for a Doc that is not public but where you do not want Calendar/Gmail access, use `worker/apps-script/NoticesOnly.gs` instead (Docs read access only). Generate `INGEST_SECRET` as 32+ random characters with no trailing newline (`openssl rand -hex 24 | tr -d '\n' | npx wrangler secret put INGEST_SECRET`) and put the same value in the script properties; a newline in a piped secret silently breaks exact-match checks;
2. keep the existing ChatGPT automation and have it POST the same JSON to `/ingest/*` (it can also keep updating Notion as today).
With no Google access at all the brief still works from Notion and clearly shows Calendar/Notices/Email as ⚪ not connected.

Gmail scope note: `gmail.readonly` is the narrowest scope that supports search + snippets (`gmail.metadata` cannot search). Only message metadata + a 300-character snippet are fetched, and only those fields are stored.

## 6. Controlled production cutover 👤 (do in this order)
1. Shadow mode has produced correct briefings for ≥ 2–3 mornings (`/admin/status`, `GET /admin/export`).
2. Re-point the Telegram webhook to the Worker: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" …/admin/register-webhook`. Buttons on old messages keep working (`d:<page id>` payloads are unchanged).
3. Merge the PR: it deletes the legacy GitHub workflow, so the old scheduled run (which may resume now that Actions works again) cannot send alongside the Worker. **Do this before step 4.** Then stop the ChatGPT automation's *git commit* step (or the whole automation if you use direct Google access) — otherwise it will re-create `data/form_time_notices_state.json` on `main`. If you want it as the Google fallback, change it to POST to `/ingest/*` instead.
4. Go live: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"mode":"live"}' …/admin/mode`.
5. Next morning verify: message arrived at ≈06:00 Qatar, `/status` shows `sent`, buttons work. Only then delete the Vercel project (see MIGRATION.md).

## 7. Operations
* **Backup**: `npx wrangler d1 export morning-brief --remote --output backup.sql` (full) or `GET /admin/export` (state/metadata JSON, no secrets).
* **Retention** (automatic, daily): AI cache 30 d, error log 30 d, processed updates 7 d, emails 120 d, delivery attempts 90 d, removed/superseded notices 90 d, dismissed obligations 180 d.
* **Logs**: `npx wrangler tail`; structured, redacted; D1 `error_log` keeps 30 days.
* **CPU limit**: Free Workers allow 10 ms CPU per invocation. Parsing a 100-task Notion page is normally 2–4 ms; if `/admin/status` shows a stage repeatedly `retry/failed` with `exceededCpu` in `wrangler tail`, the lease recovery will keep re-trying but the real fix is either splitting collect further or the $5 Workers Paid plan. **This is a billing decision for you; the system never enables it.**
* **AI model**: `@cf/google/gemma-4-26b-a4b-it` is a *reasoning* model. The Worker sends `chat_template_kwargs: {enable_thinking: false}` so a short JSON answer fits in `max_tokens` (without it the model spends every token on hidden reasoning and returns an empty answer). The daily AI budget is reconciled with the neurons the API reports (`usage.neurons`). If you change `AI_MODEL`, check the new model accepts or ignores that parameter.
* **Troubleshooting**: `/status` in Telegram; `/admin/status`; `/admin/webhook-info` (pending updates, last Telegram error); 403 on webhook → secret mismatch; `🔑 sign-in needed` → refresh token revoked/expired → redo consent.
