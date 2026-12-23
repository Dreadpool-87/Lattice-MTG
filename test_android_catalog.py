import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from build_android_catalog import publish, read_gzip
from build_printings import write_gzip


class AndroidCatalogTests(unittest.TestCase):
    def test_selected_printing_rarity_and_sparse_game_changer(self):
        with TemporaryDirectory() as tmp:
            dist = Path(tmp)
            data = dist / "data"
            printings = data / "printings"
            printings.mkdir(parents=True)
            (data / "meta.json").write_text(json.dumps({"snapshot": "2026-12-22"}))
            (printings / "meta.json").write_text(json.dumps({
                "snapshot": "2026-12-22", "setNames": {"ABC": "Fixture"}, "setShards": ["ABC"]}))
            (data / "cards-0.json").write_text(json.dumps({
                "0": {"oracleId": "o1", "name": "Fixture", "faces": [{"name": "Fixture", "type": "Artifact"}],
                      "isGameChanger": True, "gameChangerCategory": "tutor"},
                "1": {"oracleId": "o2", "name": "Other", "faces": [{"name": "Other", "type": "Land"}]}
            }))
            write_gzip(data / "tokens.json.gz", [])
            write_gzip(printings / "set-abc.json.gz", [
                ["a", "o1", "ABC", "1", "ja", "Fixture", "", 0],
                ["b", "o1", "ABC", "1", "en", "Fixture", "", 0],
                ["c", "o2", "ABC", "2", "en", "Other", "", 0],
            ])
            write_gzip(printings / "android-rarities.json.gz", {"a": "rare", "b": "mythic"})
            publish(dist)
            for name in ("all", "set-abc"):
                rows = {r["id"]: r for r in read_gzip(data / "android" / f"{name}.json.gz")}
                self.assertEqual(set(rows), {"b", "c"})
                self.assertEqual(rows["b"]["rarity"], "mythic")
                self.assertTrue(rows["b"]["game_changer"])
                self.assertEqual(rows["c"]["rarity"], "unknown")
                self.assertNotIn("game_changer", rows["c"])
            (printings / "android-rarities.json.gz").unlink()
            publish(dist)
            self.assertEqual(read_gzip(data / "android" / "all.json.gz")[0]["rarity"], "unknown")


if __name__ == "__main__":
    unittest.main()
