#!/usr/bin/env python3
"""Send a small read-only Notion Master Tasks digest to one Telegram chat."""
from __future__ import annotations

import argparse
from datetime import date, datetime, timedelta
from pathlib import Path
import html
import json
import os
import sys
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

NOTION_SOURCE_ID = "421d6f67-939b-831f-9681-07cf1a2a96d0"
NOTION_DB_URL = "https://app.notion.com/p/f39d6f67939b8346955581ee30b5bfe7"
NOTION_VERSION = "2025-09-03"
QATAR = ZoneInfo("Asia/Qatar")


def post_json(url: str, payload: dict, headers: dict[str, str]) -> dict:
    request = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers}, method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            data = json.load(response)
    except urllib.error.HTTPError as exc:
        # No raw URLs or request payloads in logs: Telegram URLs contain bot tokens.
        raise RuntimeError(f"Upstream API returned HTTP {exc.code}.") from None
    except (urllib.error.URLError, TimeoutError, ValueError):
        raise RuntimeError("Upstream API could not be reached or returned invalid JSON.") from None
    if not isinstance(data, dict):
        raise RuntimeError("Unexpected upstream API response.")
    return data


def notion_date(obj: dict | None) -> date | None:
    if not obj or not obj.get("start"):
        return None
    raw = obj["start"]
    try:
        if "T" in raw:
            return datetime.fromisoformat(raw.replace("Z", "+00:00")).astimezone(QATAR).date()
        return date.fromisoformat(raw[:10])
    except (TypeError, ValueError):
        return None


def plain_title(prop: dict) -> str:
    return "".join(part.get("plain_text", "") for part in prop.get("title", [])) or "Untitled task"


def extract_task(page: dict) -> dict | None:
    props = page.get("properties") or {}
    if (props.get("Completed") or {}).get("checkbox"):
        return None
    status = ((props.get("Status") or {}).get("select") or {}).get("name", "")
    if status == "Done":
        return None
    due = notion_date((props.get("Due Date") or {}).get("date"))
    scheduled = notion_date((props.get("Scheduled Date") or {}).get("date"))
    priority = ((props.get("Priority") or {}).get("select") or {}).get("name", "Medium")
    if priority not in ("High", "Medium", "Low"):
        priority = "Medium"
    title = plain_title(props.get("Task Name") or {}).strip()
    if not title:
        title = "Untitled task"
    # If both dates exist, the first occurrence is the next actionable point.
    if due and scheduled:
        when, kind = (scheduled, "scheduled") if scheduled < due else (due, "due")
    elif due:
        when, kind = due, "due"
    elif scheduled:
        when, kind = scheduled, "scheduled"
    else:
        when, kind = None, ""
    return {"id": page.get("id", ""), "title": title, "date": when, "kind": kind, "priority": priority}


def get_tasks(notion_token: str) -> list[dict]:
    headers = {
        "Authorization": f"Bearer {notion_token}",
        "Notion-Version": NOTION_VERSION
    }
    endpoint = f"https://api.notion.com/v1/data_sources/{NOTION_SOURCE_ID}/query"
    cursor = None
    tasks = []
    for _ in range(25):  # maximum 2,500 active tasks
        payload = {"page_size": 100, "filter": {"property": "Completed", "checkbox": {"equals": False}}}
        if cursor:
            payload["start_cursor"] = cursor
        result = post_json(endpoint, payload, headers)
        for page in result.get("results", []):
            if task := extract_task(page):
                tasks.append(task)
        if not result.get("has_more"):
            return tasks
        cursor = result.get("next_cursor")
        if not cursor:
            raise RuntimeError("Notion returned an incomplete paginated response.")
    raise RuntimeError("More than 2,500 active tasks; refusing a partial summary.")


def group_tasks(tasks: list[dict], today: date) -> dict[str, list[dict]]:
    buckets: dict[str, list[dict]] = {
        "overdue": [], "today": [], "week": [], "later": [], "undated_high": []
    }
    for task in tasks:
        when = task["date"]
        if when is None:
            if task["priority"] == "High":
                buckets["undated_high"].append(task)
        elif when < today:
            buckets["overdue"].append(task)
        elif when == today:
            buckets["today"].append(task)
        elif when <= today + timedelta(days=7):
            buckets["week"].append(task)
        elif when <= today + timedelta(days=14):
            buckets["later"].append(task)
    order = {"High": 0, "Medium": 1, "Low": 2}
    for entries in buckets.values():
        entries.sort(key=lambda t: (t["date"] or date.max, order[t["priority"]], t["title"].lower()))
    return buckets


def display_task(task: dict) -> str:
    name = " ".join(task["title"].split())
    if len(name) > 95:
        name = name[:92].rstrip() + "…"
    prefix = "🔴 " if task["priority"] == "High" else ""
    when = task["date"]
    suffix = f" ({when.strftime('%a %d %b')}, {task['kind']})" if when else " (no date)"
    return "• " + prefix + name + suffix



NOTICE_STATE_PATH = Path(__file__).resolve().parents[1] / "data" / "form_time_notices_state.json"
NOTICE_SOURCE_URL = "https://docs.google.com/document/d/1IuGUp2-TbJTTdEbpYAkMmhO1lg22ZkPoLPesb-nIkhE/edit"


def load_notice_state() -> dict | None:
    """Read the compact briefing handoff written by the morning ChatGPT task."""
    try:
        data = json.loads(NOTICE_STATE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return None
    return data if isinstance(data, dict) else None


def format_notice_lines(state: dict | None, today: date) -> list[str]:
    lines = ["", "📣 Year 12 form-time notices"]
    if not isinstance(state, dict):
        return lines + ["⚠️ Form Time Notices unavailable: the handoff file is missing or invalid.",
                        NOTICE_SOURCE_URL]

    # last_checked_qatar is the producer's explicit Qatar-local check date.
    # brief_date remains supported for older handoffs.
    checked_raw = state.get("last_checked_qatar") or state.get("brief_date")
    try:
        checked_on = date.fromisoformat(checked_raw) if isinstance(checked_raw, str) else None
    except ValueError:
        checked_on = None

    if state.get("check_status") != "checked":
        last_good = f" Last successful review: {checked_on.strftime('%d %b %Y')}." if checked_on else ""
        return lines + ["⚠️ Form Time Notices check failed or was incomplete; new changes may be missing." + last_good,
                        NOTICE_SOURCE_URL]
    if checked_on is None or checked_on > today:
        return lines + ["⚠️ Form Time Notices unavailable: the check date is missing or invalid.",
                        NOTICE_SOURCE_URL]
    if checked_on < today:
        return lines + [f"⚠️ Form Time Notices check is stale (last checked {checked_on.strftime('%d %b %Y')}); new changes may be missing.",
                        NOTICE_SOURCE_URL]

    updates = state.get("updates", [])
    upcoming = state.get("upcoming", [])
    if not isinstance(updates, list):
        updates = []
    if not isinstance(upcoming, list):
        upcoming = []
    if updates:
        lines.append("New or updated:")
        for item in updates[:5]:
            if isinstance(item, str) and item.strip():
                lines.append("• " + " ".join(item.split())[:200])
    else:
        lines.append("No new or changed notices identified.")

    if upcoming:
        lines.append("Coming up:")
        for item in upcoming[:4]:
            if isinstance(item, str) and item.strip():
                lines.append("• " + " ".join(item.split())[:170])
    lines.append("Full notices: " + NOTICE_SOURCE_URL)
    return lines


def build_digest(tasks: list[dict], today: date, notice_state: dict | None = None) -> str:
    buckets = group_tasks(tasks, today)
    lines = [f"📚 Morning briefing • {today.strftime('%a %d %b %Y')}",
             "Based on your current Notion Master Tasks."]
    lines.extend(format_notice_lines(notice_state, today))

    sections = [
        ("🚨 Overdue", "overdue", 8),
        ("📍 Today", "today", 8),
        ("🗓 Next 7 days", "week", 12),
        ("🔭 8–14 days ahead", "later", 6),
        ("⚠️ High-priority tasks without dates", "undated_high", 4)
    ]
    anything = False
    for title, key, limit in sections:
        group = buckets[key]
        if not group:
            continue
        anything = True
        lines.extend(["", title])
        lines.extend(display_task(item) for item in group[:limit])
        if len(group) > limit:
            lines.append(f"…and {len(group) - limit} more in Notion.")
    if not anything:
        lines.extend(["", "No overdue or dated tasks in the next 14 days, "
                      "and no undated high-priority tasks."])
    lines.extend(["", "📝 Full task list: " + NOTION_DB_URL,
                  "Note: This is a Notion snapshot, not the full ChatGPT email digest."])
    message = "\n".join(lines)
    return message if len(message) <= 3900 else message[:3820].rstrip() + "\n…See Notion for the complete list."


def completion_buttons(tasks: list[dict], today: date) -> list[list[dict]]:
    """Compact per-task Done buttons; Telegram callback data remains under 64 bytes."""
    buckets = group_tasks(tasks, today)
    selected = []
    for key in ("today", "overdue", "week", "undated_high"):
        for task in buckets[key]:
            if len(selected) >= 8:
                break
            task_id = task.get("id", "")
            if not task_id or len(task_id) > 36:
                continue
            selected.append([{
                "text": "✅ Done: " + " ".join(task["title"].split())[:42],
                "callback_data": "d:" + task_id,
            }])
    return selected


def send_telegram(token: str, chat_id: str, message: str, buttons: list[list[dict]] | None = None) -> None:
    response = post_json(
        f"https://api.telegram.org/bot{token}/sendMessage",
        {"chat_id": chat_id, "text": message, "disable_web_page_preview": True, **({"reply_markup": {"inline_keyboard": buttons}} if buttons else {})},
        {}
    )
    if not response.get("ok"):
        raise RuntimeError("Telegram did not accept the message.")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--preview", action="store_true", help="Read Notion but do not send Telegram.")
    args = parser.parse_args()

    notion_token = os.getenv("NOTION_API_KEY", "").strip()
    if not notion_token:
        print("Missing NOTION_API_KEY repository secret.", file=sys.stderr)
        return 2
    try:
        tasks = get_tasks(notion_token)
        today = datetime.now(QATAR).date()
        message = build_digest(tasks, today, load_notice_state())
        if args.preview:
            print(f"Preview succeeded: {len(tasks)} active tasks read; no Telegram message sent.")
        else:
            telegram_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
            telegram_chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
            if not telegram_token or not telegram_chat_id:
                print("Missing Telegram secret(s).", file=sys.stderr)
                return 2
            send_telegram(telegram_token, telegram_chat_id, message, completion_buttons(tasks, today) if os.getenv("TELEGRAM_DONE_BUTTONS_ENABLED") == "true" else None)
            print(f"Telegram accepted Notion summary; {len(tasks)} active tasks reviewed.")
        return 0
    except RuntimeError as exc:
        print(f"Briefing failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
