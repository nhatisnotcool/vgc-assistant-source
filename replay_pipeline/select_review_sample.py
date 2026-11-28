#!/usr/bin/env python3
"""Select a small, diverse, high-information human-review sample from decisions.jsonl."""
from __future__ import annotations
import argparse, json, re
from collections import defaultdict
from pathlib import Path

TACTICAL_TERMS = {
    "protect": 3, "detect": 3, "switch": 3, "u-turn": 3, "volt switch": 3,
    "flip turn": 3, "fake out": 3, "trick room": 4, "tailwind": 4,
    "icy wind": 3, "electroweb": 3, "wide guard": 3, "quick guard": 3,
    "follow me": 3, "rage powder": 3, "weather": 2, "terrain": 2,
    "tera": 3, "terastall": 3, "mega": 3, "will-o-wisp": 2,
    "spore": 2, "taunt": 2, "encore": 2, "knock off": 2,
}
TACTIC_BUCKETS = ("hp_changes", "faints", "status_changes", "stat_changes",
                  "field_changes", "reveals", "mechanics", "battle_markers")

def _count(value):
    if isinstance(value, list): return len(value)
    if isinstance(value, dict): return sum(_count(v) for v in value.values())
    return 0

def information_score(row):
    """Heuristic review priority, not an assessment of whether a move was good."""
    actions = row.get("actions") or []
    opponents = row.get("opponent_actions") or []
    summary = row.get("tactical_summary") or {}
    text = json.dumps(actions, ensure_ascii=False).lower()
    score = min(len(actions), 2) * 2 + min(len(opponents), 2)
    for term, points in TACTICAL_TERMS.items():
        if term in text: score += points
    for bucket in TACTIC_BUCKETS:
        n = _count(summary.get(bucket))
        if n: score += min(n, 3) * (3 if bucket in ("faints", "field_changes", "mechanics") else 2)
    timeline = row.get("turn_timeline") or []
    score += min(len(timeline), 12) // 4
    if row.get("state"): score += 1
    return score

def select_sample(rows, sample_size=40):
    """Round-robin ranked decisions across replays to avoid one battle dominating."""
    groups = defaultdict(list)
    for row in rows:
        if row.get("turn", 0) <= 0 or not row.get("actions"):
            continue
        review = row.get("decision_review") or {}
        # Keep already-reviewed examples out of the new review workload.
        if review.get("status") == "reviewed" and review.get("quality"):
            continue
        groups[str(row.get("replay_id", row.get("example_id", "")))].append(row)
    for replay_rows in groups.values():
        replay_rows.sort(key=lambda r: (-information_score(r), str(r.get("example_id", ""))))
    selected = []
    depth = 0
    replay_ids = sorted(groups)
    while len(selected) < sample_size:
        added = False
        for replay_id in replay_ids:
            bucket = groups[replay_id]
            if depth < len(bucket):
                selected.append(bucket[depth]); added = True
                if len(selected) >= sample_size: break
        if not added: break
        depth += 1
    return selected

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=Path("data/datasets/decisions.jsonl"))
    parser.add_argument("--output", type=Path, default=Path("data/datasets/review_sample.jsonl"))
    parser.add_argument("--size", type=int, default=40)
    args = parser.parse_args()
    if args.size < 1: parser.error("--size must be at least 1")
    rows = [json.loads(line) for line in args.input.read_text(encoding="utf-8").splitlines() if line.strip()]
    sample = select_sample(rows, args.size)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as handle:
        for row in sample: handle.write(json.dumps(row, ensure_ascii=False) + "\\n")
    print(f"Selected {len(sample)} decisions from {len(rows)} dataset examples.")
    print(f"Unique replays represented: {len({str(r.get('replay_id')) for r in sample})}")
    print(f"Review sample: {args.output.resolve()}")
    print("Selection prioritizes tactical information and replay diversity; it does not label move quality.")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
