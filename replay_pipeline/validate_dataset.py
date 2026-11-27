#!/usr/bin/env python3
"""Check structural integrity and summarize a VGC decision JSONL dataset."""
from __future__ import annotations
import argparse, json
from collections import Counter
from pathlib import Path

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--input", type=Path, default=Path("data/datasets/decisions.jsonl"))
    a = p.parse_args()
    counts = Counter()
    seen = set()
    problems = []
    with a.input.open("r", encoding="utf-8") as handle:
        for line_no, line in enumerate(handle, 1):
            if not line.strip(): continue
            try: row = json.loads(line)
            except json.JSONDecodeError as exc:
                problems.append(f"line {line_no}: invalid JSON ({exc})"); continue
            counts["examples"] += 1
            counts["source:" + str((row.get("source") or {}).get("source_type", "unknown"))] += 1
            eid = row.get("example_id")
            if eid in seen: problems.append(f"line {line_no}: duplicate example_id {eid}")
            seen.add(eid)
            if row.get("acting_side") not in ("p1", "p2"): problems.append(f"line {line_no}: invalid acting_side")
            if not row.get("state") or not row.get("actions"): problems.append(f"line {line_no}: missing state/actions")
            if row.get("label_quality") not in ("observed_action_not_expert_annotation", "observed_lead_not_expert_annotation"):
                problems.append(f"line {line_no}: unexpected label_quality")
            counts["actions"] += len(row.get("actions") or [])
            if row.get("outcome", {}).get("won") is not None: counts["labelled_outcomes"] += 1
    print("Dataset summary")
    for key, value in sorted(counts.items()): print(f"  {key}: {value}")
    if problems:
        print(f"\nProblems ({len(problems)}):")
        for item in problems[:50]: print("  - " + item)
        return 1
    print("\nNo structural problems found.")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
