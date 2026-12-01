# Handoff: deploy Morning Brief v2 from the local machine

You are a **local** Claude Code session on the owner's laptop. A cloud session built and tested everything but could not deploy (no Cloudflare/Telegram/Notion credentials, no browser login). Your job: run the deployment steps. Be the hands; the owner types secrets and approves logins.

## Repo / state
- GitHub `zhrsidd/morning-briefs` (public). Branch `claude/morning-brief-v2-migration-nt8cdw`, draft **PR #2** (CI green, mergeable). `main` still holds legacy v1 with **placeholder ids** (history was purged at owner's request; legacy no longer works as-is). Old PR #1 is closed.
- `git clone https://github.com/zhrsidd/morning-briefs && cd morning-briefs && git checkout claude/morning-brief-v2-migration-nt8cdw`. If the local clone predates today's force-push, **re-clone** (don't merge old history; it contains data that was purged).
- Code: `worker/` (Cloudflare Worker + D1, TS, zero runtime deps). Read `AGENTS.md`, `DEPLOYMENT.md`, `ARCHITECTURE.md`, `SECURITY.md`, `MIGRATION.md`. `cd worker && npm ci && npm run check` must pass (153 tests, typecheck, lint, wrangler dry-run).

## What it does
Cron `*/5` UTC tick → Qatar-time state machine in D1: collect 05:40 → analyse 05:45 → sync 05:50 → **deliver 06:00** → verify 06:05. Exactly-once Telegram delivery (ambiguous 5xx/timeouts are never resent), per-source honest health, Notion sync (never deletes/overwrites), 12 bot commands + legacy-compatible `d:<page id>` Done buttons. Ships in `DELIVERY_MODE=shadow` (renders, stores, **sends nothing**, does not touch the Telegram webhook). AI is off by default.

## Do these, in order (details: `DEPLOYMENT.md`)
1. `cd worker && npx wrangler login` (owner approves in browser). Free plan only; **never enable paid plans/billing**.
2. `npx wrangler d1 create morning-brief` → put the printed `database_id` in `worker/wrangler.toml` (don't commit the real id unless owner OKs; it's not a secret but is account-specific) → `npx wrangler d1 migrations apply morning-brief --remote`.
3. Secrets via `npx wrangler secret put <NAME>` — **owner types each value; never ask them to paste secrets into chat, never echo them**:
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `NOTION_API_KEY`, `NOTION_DATA_SOURCE_ID`, `NOTION_DB_URL`, `NOTICES_DOC_ID`, `TELEGRAM_WEBHOOK_SECRET` (new 32+ chars `[A-Za-z0-9_-]`), `ADMIN_TOKEN` (32+ random; `openssl rand -hex 24`), optional `INGEST_SECRET`, optional Google trio.
   Values live in: Telegram @BotFather / chat id; Notion integration (needs access to Master Tasks); Master Tasks data-source id and database URL from the Notion page; notices doc id from the Google Doc URL. (They were purged from git on purpose.)
4. `npx wrangler deploy` (shadow mode). Verify `curl <worker-url>/healthz` → `{"ok":true}` and `curl -H "Authorization: Bearer $ADMIN_TOKEN" <url>/admin/status`.
5. Optionally `POST /admin/tick` after 05:40 Qatar (stages only run when due) and check `/admin/status`; Notion must show ✅ and the stored briefing should look right. Do **not** send repeated test messages to the production chat.
6. Google (optional, may be blocked by school Workspace admin — do not circumvent): see `DEPLOYMENT.md` §5; fallback `worker/apps-script/Code.gs` or have the ChatGPT automation POST to `/ingest/*`. Without it the brief still works with Calendar/Notices/Email shown as ⚪ not connected.
7. After ≥2 correct shadow mornings and a first successful notices check: `POST /admin/baseline-notices`.
8. **Cutover (owner decides each step):** merge PR #2 first (deletes the legacy workflow so old and new can't both send) → `POST /admin/register-webhook` (moves Telegram webhook from Vercel to the Worker) → stop the ChatGPT automation's *git-commit* step (else it recreates `data/form_time_notices_state.json` on `main`) → `POST /admin/mode {"mode":"live"}` → verify next 06:00 Qatar message, `/status` shows `sent`, Done buttons work.
9. Rollback: `POST /admin/mode {"mode":"shadow"}`; restore legacy from `5b0339f` and re-insert real ids (`MIGRATION.md` §5).

## Known facts / caveats
- Free Workers allow 10 ms CPU/invocation; Notion JSON parsing is unmeasured. If stages show `exceededCpu` in `npx wrangler tail`, report it — the only fixes are splitting further or the $5 paid plan (owner's decision, never auto-enable).
- Workers AI model name `@cf/google/gemma-4-26b-a4b-it` and response shape are doc-derived, untested; AI is off until `/settings ai on` (owner must first confirm school data policy).
- GitHub Actions only runs Worker CI; `worker-deploy.yml` is manual and needs `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` secrets (optional; local `wrangler deploy` is fine).
- Old PR #1 / GitHub cached views may still expose pre-purge commits until GitHub Support purges them.
- Don't commit anything derived from private school content; tests use synthetic fixtures only.

## Report back
What was deployed (worker URL, D1 id present Y/N), `/admin/status` output summary, anything that failed, and what the owner still must do.
