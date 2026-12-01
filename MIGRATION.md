# Migration: v1 (Actions + ChatGPT + Vercel) → v2 (Cloudflare Worker)

## 1. Audit of v1 (what was actually found)

**Inventory** (from the repo and the GitHub API; secret values were never read): workflows `telegram-morning-brief` (cron `7 3 * * *` = 06:07 Qatar), `telegram-smoke-test`, `register-telegram-webhook`, `diagnose-telegram-webhook`; `scripts/telegram_morning_brief.py` (read-only Notion digest); `api/telegram.js` (Vercel webhook: Done buttons); `data/form_time_notices_state.json` (daily commit by the ChatGPT automation); Python + Node regression tests. Repo secrets/variables could not be listed from this session (the Actions API is blocked by the proxy), so their presence is inferred from successful past runs.

**Root causes of delays and failures** (GitHub Actions run history, 30 most recent runs):

| Finding | Evidence | Effect |
|---|---|---|
| **Scheduled runs start 8–10 h late** | Runs 8–27 Nov started 10:52–13:30 UTC for a 03:07 UTC cron | Briefing arrived ≈14:00–16:30 Qatar instead of 06:07. GitHub documents that scheduled workflows can be delayed/dropped under load; a once-a-day cron is the worst case |
| **No runs at all since 27 Nov** | Runs 28/29/30 Nov: job never started; check-run annotation: *"The job was not started because recent account payments have failed or your spending limit needs to be increased"* | No briefings for 3+ days. v1 had no way to notice or report that |
| Fragile producer/consumer | ChatGPT writes JSON → git commit → Python reads it | A missed/late ChatGPT run produces stale data; the script tried to detect this by date string only |
| Two backends, two codebases | Python (digest) + Node/Vercel (buttons) | Duplicated Notion logic; `NOITON_API_KEY` typo workaround in Vercel |

Not verifiable from here (needs you): whether the Telegram webhook is currently registered to Vercel and healthy, whether the ChatGPT automation still runs, GitHub secret/variable names, Vercel deployment state. The `diagnose-telegram-webhook` workflow can't run while Actions is blocked; use `curl https://api.telegram.org/bot<TOKEN>/getWebhookInfo` locally instead.

**Functionality preserved**: Notion Master Tasks digest content (overdue / today / 7 days / 8–14 days / undated high), notice states (new vs stale vs failed – now with real freshness), Done buttons with identical `d:<page id>` payloads and the same two Notion writes (`Status=Done`, `Completed=true`), private-chat-only authorisation, secret-token webhook check, page-belongs-to-Master-Tasks check, `x:` "already completed" behaviour.

**Regression risks and how they are handled**
| Risk | Handling |
|---|---|
| Old messages' buttons stop working at cutover | Same payload format; handled by the new Worker |
| Double briefings during overlap | Merging deletes the legacy workflow; Worker starts in `shadow` and only goes `live` via an explicit admin call |
| Notices re-announced after migration | `migrate-notices.mjs` seeds `legacy:` signatures that the first real check adopts silently |
| Worker free-plan CPU (10 ms) | Stages split + lease-based recovery; fallback is a billing decision for you (DEPLOYMENT.md) |
| Calendar/Gmail unavailable (school Workspace policy) | Sources degrade independently and say so; ingest fallback keeps ChatGPT collection usable |
| Behaviour change: v1 truncated at 3 900 chars | v2 splits into multiple messages at section boundaries instead of dropping content |

## 2. What changed in the repo
New: `worker/` (Worker, D1 migrations, tests, Apps Script fallback, notice migration script), `.github/workflows/worker-ci.yml` (tests only) and `worker-deploy.yml` (manual), docs.
**Removed on this branch** (at the owner's request, to drop old infrastructure and private-derived data): `api/` (Vercel webhook), `scripts/` (Python digest), `tests/` (legacy tests), `data/` (committed notices JSON), `TELEGRAM_DONE_SETUP.md`, root `package.json`, and the four legacy workflows. Workspace-identifying ids (Notion data-source id/URL, notices doc id) moved from `wrangler.toml` to Cloudflare secrets. Everything removed is still in git history; the last legacy commit is `b9d3f5d`. **History was not rewritten**: `data/form_time_notices_state.json` (staff names/topics) and the ids remain visible in history and on `main` until you decide to purge them (needs a force-push of `main`; ask and it can be prepared, but forks/caches of a public repo cannot be recalled).

## 3. Cutover checklist
Follow DEPLOYMENT.md §3–§6. In short: deploy shadow → seed notices → watch ≥2 mornings → register webhook → merge this PR (deletes the legacy workflow; stop the ChatGPT git-commit step) → `/admin/mode live` → verify the 06:00 message.

## 4. Retiring the remaining legacy pieces (after ≥ 3 verified mornings)
Delete the Vercel project; stop (or repoint to `/ingest/*`) the ChatGPT automation so it no longer commits `data/*.json` to `main`.

## 5. Rollback
1. `POST /admin/mode {"mode":"shadow"}` (Worker stops sending immediately).
2. Restore legacy code from history: `git revert` the removal commit, or `git checkout b9d3f5d -- api scripts tests data .github/workflows package.json`, redeploy the Vercel project and fix GitHub Actions billing/public-repo status.
3. Re-register the old webhook: `curl -X POST https://api.telegram.org/bot<TOKEN>/setWebhook -d url=<vercel url>/api/telegram -d secret_token=<old secret> -d 'allowed_updates=["callback_query"]'` (the old secret is the Vercel `TELEGRAM_WEBHOOK_SECRET`).
4. State in D1 is retained; re-enable the Worker later with `/admin/mode live`.

## 6. Status at the time of writing
See the final report in the pull request description for what was and was not verified live.
