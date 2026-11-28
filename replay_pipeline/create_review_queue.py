#!/usr/bin/env python3
"""Create a human-review CSV queue from extracted VGC decision examples."""
import argparse, csv, json
from pathlib import Path

QUALITY_CHOICES = "strong|acceptable|risky|poor|situation_dependent"

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=Path("data/datasets/decisions.jsonl"))
    parser.add_argument("--output", type=Path, default=Path("data/datasets/review_queue.csv"))
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    fields = ["example_id", "replay_id", "turn", "acting_side", "rating",
              "battle_turns", "own_actions_json", "opponent_actions_json",
              "tactical_summary_json", "won", "review_quality",
              "review_confidence", "review_rationale", "allowed_quality_values"]
    count = 0
    with args.input.open("r", encoding="utf-8") as source, args.output.open(
            "w", encoding="utf-8-sig", newline="") as target:
        writer = csv.DictWriter(target, fieldnames=fields)
        writer.writeheader()
        for line in source:
            if not line.strip():
                continue
            row = json.loads(line)
            if row.get("turn", 0) == 0:
                continue
            meta = row.get("source") or {}
            review = row.get("decision_review") or {}
            quality = review.get("quality") if review.get("status") == "reviewed" else ""
            writer.writerow({
                "example_id": row.get("example_id"),
                "replay_id": row.get("replay_id"),
                "turn": row.get("turn"),
                "acting_side": row.get("acting_side"),
                "rating": meta.get("rating", ""),
                "battle_turns": row.get("battle_turns", ""),
                "own_actions_json": json.dumps(row.get("actions", []), ensure_ascii=False),
                "opponent_actions_json": json.dumps(row.get("opponent_actions", []), ensure_ascii=False),
                "tactical_summary_json": json.dumps(row.get("tactical_summary", {}), ensure_ascii=False),
                "won": row.get("outcome", {}).get("won"),
                "review_quality": quality or "",
                "review_confidence": review.get("confidence") or "",
                "review_rationale": review.get("rationale") or "",
                "allowed_quality_values": QUALITY_CHOICES,
            })
            count += 1
    print(f"Created {count} review rows: {args.output.resolve()}")
    print("Existing human annotations are preserved in the exported columns.")
    print("Do not infer quality from the battle winner alone.")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
