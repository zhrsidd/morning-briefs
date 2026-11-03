# Morning Briefings

Private GitHub Actions repository for personal morning task notifications through the official Telegram Bot API.

**Telegram bot:** [@zhrsidd_briefings_bot](https://t.me/zhrsidd_briefings_bot)

This repository does not store bot credentials or personal task data. Use **Settings → Secrets and variables → Actions** for credentials. The Telegram test workflow uses `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. The scheduled briefing will also require a Notion API token with read access to the user's **Master Tasks** database.

The briefing is an independent read-only summary of existing Notion tasks; it does not directly forward the output of the ChatGPT Gmail-to-Notion automation. The latter updates Notion separately.

**Security:** Keep the repository private; never commit API tokens, chat IDs, email data, or task payloads. Restrict any Notion integration to the smallest necessary scope.
