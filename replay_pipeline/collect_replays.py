#!/usr/bin/env python3
"""Collect public Pokémon Showdown replay JSON for offline VGC research.

No login, battle control, or move submission is performed. Tournament games
must be explicitly listed in tournament_manifest.csv.
"""
from __future__ import annotations
import argparse, csv, json, re, sys, time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from weights import ladder_sample_weight

API = "https://replay.pokemonshowdown.com"
DEFAULT_FORMATS = "gen9championsvgc2026regmc,gen9championsvgc2026regmcbo3"
UA = "VGC-Assistant-Offline-Research/0.1 (public replay collector)"

def get_json(url, timeout=25):
    req = Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urlopen(req, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))

def replay_id(value):
    value = (value or "").strip()
    if "://" in value:
        value = value.rstrip("/").rsplit("/", 1)[-1]
    value = re.sub(r"\.(json|log)$", "", value, flags=re.I)
    if not re.fullmatch(r"[a-zA-Z0-9-]{5,100}", value):
        raise ValueError(f"Invalid public replay ID or URL: {value!r}")
    return value

def save_replay(data, metadata, out_dir):
    rid = replay_id(str(data.get("id") or metadata.get("replay_id") or ""))
    data["_collection"] = metadata
    out_dir.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"[^a-zA-Z0-9_-]", "_", rid)
    path = out_dir / f"{name}.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return path

def fetch_replay(rid):
    data = get_json(f"{API}/{rid}.json")
    if not isinstance(data, dict) or not isinstance(data.get("log"), (str, list)):
        raise ValueError("Replay response has no usable public battle log")
    return data

def collect_ladder(formats, out_dir, min_rating, max_pages, max_replays, delay):
    seen, saved, skipped = set(), 0, 0
    for fmt in formats:
        before = None
        for _page in range(max_pages):
            params = {"format": fmt}
            if before is not None:
                params["before"] = str(before)
            try:
                rows = get_json(f"{API}/search.json?{urlencode(params)}")
            except (HTTPError, URLError, TimeoutError, ValueError) as exc:
                print(f"[ladder] search failed for {fmt}: {exc}", file=sys.stderr)
                break
            if not isinstance(rows, list) or not rows:
                break
            for row in rows:
                if not isinstance(row, dict):
                    continue
                try:
                    rid = replay_id(str(row.get("id") or ""))
                except ValueError:
                    skipped += 1
                    continue
                if rid in seen:
                    continue
                seen.add(rid)
                try:
                    rating = int(float(row.get("rating")))
                except (TypeError, ValueError):
                    skipped += 1
                    continue
                if rating < min_rating or row.get("private") not in (None, 0, "0", False):
                    skipped += 1
                    continue
                try:
                    replay = fetch_replay(rid)
                    metadata = {
                        "source_type": "high_rated_ladder",
                        "source_name": "Pokemon Showdown public replay search",
                        "format_query": fmt,
                        "format": replay.get("formatid") or replay.get("format") or fmt,
                        "rating": rating,
                        "players": replay.get("players") or row.get("players"),
                        "uploadtime": replay.get("uploadtime") or row.get("uploadtime"),
                        "event_name": None, "event_stage": None,
                        "weight": ladder_sample_weight(rating),
                        "replay_id": rid,
                    }
                    save_replay(replay, metadata, out_dir)
                    saved += 1
                    print(f"[ladder] saved {rid} (rating {rating}, weight {metadata['weight']:g}x)")
                except (HTTPError, URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
                    skipped += 1
                    print(f"[ladder] skipped {rid}: {exc}", file=sys.stderr)
                time.sleep(delay)
                if saved >= max_replays:
                    return saved, skipped
            try:
                next_before = int(rows[-1]["uploadtime"])
            except (KeyError, TypeError, ValueError):
                break
            if len(rows) <= 1 or next_before == before:
                break
            before = next_before
            if len(rows) < 51:
                break
    return saved, skipped

def collect_tournaments(manifest, out_dir, delay):
    if not manifest.exists():
        print(f"[tournament] manifest not found: {manifest}", file=sys.stderr)
        return 0, 0
    saved = skipped = 0
    with manifest.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        required = {"replay_id", "event_name", "event_stage"}
        if not reader.fieldnames or not required.issubset(set(reader.fieldnames)):
            raise ValueError("Manifest requires replay_id,event_name,event_stage columns")
        for row in reader:
            raw = (row.get("replay_id") or "").strip()
            if not raw or raw.startswith("#"):
                continue
            try:
                rid = replay_id(raw)
                replay = fetch_replay(rid)
                stage = (row.get("event_stage") or "unspecified").strip().lower()
                top_cut = any(x in stage for x in ("top cut", "topcut", "top 8", "top 16", "final", "semi", "quarter"))
                metadata = {
                    "source_type": "tournament",
                    "source_name": (row.get("source_name") or "curated tournament manifest").strip(),
                    "format": replay.get("formatid") or replay.get("format"),
                    "rating": replay.get("rating"),
                    "players": replay.get("players"),
                    "uploadtime": replay.get("uploadtime"),
                    "event_name": (row.get("event_name") or "").strip(),
                    "event_stage": stage,
                    "event_level": (row.get("event_level") or "community").strip().lower(),
                    "players_verified": (row.get("players_verified") or "unknown").strip().lower(),
                    "notes": (row.get("notes") or "").strip(),
                    "weight": 4.0 if top_cut else 3.0,
                    "replay_id": rid,
                }
                save_replay(replay, metadata, out_dir)
                saved += 1
                print(f"[tournament] saved {rid} — {metadata['event_name']} / {stage}")
            except (HTTPError, URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
                skipped += 1
                print(f"[tournament] skipped {raw}: {exc}", file=sys.stderr)
            time.sleep(delay)
    return saved, skipped

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--formats", default=DEFAULT_FORMATS)
    p.add_argument("--min-rating", type=int, default=1400,
                   help="Minimum ladder rating to collect (default: 1400; includes 1700+ games)")
    p.add_argument("--max-pages", type=int, default=4)
    p.add_argument("--max-replays", type=int, default=500)
    p.add_argument("--delay", type=float, default=0.8)
    p.add_argument("--raw-dir", type=Path, default=Path("data/raw-replays"))
    p.add_argument("--tournament-manifest", type=Path, default=Path("replay_pipeline/tournament_manifest.csv"))
    p.add_argument("--skip-ladder", action="store_true")
    p.add_argument("--skip-tournaments", action="store_true")
    a = p.parse_args()
    saved = skipped = 0
    if not a.skip_ladder:
        s, k = collect_ladder([x.strip() for x in a.formats.split(",") if x.strip()],
                              a.raw_dir, a.min_rating, a.max_pages, a.max_replays, a.delay)
        saved += s; skipped += k
    if not a.skip_tournaments:
        s, k = collect_tournaments(a.tournament_manifest, a.raw_dir, a.delay)
        saved += s; skipped += k
    print(f"\nCollection complete: {saved} saved, {skipped} skipped.")
    print(f"Raw replay directory: {a.raw_dir.resolve()}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
