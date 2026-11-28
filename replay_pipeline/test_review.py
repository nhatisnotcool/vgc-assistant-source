import json, tempfile, unittest
from pathlib import Path
from apply_reviews import merge_reviews, read_annotations

class ReviewMergeTests(unittest.TestCase):
    def test_merges_valid_review_and_preserves_unreviewed(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);source=root/"in.jsonl";ann=root/"annotations.json";out=root/"out.jsonl"
            source.write_text(json.dumps({"example_id":"r1:t1:p1","decision_review":{"status":"unreviewed"}})+"\n"+
                json.dumps({"example_id":"r1:t2:p2","decision_review":{"status":"unreviewed"}})+"\n",encoding="utf-8")
            ann.write_text(json.dumps({"version":1,"annotations":{"r1:t1:p1":{"quality":"strong","confidence":"high","rationale":"Good pressure"}}}),encoding="utf-8")
            changed,missing=merge_reviews(source,ann,out)
            rows=[json.loads(x) for x in out.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(changed,1);self.assertEqual(missing,[])
            self.assertEqual(rows[0]["decision_review"]["quality"],"strong")
            self.assertEqual(rows[1]["decision_review"]["status"],"unreviewed")
    def test_ignores_invalid_quality(self):
        with tempfile.TemporaryDirectory() as td:
            p=Path(td)/"annotations.json";p.write_text(json.dumps({"annotations":{"x":{"quality":"winner"}}}),encoding="utf-8")
            self.assertEqual(read_annotations(p),{})
if __name__ == "__main__": unittest.main()
