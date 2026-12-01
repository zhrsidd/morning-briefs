# CLAUDE.md

Read `AGENTS.md` first — it holds the commands, layout and the invariants that must not be broken.

Extra notes for Claude Code sessions:
* Work in `worker/`. Always finish with `cd worker && npm run check`.
* Do not send test messages to the production Telegram chat and do not call live Notion/Google from tests; use `test/helpers.ts` (`fakeFetch`, `makeEnv`, `fakeAi`).
* Deployment, credentials and cutover are owner actions (DEPLOYMENT.md). Don't claim anything is deployed or delivered unless you verified it against the live system; say what was and wasn't verified.
* Never enable paid Cloudflare features or billing; if a free-tier limit is the blocker, report it.
* Don't commit anything derived from private school content (emails, the notices document, `data/*.json` contents beyond what is already tracked).
