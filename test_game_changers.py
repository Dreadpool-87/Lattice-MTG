import unittest
from build_scryfall import game_changer_fields


class GameChangerTests(unittest.TestCase):
    def test_optional_positive_fields(self):
        def fields(**raw):
            return game_changer_fields({"name": "fixture", **raw})
        self.assertEqual(fields(), {})
        self.assertEqual(fields(game_changer=False), {})
        self.assertEqual(fields(game_changer=True), {"isGameChanger": True})
        for category in ("fastmana", "tutor", "advantage", "disruption", "combo", "future-category"):
            self.assertEqual(fields(game_changer=True, game_changer_category=category),
                             {"isGameChanger": True, "gameChangerCategory": category})

    def test_invalid_source_fields(self):
        for raw in ({"game_changer": "true"}, {"game_changer": 1},
                    {"game_changer_category": "tutor"},
                    {"game_changer": False, "game_changer_category": "tutor"},
                    {"game_changer": True, "game_changer_category": []},
                    {"game_changer": True, "game_changer_category": " "}):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                game_changer_fields({"name": "fixture", **raw})


if __name__ == "__main__":
    unittest.main()
