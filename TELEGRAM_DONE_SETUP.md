# Telegram Done buttons — setup

The morning brief now supports up to 8 inline **Done** buttons, with Notion page IDs as callback payloads. It is **off by default** until the secure callback service is deployed.

## 1. Deploy the callback service

Create a Vercel project from the private GitHub repository `zhrsidd/morning-briefs`. Use the repository root, with framework preset **Other**. The function is `api/telegram.js` and its endpoint is `https://YOUR-PROJECT.vercel.app/api/telegram`. The endpoint must be publicly reachable (do not enable Vercel Deployment Protection for the production webhook).

Configure these Vercel **Production** environment variables:

- `NOTION_API_KEY`: the same integration token used by the GitHub morning workflow. The integration must have permission to read and update the Master Tasks data source.
- `TELEGRAM_BOT_TOKEN`: the existing bot token.
- `TELEGRAM_CHAT_ID`: your **private** Telegram chat ID (not a group ID).
- `TELEGRAM_WEBHOOK_SECRET`: a fresh, randomly generated 32+ character secret using only letters, digits, underscore, or hyphen. **Do not commit or paste secrets in chat.**

Redeploy after setting environment variables.

## 2. Register the Telegram webhook

In GitHub repository **Settings → Secrets and variables → Actions**:

- Add secret `TELEGRAM_WEBHOOK_SECRET` with **the exact same value** as the Vercel environment variable.
- Add **variable** `TELEGRAM_WEBHOOK_URL` with the full production endpoint URL, e.g. `https://YOUR-PROJECT.vercel.app/api/telegram`.

Run the workflow **Register Telegram Done Webhook** once from the GitHub Actions tab. It registers only `callback_query` updates so the bot will not process ordinary chat messages.

## 3. Enable buttons

In GitHub repository **Settings → Secrets and variables → Actions → Variables**, add:

`TELEGRAM_DONE_BUTTONS_ENABLED` = `true`

The existing Telegram morning workflow must expose this variable in the `Read Notion and optionally deliver private digest` step:

```yaml
TELEGRAM_DONE_BUTTONS_ENABLED: ${{ vars.TELEGRAM_DONE_BUTTONS_ENABLED }}
```

Run **Telegram Morning Notion Brief** with `preview_only=false` to send a new message with Done buttons. Existing messages cannot gain buttons retroactively.

## Security and behavior

- The webhook checks Telegram's secret header and verifies the private chat and sender ID.
- Each button references an exact Notion page ID; the webhook verifies it belongs to the Master Tasks data source.
- The webhook changes both `Status` to `Done` and `Completed` to `true`.
- Buttons turn into `Completed` when the Notion update succeeds. A failed update leaves the original button available for retry.
- Do not publish the bot token, Notion token, webhook secret, or full API responses.

## Diagnose delivery failures

Run **Diagnose Telegram Webhook** after deploying or changing configuration. It checks GET (405), unauthenticated POST (403), and an authenticated empty update (200), which never changes tasks. Any failed check fails the job. Telegram's last-error field can retain a historical error after a repair; use the current POST probe and pending-update count to assess current health.

If authenticated POST returns 403, make `TELEGRAM_WEBHOOK_SECRET` identical in GitHub Actions and Vercel Production, redeploy, and rerun **Register Telegram Done Webhook**. Do not disable authentication or rotate the bot token to resolve a webhook-secret mismatch. An authenticated 503 indicates missing backend configuration.

The handler temporarily accepts the existing Vercel spelling `NOITON_API_KEY` if `NOTION_API_KEY` is absent, preserving that sensitive value until the configuration is corrected. The correctly spelled key takes priority.
