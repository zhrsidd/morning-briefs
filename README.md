# Morning Briefings

Private personal academic assistant delivered through [@zhrsidd_briefings_bot](https://t.me/zhrsidd_briefings_bot): a concise 06:00 (Asia/Qatar) briefing from Notion Master Tasks, Google Calendar, the Year 12 Form Time Notices document and Gmail, plus interactive Telegram commands.

## Status — read this first

| Item | State |
|---|---|
| v2 Cloudflare Worker (`worker/`) | **Implemented and tested** (152 automated tests, typecheck, lint, production build dry-run pass) |
| Deployed to Cloudflare | **Not yet** — needs your Cloudflare login/token and secrets ([DEPLOYMENT.md](DEPLOYMENT.md)) |
| Verified delivery to your Telegram | **Not yet** — never sent from the agent environment by design |
| Direct Google access (Gmail/Docs/Calendar) | Implemented; **unverified** — needs OAuth consent and may be blocked by the school Workspace admin. Fallbacks documented |
| Legacy v1 (Actions + Vercel + ChatGPT) | Still in the repo for rollback. **GitHub Actions is currently blocked by a billing/spending-limit failure** (no scheduled run has started since 27 Nov), see [MIGRATION.md](MIGRATION.md) |

## How it works
A Cloudflare Worker with one 5-minute cron tick runs a persistent, idempotent pipeline each Qatar morning:

| Qatar time | Stage |
|---|---|
| 05:40 | collect – Notion tasks, Calendar, notices document, Gmail (each isolated; failure of one never blocks the rest) |
| 05:45 | analyse – notice diff (new/amended/removed), email obligation extraction (deterministic; optional AI) |
| 05:50 | sync – approved obligations → Notion (no duplicates, never overwrites your edits, never deletes) |
| 06:00 | deliver – exactly-once Telegram delivery, multi-part messages split at section boundaries |
| 06:05 | verify – confirms delivery, recovers confirmed failures, warns (without resending) if status is unknown |

Late policy: delivered late (marked) until 12:00, then skipped with a one-line notice. Details: [ARCHITECTURE.md](ARCHITECTURE.md).

## Telegram commands
`/brief` fresh briefing · `/today` · `/week` · `/tasks` (paged) · `/notices` · `/email` · `/add <task> [by date] [!high]` · `/done <text>` · `/snooze <text> [to date]` · `/status` (integration + delivery health) · `/settings` (`time HH:MM`, `ai on|off`) · `/help`.
Natural language works too: “remind me to finish physics by Thursday”, “what assessments do I have next week?”, “what emails need a response?”, “move my maths practice to tomorrow”. Ambiguous or state-changing requests ask for confirmation; the ✅ Done buttons on briefings work exactly as before. Only your private chat is accepted.

## Develop
```bash
cd worker && npm ci && npm run check      # typecheck, lint, tests, build dry-run
```
Local D1 is simulated with real SQLite in tests; no network or production chat is touched.

## Cost and free-tier limits
Target additional cost: **$0/month** (Workers Free, D1 Free, Workers AI free allocation; the free plans stop at their limits, they do not bill). Estimated daily use: ~290 cron invocations, ≈300–600 D1 row reads, <50 writes, 0 AI neurons unless you enable AI (then ≈ a few hundred). Verified limits and the one real risk (10 ms CPU per invocation on Free) are in ARCHITECTURE.md and DEPLOYMENT.md.

## Documents
[ARCHITECTURE](ARCHITECTURE.md) · [DEPLOYMENT](DEPLOYMENT.md) · [SECURITY](SECURITY.md) · [MIGRATION](MIGRATION.md) · [AGENTS](AGENTS.md) · [CLAUDE](CLAUDE.md) · [.env.example](.env.example)

## Legacy v1 (kept for rollback until retired)
`.github/workflows/telegram-morning-brief.yml` + `scripts/telegram_morning_brief.py` (Notion digest), `api/telegram.js` (Vercel Done-button webhook, see `TELEGRAM_DONE_SETUP.md`), and `data/form_time_notices_state.json` (maintained by a ChatGPT automation). Its scheduled run can be switched off with the repository variable `LEGACY_BRIEF_ENABLED=false` once the Worker is live, so both can never send the scheduled briefing.
