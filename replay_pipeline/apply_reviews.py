#!/usr/bin/env python3
"""Merge human review annotations into a separate reviewed dataset."""
import argparse, json
from pathlib import Path

QUALITY = {"strong", "acceptable", "risky", "poor", "situation_dependent"}
CONFIDENCE = {"high", "medium", "low"}

def read_annotations(path: Path):
    data = json.loads(path.read_text(encoding="utf-8"))
    annotations = data.get("annotations", data)
    if not isinstance(annotations, dict):
        raise ValueError("Annotation file must contain an annotations object")
    cleaned = {}
    for example_id, item in annotations.items():
        if not isinstance(item, dict) or item.get("quality") not in QUALITY:
            continue
        confidence = item.get("confidence")
        if confidence not in CONFIDENCE: confidence = None
        cleaned[str(example_id)] = {"status":"reviewed","quality":item["quality"],
            "confidence":confidence,"rationale":str(item.get("rationale") or "")[:5000]}
    return cleaned

def merge_reviews(source: Path, annotations_path: Path, output: Path):
    annotations=read_annotations(annotations_path);seen=set();changed=0
    output.parent.mkdir(parents=True,exist_ok=True)
    with source.open("r",encoding="utf-8") as src, output.open("w",encoding="utf-8") as dst:
        for line in src:
            if not line.strip(): continue
            row=json.loads(line);eid=str(row.get("example_id",""))
            if eid in annotations:
                row["decision_review"]=annotations[eid];seen.add(eid);changed+=1
            dst.write(json.dumps(row,ensure_ascii=False)+"\n")
    return changed,sorted(set(annotations)-seen)

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--input",type=Path,default=Path("data/datasets/decisions.jsonl"))
    p.add_argument("--annotations",type=Path,default=Path("data/datasets/review_annotations.json"))
    p.add_argument("--output",type=Path,default=Path("data/datasets/decisions_reviewed.jsonl"))
    a=p.parse_args();changed,missing=merge_reviews(a.input,a.annotations,a.output)
    print("Merged "+str(changed)+" reviewed decisions into "+str(a.output.resolve()))
    if missing: print("Warning: "+str(len(missing))+" annotation IDs were not present in the input dataset.")
    return 0
if __name__ == "__main__": raise SystemExit(main())
