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
npx wrangler d1 migrations apply morning-brief --remote
```

## 2. Secrets 👤 (encrypted platform secrets – never commit)
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put NOTION_API_KEY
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
Alternatively use the manual **Worker Deploy** GitHub workflow (needs `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` secrets) — note GitHub Actions is currently blocked on this repo by a billing/spending-limit problem, so `wrangler deploy` or Cloudflare *Workers Builds* (git integration) is the reliable route.

In shadow mode the cron runs the real pipeline each morning and stores the rendered briefing, but sends nothing and does **not** touch the Telegram webhook, so the legacy system keeps working. Compare `/admin/status` and the stored briefing with what the old system sends for a few days. For an on-demand preview without waiting: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" …/admin/tick` (only runs stages that are due).

## 4. Seed notices state (so migration doesn't announce old notices) 👤
```bash
node scripts/migrate-notices.mjs ../data/form_time_notices_state.json > /tmp/seed.local.sql
npx wrangler d1 execute morning-brief --remote --file /tmp/seed.local.sql
```

## 5. Google access
Preferred, least privilege, read-only: an OAuth client in a Google Cloud project with scopes `calendar.readonly`, `documents.readonly`, `gmail.readonly`, then a one-time consent (👤) to obtain a refresh token. **School Workspace accounts frequently block third-party OAuth apps and Apps Script external requests.** If consent is refused with an admin-policy error, do not try to bypass it: ask the Workspace administrator to allow the app, or use the fallbacks, in order:
1. `worker/apps-script/Code.gs` run from your own account (needs Apps Script + `UrlFetchApp` allowed), posting to `/ingest/*` with an HMAC signature;
2. keep the existing ChatGPT automation and have it POST the same JSON to `/ingest/*` (it can also keep updating Notion as today).
With no Google access at all the brief still works from Notion and clearly shows Calendar/Notices/Email as ⚪ not connected.

Gmail scope note: `gmail.readonly` is the narrowest scope that supports search + snippets (`gmail.metadata` cannot search). Only message metadata + a 300-character snippet are fetched, and only those fields are stored.

## 6. Controlled production cutover 👤 (do in this order)
1. Shadow mode has produced correct briefings for ≥ 2–3 mornings (`/admin/status`, `GET /admin/export`).
2. Re-point the Telegram webhook to the Worker: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" …/admin/register-webhook`. Buttons on old messages keep working (`d:<page id>` payloads are unchanged).
3. In GitHub → Settings → Variables set `LEGACY_BRIEF_ENABLED=false` (the legacy workflow's scheduled run is then skipped). Leave the ChatGPT automation running for now as the fallback source.
4. Go live: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"mode":"live"}' …/admin/mode`.
5. Next morning verify: message arrived at ≈06:00 Qatar, `/status` shows `sent`, buttons work. Only then retire the Vercel project, `data/*.json` commits and the legacy workflow (see MIGRATION.md).

## 7. Operations
* **Backup**: `npx wrangler d1 export morning-brief --remote --output backup.sql` (full) or `GET /admin/export` (state/metadata JSON, no secrets).
* **Retention** (automatic, daily): AI cache 30 d, error log 30 d, processed updates 7 d, emails 120 d, delivery attempts 90 d, removed/superseded notices 90 d, dismissed obligations 180 d.
* **Logs**: `npx wrangler tail`; structured, redacted; D1 `error_log` keeps 30 days.
* **CPU limit**: Free Workers allow 10 ms CPU per invocation. Parsing a 100-task Notion page is normally 2–4 ms; if `/admin/status` shows a stage repeatedly `retry/failed` with `exceededCpu` in `wrangler tail`, the lease recovery will keep re-trying but the real fix is either splitting collect further or the $5 Workers Paid plan. **This is a billing decision for you; the system never enables it.**
* **Troubleshooting**: `/status` in Telegram; `/admin/status`; `/admin/webhook-info` (pending updates, last Telegram error); 403 on webhook → secret mismatch; `🔑 sign-in needed` → refresh token revoked/expired → redo consent.
