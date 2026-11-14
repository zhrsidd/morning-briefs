"""Offline regression checks for the Telegram morning summary.

Also triggers a read-only Notion integration preview when updated.
"""
import importlib.util
from datetime import date
from pathlib import Path
import unittest

MODULE = Path(__file__).resolve().parents[1] / "scripts" / "telegram_morning_brief.py"
SPEC = importlib.util.spec_from_file_location("telegram_morning_brief", MODULE)
brief = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(brief)


def task(title, when=None, priority="Medium", kind="due"):
    return {"title": title, "date": when, "priority": priority, "kind": kind}


class MorningBriefTests(unittest.TestCase):
    def setUp(self):
        self.today = date(2026, 11, 4)

    def test_completed_and_done_tasks_are_not_included(self):
        for props in (
            {"Completed": {"checkbox": True}},
            {"Completed": {"checkbox": False}, "Status": {"select": {"name": "Done"}}},
        ):
            self.assertIsNone(brief.extract_task({"properties": props}))

    def test_dated_and_undated_tasks(self):
        entries = [
            task("Past", date(2026, 11, 3)),
            task("Today", self.today),
            task("Tomorrow", date(2026, 11, 5)),
            task("Next week", date(2026, 11, 11)),
            task("Later", date(2026, 11, 16)),
            task("Too far away", date(2026, 12, 1)),
            task("Undated, high priority", priority="High"),
            task("Undated, low priority", priority="Low"),
        ]
        grouped = brief.group_tasks(entries, self.today)
        self.assertEqual([x["title"] for x in grouped["overdue"]], ["Past"])
        self.assertEqual([x["title"] for x in grouped["today"]], ["Today"])
        self.assertEqual(len(grouped["week"]), 2)
        self.assertEqual([x["title"] for x in grouped["later"]], ["Later"])
        self.assertEqual(len(grouped["undated_high"]), 1)

    def test_extract_task_prefers_earlier_scheduled_event(self):
        page = {"properties": {
            "Task Name": {"title": [{"plain_text": "Maths test"}]},
            "Completed": {"checkbox": False},
            "Status": {"select": {"name": "To Do"}},
            "Priority": {"select": {"name": "High"}},
            "Due Date": {"date": {"start": "2026-11-07"}},
            "Scheduled Date": {"date": {"start": "2026-11-05"}},
        }}
        record = brief.extract_task(page)
        self.assertEqual(record["date"], date(2026, 11, 5))
        self.assertEqual(record["kind"], "scheduled")
        self.assertEqual(record["priority"], "High")

    def test_iso_timestamp_converts_to_qatar_date(self):
        # 22:30 UTC is already the next calendar day in Doha.
        self.assertEqual(brief.notion_date({"start": "2026-11-03T22:30:00Z"}), date(2026, 11, 4))

    def test_no_tasks_digest_is_honest(self):
        msg = brief.build_digest([], self.today)
        self.assertIn("No overdue or dated tasks", msg)
        self.assertIn("Notion snapshot", msg)
        self.assertLess(len(msg), 4096)

    def test_current_notice_update_is_included(self):
        state = {
            "brief_date": "2026-11-04",
            "check_status": "checked",
            "updates": ["New revision-session notice for Friday"],
            "upcoming": ["School assembly on 11 November"],
        }
        msg = brief.build_digest([], self.today, state)
        self.assertIn("New revision-session notice", msg)
        self.assertIn("School assembly on 11 November", msg)
        self.assertIn("form-time notices", msg)

    def test_stale_notice_state_does_not_claim_no_updates(self):
        state = {
            "brief_date": "2026-11-03",
            "check_status": "checked",
            "updates": ["Outdated announcement"],
            "upcoming": [],
        }
        msg = brief.build_digest([], self.today, state)
        self.assertIn("check is stale", msg)
        self.assertNotIn("Outdated announcement", msg)

    def test_current_empty_notice_check_is_clear(self):
        state = {
            "brief_date": "2026-11-04",
            "check_status": "checked",
            "updates": [],
            "upcoming": [],
        }
        msg = brief.build_digest([], self.today, state)
        self.assertIn("No new or changed notices identified", msg)

    def test_missing_notice_state_is_reported_as_unavailable(self):
        msg = brief.build_digest([], self.today, None)
        self.assertIn("Form Time Notices unavailable", msg)
        self.assertIn("missing or invalid", msg)

    def test_failed_notice_check_is_distinct_from_staleness(self):
        state = {
            "last_checked_qatar": "2026-11-04",
            "check_status": "error",
            "updates": [],
            "upcoming": [],
        }
        msg = brief.build_digest([], self.today, state)
        self.assertIn("check failed or was incomplete", msg)
        self.assertIn("Last successful review: 04 Nov 2026", msg)
        self.assertNotIn("check is stale", msg)

    def test_qatar_check_date_is_canonical_when_brief_date_is_old(self):
        state = {
            "last_checked_qatar": "2026-11-04",
            "brief_date": "2026-11-03",
            "check_status": "checked",
            "updates": ["Fresh update"],
            "upcoming": [],
        }
        msg = brief.build_digest([], self.today, state)
        self.assertIn("Fresh update", msg)
        self.assertNotIn("check is stale", msg)

    def test_checked_notice_state_with_no_updates_reports_no_change(self):
        state = {
            "last_checked_qatar": "2026-11-04",
            "check_status": "checked",
            "updates": [],
            "upcoming": [],
        }
        msg = brief.build_digest([], self.today, state)
        self.assertIn("No new or changed notices identified", msg)

    def test_done_buttons_use_exact_notion_ids(self):
        item = task("Maths Triangle", self.today, "High")
        item["id"] = "40ed6f67-939b-8139-aa5a-ca3dcc043403"
        buttons = brief.completion_buttons([item], self.today)
        self.assertEqual(len(buttons), 1)
        self.assertEqual(buttons[0][0]["callback_data"], "d:" + item["id"])
        self.assertIn("Maths Triangle", buttons[0][0]["text"])

    def test_done_buttons_skip_tasks_without_ids(self):
        self.assertEqual(brief.completion_buttons([task("No ID", self.today)], self.today), [])

    def test_long_titles_are_bounded(self):
        msg = brief.build_digest(
            [task("Long task " * 200, self.today) for _ in range(90)],
            self.today,
        )
        self.assertLessEqual(len(msg), 3900)
        self.assertIn("…and", msg)


if __name__ == "__main__":
    unittest.main()
