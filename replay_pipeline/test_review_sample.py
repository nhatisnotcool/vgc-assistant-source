import json
import tempfile
import unittest
from pathlib import Path
from select_review_sample import information_score, load_reviewed_ids, select_sample

class ReviewSampleTests(unittest.TestCase):
    def row(self, replay, turn, actions=None, score_context=None, status="unreviewed"):
        return {
            "example_id": f"{replay}:{turn}:p1", "replay_id": replay, "turn": turn,
            "actions": actions or [{"move":"protect"}], "opponent_actions":[{"move":"fakeout"}],
            "tactical_summary": score_context or {}, "turn_timeline":[1,2,3,4],
            "state":{"field":{}}, "decision_review":{"status":status}
        }

    def test_selects_requested_size_and_spreads_across_replays(self):
        rows=[self.row(f"replay-{r}", t) for r in range(5) for t in range(4)]
        sample=select_sample(rows, 10)
        self.assertEqual(len(sample),10)
        self.assertEqual(len({r["replay_id"] for r in sample[:5]}),5)

    def test_excludes_already_reviewed_decisions(self):
        rows=[self.row("a",1,status="reviewed"),self.row("b",1)]
        sample=select_sample(rows,10)
        self.assertEqual([r["replay_id"] for r in sample],["b"])

    def test_excludes_ids_from_review_ui_annotations(self):
        rows=[self.row("a",1),self.row("b",1)]
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"annotations.json"
            path.write_text(json.dumps({"version":1,"annotations":{
                "a:1:p1":{"quality":"strong","confidence":"high"}
            }}),encoding="utf-8")
            reviewed=load_reviewed_ids(path)
        sample=select_sample(rows,10,reviewed)
        self.assertEqual([r["replay_id"] for r in sample],["b"])

    def test_excludes_unsure_flags_from_future_samples(self):
        rows=[self.row("a",1),self.row("b",1)]
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"annotations.json"
            path.write_text(json.dumps({"annotations":{"a:1:p1":{"needs_analysis":True,"confidence":"low"}}}),encoding="utf-8")
            handled=load_reviewed_ids(path)
        sample=select_sample(rows,10,handled)
        self.assertEqual([r["replay_id"] for r in sample],["b"])

    def test_deterministic_order(self):
        rows=[self.row("b",1),self.row("a",1),self.row("c",1)]
        self.assertEqual([r["example_id"] for r in select_sample(rows,3)],
                         [r["example_id"] for r in select_sample(rows,3)])

    def test_information_score_rewards_tactical_context(self):
        plain=self.row("a",1,actions=[{"move":"tackle"}],score_context={})
        tactical=self.row("b",1,actions=[{"move":"trick room"}],
                          score_context={"faints":[{"species":"x"}],"field_changes":[{"weather":"rain"}]})
        self.assertGreater(information_score(tactical),information_score(plain))

if __name__ == "__main__":
    unittest.main()
