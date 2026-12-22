"""Decide whether a main-branch push requires a Scryfall refresh."""
import argparse
import os
from pathlib import Path
import re
import subprocess

from refresh_cards import read_json, schema_is_current

ROOT = Path(__file__).resolve().parent
CARD_BUILD_PATHS = frozenset({
    "build_scryfall.py", "build_lookup.py", "build_printings.py",
    "build_static_catalog.py", "refresh_cards.py",
})
SOURCE_REFRESH_PATHS = CARD_BUILD_PATHS | {
    "site_data.py", "build_sets.py", "build_rulings.py",
}


def changed_paths(before, root=ROOT):
    """Use the entire push diff, not just its last commit. Unknown means refresh."""
    if not re.fullmatch(r"[0-9a-f]{40}", before) or before == "0" * 40:
        return None
    args = ["git", "-C", str(root)]
    exists = subprocess.run([*args, "cat-file", "-e", f"{before}^{{commit}}"],
                            capture_output=True)
    if exists.returncode:
        fetched = subprocess.run([*args, "fetch", "--no-tags", "--depth=1", "origin", before],
                                 capture_output=True)
        if fetched.returncode:
            return None
    diff = subprocess.run([*args, "diff", "--no-renames", "--name-only", "-z", before, "HEAD", "--"],
                          capture_output=True)
    if diff.returncode:
        return None
    return {os.fsdecode(name) for name in diff.stdout.split(b"\0") if name}


def plan(paths, current_schema):
    """Return refresh, force card rebuild, and an explanation for the Actions summary."""
    if paths is None:
        return True, True, "Push history unavailable; conservatively refresh and rebuild."
    if paths & CARD_BUILD_PATHS:
        return True, True, "Card/printing/lookup generator changed; rebuild from Scryfall even if the source URL is unchanged."
    if not current_schema:
        return True, False, "Committed card or printing schema is out of date."
    if paths & SOURCE_REFRESH_PATHS:
        return True, False, "Set/ruling source pipeline changed; refresh Scryfall data."
    return False, False, "No source pipeline or schema change; publish using the committed snapshots."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", required=True, help="GitHub push's previous commit SHA")
    args = parser.parse_args()
    metadata = read_json(ROOT / "dist/data/meta.json")
    printings = read_json(ROOT / "dist/data/printings/meta.json")
    refresh, force_cards, reason = plan(changed_paths(args.before), schema_is_current(metadata, printings))
    print(reason)
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"refresh={str(refresh).lower()}", file=output)
            print(f"force_cards={str(force_cards).lower()}", file=output)
    if "GITHUB_STEP_SUMMARY" in os.environ:
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            print(reason, file=summary)


if __name__ == "__main__":
    main()
