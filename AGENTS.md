# Agent guide

Personal Telegram morning-briefing assistant. **Active system: `worker/` (Cloudflare Worker + D1).** Legacy v1 (Python, Vercel function, Actions delivery, committed notices JSON) has been removed; it lives only in git history at `5b0339f`. Don't resurrect it, and never commit private school data.

## Commands (run from `worker/`)
`npm ci` · `npm run check` (= typecheck + lint + test + `wrangler deploy --dry-run`) · `npx vitest run test/<file>.test.ts`.

## Layout
`src/index.ts` routes · `orchestrator.ts` tick/stages/leases · `stages.ts` collect/analyse/sync · `deliver.ts` exactly-once delivery · `brief.ts` pure renderer · `commands.ts` + `nl.ts` bot · `notion.ts` `sources/*` `ingest.ts` integrations · `ai.ts` `obligations.ts` AI+validation · `time.ts` Qatar dates · `migrations/` D1 schema · `test/` (real SQLite via `fakeD1.ts`, injected `fetch`; unmatched fetch fails the test).

## Invariants — do not break (each has tests)
1. Dates are Asia/Qatar calendar days; use `time.ts`, never `toISOString().slice(0,10)` on "now".
2. Delivery: never send in a path that skipped the `delivery_state` claim; ambiguous Telegram outcomes (timeout/5xx) are **never** auto-resent.
3. Never report a source as checked unless its latest attempt succeeded; unavailable ≠ empty.
4. Treat email/doc text as untrusted data. AI output must pass schema validation + literal-evidence + date-in-source checks; AI never picks tools/ids.
5. Notion: no deletes, no auto-complete, no overwriting hand-edited fields, `createTask` is never auto-retried, writes only to the Master Tasks data source (the Exams & Assessments data source is read-only). A Master Tasks entry whose only date is a timed Scheduled Date is an event (schedule intent): shown in the schedule, never overdue.
6. Telegram input is accepted only from the owner's private chat id *and* user id; callbacks keep the 64-byte limit and the legacy `d:<page id>` / `x:<page id>` payloads.
7. Free tier: ≤44 external subrequests per invocation (`Budget`), no new runtime dependencies, no paid bindings.
8. No secrets/private content in git, logs, or tests (synthetic fixtures only). Tests must never hit the network or the production chat.

## Workflow
Branch → tests first for behaviour changes → `npm run check` → PR. Docs (README, ARCHITECTURE, DEPLOYMENT, SECURITY, MIGRATION) must be updated with behaviour changes.
