"""Regression tests for the push refresh policy and same-source rebuild."""
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from build_scryfall import DECK_DATA_VERSION, PRINTING_VARIANTS_VERSION
from plan_refresh import CARD_BUILD_PATHS, SOURCE_REFRESH_PATHS, changed_paths, plan
from refresh_cards import refresh, schema_is_current


class PlanTests(unittest.TestCase):
    def test_presentation_changes_do_not_refresh_current_schema(self):
        paths = {"dist/app.mjs", "dist/styles.css", "index.template.html", "README.md"}
        self.assertEqual(plan(paths, True)[:2], (False, False))
        self.assertEqual(plan(set(), True)[:2], (False, False))

    def test_schema_migration_refreshes_even_without_source_changes(self):
        cards = {"deckDataVersion": DECK_DATA_VERSION}
        printings = {"variantsVersion": PRINTING_VARIANTS_VERSION}
        self.assertTrue(schema_is_current(cards, printings))
        self.assertFalse(schema_is_current({}, printings))
        self.assertFalse(schema_is_current(cards, {}))
        self.assertEqual(plan({".github/workflows/pages.yml"}, False)[:2], (True, False))

    def test_card_generators_force_rebuild(self):
        for path in CARD_BUILD_PATHS:
            with self.subTest(path=path):
                self.assertEqual(plan({path}, True)[:2], (True, True))

    def test_set_and_ruling_source_changes_refresh(self):
        for path in SOURCE_REFRESH_PATHS - CARD_BUILD_PATHS:
            with self.subTest(path=path):
                self.assertEqual(plan({path}, True)[:2], (True, False))

    def test_generated_data_only_does_not_repeat_refresh(self):
        self.assertEqual(plan({"dist/data/meta.json", "snapshots/site-data.json.xz"}, True)[:2], (False, False))

    def test_unknown_history_falls_back_to_rebuild(self):
        self.assertIsNone(changed_paths("0" * 40))
        self.assertEqual(plan(None, True)[:2], (True, True))

    def test_push_diff_includes_earlier_commits_and_deleted_files(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            def git(*args):
                return subprocess.check_output(["git", "-C", directory, *args], stderr=subprocess.DEVNULL).decode().strip()
            git("init", "-q")
            git("config", "user.name", "Test")
            git("config", "user.email", "test@example.invalid")
            (root / "build_printings.py").write_text("old")
            git("add", ".")
            git("commit", "-qm", "base")
            before = git("rev-parse", "HEAD")
            (root / "build_printings.py").unlink()
            git("add", "-A")
            git("commit", "-qm", "remove generator")
            (root / "README.md").write_text("docs")
            git("add", ".")
            git("commit", "-qm", "docs")
            paths = changed_paths(before, root)
            self.assertEqual(paths, {"build_printings.py", "README.md"})
            self.assertEqual(plan(paths, True)[:2], (True, True))


class SameSourceTests(unittest.TestCase):
    def test_force_rebuild_bypasses_unchanged_source_url(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            data = root / "dist/data"
            (data / "printings").mkdir(parents=True)
            (root / "index.template.html").write_text("template")
            now = datetime.now(timezone.utc)
            oracle_url = "https://example.invalid/oracle"
            all_url = "https://example.invalid/all"
            snapshot = now.date().isoformat()
            (data / "meta.json").write_text(json.dumps({
                "deckDataVersion": DECK_DATA_VERSION, "snapshot": snapshot, "download": oracle_url,
            }))
            (data / "printings/meta.json").write_text(json.dumps({
                "variantsVersion": PRINTING_VARIANTS_VERSION, "snapshot": snapshot, "download": all_url,
            }))
            listing = {"object": "list", "has_more": False, "data": [
                {"type": kind, "updated_at": now.isoformat(), "jsonl_download_uri": url}
                for kind, url in [("oracle_cards", oracle_url), ("all_cards", all_url)]
            ]}
            # Stop before real downloads/build; the unforced call must not reach it.
            with patch("refresh_cards.ROOT", root), patch("refresh_cards.fetch", return_value=json.dumps(listing)), \
                    patch("refresh_cards.download", side_effect=RuntimeError("rebuild started")) as download:
                refresh()
                download.assert_not_called()
                with self.assertRaisesRegex(RuntimeError, "rebuild started"):
                    refresh(force_rebuild=True)
                download.assert_called_once()


if __name__ == "__main__":
    unittest.main()
