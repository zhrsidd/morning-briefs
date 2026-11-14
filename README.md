# Morning Briefings

Private [GitHub Actions](https://github.com/zhrsidd/morning-briefs/actions) setup for the personal [@zhrsidd_briefings_bot](https://t.me/zhrsidd_briefings_bot) Telegram notification bot.

## Status

- **Telegram connection:** Verified using the [Telegram smoke test](https://github.com/zhrsidd/morning-briefs/actions/workflows/telegram-smoke-test.yml). The API accepted the message.
- **Daily task briefing:** Workflow installed; requires the additional `NOTION_API_KEY` GitHub Actions secret to read Master Tasks. Until it exists, scheduled jobs **skip without sending**, rather than reporting success incorrectly.
- **Delivery time:** ~06:00 Qatar (03:00 UTC) daily, subject to normal GitHub Actions scheduling delays. This follows the separate ChatGPT early-morning Gmail/Drive-to-Notion automation; the digest is a fresh **Notion snapshot**, not a direct copy of the ChatGPT text.

## Required GitHub Actions secrets

Go to **Settings → Secrets and variables → Actions → Repository secrets** in this private repository.

| Secret | Purpose | Status |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Token from Telegram's verified @BotFather | Confirmed working by smoke test |
| `TELEGRAM_CHAT_ID` | Your own private Telegram chat ID | Confirmed working by smoke test |
| `NOTION_API_KEY` | Personal Notion access token or dedicated Notion integration token with **read** permission to Master Tasks | **Still needed** |

**Never commit or paste the token into issues, logs, messages or repository files.**

The Notion target is [Master Tasks](https://app.notion.com/p/f39d6f67939b8346955581ee30b5bfe7), whose data-source ID is `421d6f67-939b-831f-9681-07cf1a2a96d0`. For a new integration, grant it access to this database only, with read-content capability. The script uses Notion's `2025-09-03` data-source query API and never modifies Notion.

## Test and run

1. After adding `NOTION_API_KEY`, visit [Telegram Morning Notion Brief](https://github.com/zhrsidd/morning-briefs/actions/workflows/telegram-morning-brief.yml).
2. Select **Run workflow**, leaving **preview_only** checked. The run should report the count of Notion active tasks read, but send nothing and disclose no task details in logs.
3. Run it again with **preview_only unchecked** to send a real Telegram digest. Check the bot's private chat.
4. Future scheduled runs send automatically if all three secrets are configured. To stop them, disable the workflow in GitHub Actions.

## Form-time notices change monitoring

The daily ChatGPT morning automation (scheduled for 05:00 Qatar) reads the starred [Year 12 Form Time Notices Google Doc](https://docs.google.com/document/d/1IuGUp2-TbJTTdEbpYAkMmhO1lg22ZkPoLPesb-nIkhE/edit), checks relevant new/edited and upcoming entries, and updates Notion with confirmed individual tasks. It also maintains `data/form_time_notices_state.json` in this private repo: a compact list of known notice-section signatures, the last checked date and up to five short notice changes plus four upcoming items. The full school document is **not** stored here. The Telegram script trusts `last_checked_qatar` as the Qatar-local check date (with `brief_date` as a legacy fallback). It shows a fresh notice section only after a successful same-day check; stale, failed, missing, and invalid handoffs have distinct warnings. The 05:00 Qatar source check runs before the 06:00 Qatar Telegram briefing. GitHub scheduled jobs can start late; on a failed or missing source check, the Telegram message reports that condition instead of claiming there were no changes.

## What the message includes

- New or changed Year 12 form-time notices, plus upcoming school events (if that morning's check completed)
- Overdue items and tasks due today
- Scheduled tests/meetings and other obligations in the next 7 days
- Dated items 8–14 days ahead
- A few undated, high-priority items
- A link to the full Notion Master Tasks database

It excludes completed tasks and truncates long summaries to fit Telegram's message limits. It does **not** read Gmail directly, create duplicate tasks or transmit full task data to GitHub logs. The ChatGPT morning automation reviews Gmail, checks the starred notices document, updates Notion, and refreshes the compact GitHub notices state. It must complete the source check before the 06:00 Qatar Telegram delivery. The GitHub script only reads that state.

## Security and limitations

- Keep this repository **private** and both tokens in encrypted GitHub Actions secrets.
- Telegram messages travel through Telegram and GitHub Actions. Do not use this for sensitive personal records.
- Code pushes run offline tests and, once the Notion secret is available, a read-only Notion preview; they never send Telegram messages.
- If Notion is inaccessible or the Telegram API rejects delivery, the live job fails and the details are available in the Actions run. The sender does not falsely report success.
- GitHub Actions scheduled jobs may start later than their nominal cron time.
