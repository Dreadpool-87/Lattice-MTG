"""Publish versioned, compressed offline card packs from the site's snapshots."""
import gzip
import hashlib
import json
from pathlib import Path
import re

from build_printings import write_gzip, android_printing_rank


def read_gzip(path):
    with gzip.open(path, "rt", encoding="utf-8") as source:
        return json.load(source)


def face_record(face):
    return {
        "name": face["name"], "mana_cost": face.get("manaCost", "".join(face.get("cost", []))),
        "type_line": face["type"], "oracle_text": face.get("oracleText", "\n".join(face.get("text", []))),
        **{key: face[key] for key in ("power", "toughness", "loyalty") if face.get(key) is not None},
    }


def android_game_changer_fields(card, complete=False):
    """Sparse Web positives map to Scryfall-style fields for Moshi.
    Only a complete, explicitly checked source snapshot proves a negative.
    """
    if card.get("isGameChanger") is True:
        category = card.get("gameChangerCategory")
        return {"game_changer": True,
                **({"game_changer_category": category} if category is not None else {})}
    return {"game_changer": False} if complete else {}


def publish(dist):
    data = dist / "data"
    meta = json.loads((data / "printings" / "meta.json").read_text(encoding="utf-8"))
    catalog_meta = json.loads((data / "meta.json").read_text(encoding="utf-8"))
    cards = {
        card["oracleId"]: card
        for path in sorted(data.glob("cards-*.json"))
        for card in json.loads(path.read_text(encoding="utf-8")).values()
    }
    cards.update({card["oracleId"]: card for card in read_gzip(data / "tokens.json.gz")})
    rarity_path = data / "printings" / "android-rarities.json.gz"
    rarities = read_gzip(rarity_path) if rarity_path.exists() else {}
    out = data / "android"
    out.mkdir(exist_ok=True)

    def make_row(printing):
        printing_id, oracle_id, code, number, lang, _, *_ = printing
        card = cards[oracle_id]
        faces = [face_record(face) for face in card["faces"]]
        return {
            "id": printing_id, "oracle_id": oracle_id,
            "set": code.lower(), "set_name": meta["setNames"][code],
            "collector_number": number, "lang": lang.lower(), "cmc": card.get("catalogManaValue", 0),
            "colors": card.get("cardColors", []), "color_identity": card.get("colorIdentity", []),
            "keywords": sorted({word for face in card["faces"] for word in face.get("keywords", [])}),
            "legalities": {fmt: status for status, formats in
                          card.get("snapshotLegality", {}).get("legality", {}).items() for fmt in formats},
            "rarity": rarities.get(printing_id, "unknown"),
            **android_game_changer_fields(card, catalog_meta.get("gameChangerFlagsComplete") is True),
            **(faces[0] if len(faces) == 1 else {
                "type_line": " // ".join(face["type_line"] for face in faces), "card_faces": faces,
            }),
            "name": card["name"],
        }

    def save_pack(key, name, printings):
        rows = list({row[0]: make_row(row) for row in printings}.values())
        if not rows:
            raise ValueError(f"Empty Android pack: {key}")
        path = out / f"{key}.json.gz"
        write_gzip(path, rows)
        return {"id": key, "name": name, "count": len(rows), "bytes": path.stat().st_size,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}

    all_cards = {}
    packs = []
    for code in meta["setShards"]:
        slug = code.lower()
        if not re.fullmatch(r"[a-z0-9]+", slug):
            raise ValueError(f"Invalid set code: {code}")
        selected = {}
        for row in read_gzip(data / "printings" / f"set-{slug}.json.gz"):
            if row[1] not in cards:
                continue
            for index, key in ((selected, (row[1], row[3])), (all_cards, row[1])):
                if key not in index or android_printing_rank(row) < android_printing_rank(index[key]):
                    index[key] = row
        if selected:
            packs.append(save_pack(f"set-{slug}", meta["setNames"][code], selected.values()))

    missing = set(cards) - all_cards.keys()
    if missing:
        raise ValueError(f"{len(missing)} cards lack a printing in the Android catalog")
    packs.insert(0, save_pack("all", "All cards", all_cards.values()))
    manifest = {"schema": 1, "snapshot": max(meta["snapshot"], catalog_meta["snapshot"]),
                "packs": packs}
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"Android catalog: {packs[0]['count']:,} cards, {len(packs)-1:,} sets")


if __name__ == "__main__":
    publish(Path(__file__).resolve().parent / "dist")
