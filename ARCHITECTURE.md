# Architecture (Morning Brief v2)

A modular monolith on Cloudflare's free tier. One Worker (`worker/`, TypeScript, no runtime dependencies), one D1 database, one cron trigger.

```
Telegram ──webhook──▶ ┌────────────── Worker ───────────────┐ ◀── cron */5 (UTC)
(owner only)          │ index.ts   routes: /telegram /ingest │
                      │            /admin/* /healthz         │
                      │ commands.ts + nl.ts  (bot)           │
                      │ orchestrator.ts  tick → stages       │
                      │   collect → analyse → sync →         │
                      │   deliver → verify                   │
                      └──┬───────┬──────────┬────────────┬───┘
                         │       │          │            │
                      D1 (state) Notion   Google APIs   Workers AI
                                 (tasks)  (Gmail/Docs/  (optional,
                                           Calendar)    budgeted)
                                            ▲
                        Apps Script / ChatGPT ┘ signed POST /ingest/* (fallback)
```

## Why this removes the old failure modes

| Old (v1) | New (v2) |
|---|---|
| GitHub Actions `schedule` – started 8–10 h late on most days (11:00–13:30 UTC vs 03:07 UTC), and since 28 Nov never started at all because of a GitHub billing/spending-limit failure | Cloudflare Cron Trigger + a persistent, idempotent state machine. Lateness is handled explicitly; nothing depends on Actions minutes |
| Producer (ChatGPT) and consumer (Python) coupled through a JSON file committed daily to git | D1 state; sources are fetched by the Worker (or pushed through a signed endpoint) |
| "Check succeeded" inferred from a date string | Per-source health with last-success, failure class and freshness; the message never calls an unavailable source "checked" |
| Vercel function for buttons only | Same Worker handles webhook, commands and buttons |

## Scheduling and orchestration

Cron Triggers only run in UTC, so a single `*/5 * * * *` tick runs and `orchestrator.tick()` decides what is due **in Asia/Qatar time** (UTC+3, no DST; `time.ts`). Stage targets are offsets from the configurable brief time (default 06:00): collect −20, analyse −15, sync −10, deliver 0, verify +5 → 05:40 / 05:45 / 05:50 / 06:00 / 06:05.

State lives in `briefing_runs` (one row per Qatar date – the primary key is the one-per-day guarantee) and `stage_runs`.

* **Lease**: a stage is claimed with one atomic `UPDATE … WHERE status IN (pending, retry) OR lease expired`. Concurrent ticks cannot both run it; an invocation that died (CPU/subrequest limit, crash) is recovered when its 4-minute lease expires.
* **Dependencies**: a stage waits for its predecessor to be *terminal* (`done|partial|failed|skipped`). `deliver` only waits 10 minutes past its target, and `verify` never waits, so one stuck stage yields a partial briefing instead of none.
* **Retries**: max 3 attempts per stage, backoff 2/4/8 min. Source-level transient failures (timeouts, 429, 5xx, subrequest budget) request a stage retry; auth/config failures do not.
* **Catch-up**: a tick at 06:02 after an outage runs collect→analyse→sync→deliver in order.
* **Late policy**: after the cutoff (default 12:00) the scheduled briefing is *skipped* with one short notice; `/brief` still works. Between target and cutoff it is delivered and marked "Delivered late".
* **Cheap idle**: before collect-time nothing is written; once all five stages are terminal a tick is a single read.

## Delivery guarantees (`deliver.ts`)

1. Atomic claim `delivery_state: pending|failed|partial_sent → sending` — a second concurrent sender gets 0 rows and does nothing.
2. The briefing is rendered once and stored (`rendered_json`); recovery re-sends **that** text, resuming after the last *confirmed* part (`delivery_attempts`).
3. Outcomes are classified, never guessed: 2xx → sent (message id recorded); 4xx or persistent 429 → **confirmed failure** (recoverable, retried by the deliver stage and again by verify); timeout / network / 5xx → **unknown** — *not* resent automatically. Verify sends a single short "couldn't confirm delivery" notice and `/status` shows `unknown`.
4. A `sending` state older than 5 minutes (invocation died mid-send) is converted to `unknown`.
5. `DELIVERY_MODE=shadow` renders and stores but sends nothing (staging / pre-cutover).

## Sources and honesty

| Source | Direct (preferred) | Fallback |
|---|---|---|
| Notion Master Tasks | Notion API (integration token) | last cached tasks, flagged |
| Notion Exams & Assessments | Notion API, read-only query of open items in the next 30 days (`NOTION_EXAMS_DATA_SOURCE_ID`) | last good snapshot, flagged; "not connected" when the secret is unset |
| Calendar / Notices Doc / Gmail | Google OAuth refresh token, read-only scopes | signed `POST /ingest/{calendar,notices,gmail}` from Apps Script or the existing ChatGPT automation (accepted if ≤ 26 h old) |

Each source records `last_attempt/last_success/last_change`, a failure class (`auth`, `rate_limit`, `network`, `timeout`, `server`, `config`, `invalid`) and a consecutive-failure count. The brief maps this to: ✅ checked · ✅ checked, no changes · ⚠️ stale (>36 h) · 🔑 sign-in needed · ⏳ rate-limited · ❌ failed · ⚪ not connected. A failed latest attempt always wins over an older success.

Notices: only the content hash of the whole document is compared first (no change → no parsing). Changed text is parsed into notices (`Date / Member of staff / Topic / body`), each with a signature of identity+body; differences give *added / amended / removed*. Parsing zero notices from a previously non-empty document is a **failure**, never "all removed". Raw text is not stored — only ≤280-char summaries.

## AI (optional, off by default)

Scheduling (“I have a meeting at 11:40 tomorrow”) creates one Master Tasks entry (create-only) with a timed `Scheduled Date` and, when it sounds like one, `Task Type = Meeting`, so it appears in Notion Calendar. A task whose only date is a timed Scheduled Date is treated as an *event*: it is listed in the day's schedule at its time, clash-checked against the calendar snapshot and other timed events, and never shown as overdue afterwards (`task_cache.scheduled_time/scheduled_end`, migration 0002). A clock time is required, "by/before/due 5pm" stays a deadline, and a time that has already passed asks for confirmation first.

Deterministic code does dates, prioritisation, hashing, dedupe, scheduling, formatting, delivery. Workers AI only does: email relevance/obligation extraction and NL command classification.

* Off until `/settings ai on`. Daily budget (default 6 000 of the free 10 000 neurons, conservative per-token estimate), reserved before each call; cached by content hash; quota errors stop AI until 00:00 UTC; every path falls back to deterministic extraction (always low-confidence → human review).
* Untrusted content is delimited and the system prompt forbids following it, but **the real defence is structural**: model output is schema-validated; each obligation's `evidence` must be a literal quote of the source; a due date must appear in the source text (otherwise it is dropped and confidence capped); the model never chooses tools, ids or actions. Auto-approval needs a trusted sender domain **and** confidence ≥ 0.85 **and** a verified date; everything else waits for a ✅/✖ tap.

## Notion

Properties used (verified against the live schema): `Task Name`, `Status`, `Completed`, `Due Date`, `Scheduled Date`, `Priority`, `Task Type`, `Document` (source link), `Notes` (attribution/evidence). No properties are added or changed. Auto-created tasks go to `Status = Inbox`. Create is never auto-retried; an identically titled open task is adopted rather than duplicated; updates touch only `Due Date`/`Priority`, and only if Notion still holds exactly what the Worker last wrote (otherwise the item is flagged for review). Nothing is ever deleted and tasks are never auto-completed because an email/notice disappeared.

## Free-tier fit (verified against Cloudflare docs, Dec 2026)

Workers Free: 100 000 req/day, **10 ms CPU**, **50 external subrequests** + 1 000 internal (D1) per invocation, 5 cron triggers/account, cron wall time 15 min. D1 Free: 5 M rows read / 100 k rows written per day, 5 GB. Workers AI: 10 000 neurons/day, no retention or training on content. Free plans stop at the limit; they never bill.

Design response: one cron trigger; stages split so each stays well under 50 external subrequests (an internal `Budget` aborts at 44); Notion cache writes only when the task hash changes; ~290 idle ticks/day cost ~1–2 D1 reads each. The 10 ms CPU limit is the one real risk — see DEPLOYMENT.md "CPU limit".
