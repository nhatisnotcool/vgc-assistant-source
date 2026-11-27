#!/usr/bin/env python3
"""Synthetic smoke tests for the replay decision extractor."""
import unittest
from extract_decisions import Extractor

class ExtractorSmokeTests(unittest.TestCase):
    def setUp(self):
        self.replay = {
            "id": "synthetic-regmc-12345",
            "format": "Gen 9 Champions VGC 2026 Reg M-C",
            "log": [
                "|player|p1|Alpha", "|player|p2|Beta",
                "|poke|p1|Pikachu", "|poke|p1|Garchomp",
                "|poke|p2|Pelipper", "|poke|p2|Sneasler",
                "|teampreview|",
                "|switch|p1a: Pikachu|Pikachu, L50|100/100",
                "|switch|p1b: Garchomp|Garchomp, L50|100/100",
                "|switch|p2a: Pelipper|Pelipper, L50|100/100",
                "|switch|p2b: Sneasler|Sneasler, L50|100/100",
                "|turn|1",
                "|move|p1a: Pikachu|Thunderbolt|p2a: Pelipper",
                "|-damage|p2a: Pelipper|60/100",
                "|move|p2a: Pelipper|Hurricane|p1a: Pikachu",
                "|-status|p1a: Pikachu|par",
                "|-damage|p1a: Pikachu|70/100",
                "|-boost|p1b: Garchomp|atk|1",
                "|-sidestart|p1: Alpha|move: Reflect",
                "|turn|2",
                "|move|p1a: Pikachu|Protect",
                "|faint|p2a: Pelipper",
                "|win|Alpha",
            ],
            "_collection": {"source_type": "test", "weight": 1.0},
        }

    def test_preview_leads_are_separate_from_turn_actions(self):
        rows = Extractor(self.replay).parse()
        preview = [r for r in rows if r["turn"] == 0]
        self.assertEqual(len(preview), 2)
        self.assertEqual(len(preview[0]["actions"]), 2)
        self.assertTrue(all(a["type"] == "lead_deployment" for a in preview[0]["actions"]))

    def test_roster_does_not_duplicate_active_pokemon(self):
        rows = Extractor(self.replay).parse()
        turn_one = next(r for r in rows if r["turn"] == 1 and r["acting_side"] == "p1")
        species = [m["species"] for m in turn_one["state"]["teams"]["p1"]]
        self.assertEqual(species.count("Pikachu"), 1)
        self.assertEqual(species.count("Garchomp"), 1)

    def test_turn_snapshot_does_not_leak_later_damage(self):
        rows = Extractor(self.replay).parse()
        turn_one = next(r for r in rows if r["turn"] == 1 and r["acting_side"] == "p2")
        pelipper = next(m for m in turn_one["state"]["teams"]["p2"] if m["species"] == "Pelipper")
        self.assertEqual(pelipper["condition"]["percent"], 100.0)

    def test_winner_is_backfilled_to_earlier_turns(self):
        rows = Extractor(self.replay).parse()
        turn_one = next(r for r in rows if r["turn"] == 1 and r["acting_side"] == "p1")
        self.assertEqual(turn_one["outcome"]["winner"], "Alpha")
        self.assertTrue(turn_one["outcome"]["won"])

    def test_opponent_actions_and_timeline_are_preserved(self):
        rows = Extractor(self.replay).parse()
        p1 = next(r for r in rows if r["turn"] == 1 and r["acting_side"] == "p1")
        self.assertEqual(p1["opponent_actions"][0]["move"], "Hurricane")
        self.assertEqual([x["sequence"] for x in p1["turn_timeline"]],
                         sorted(x["sequence"] for x in p1["turn_timeline"]))
        self.assertTrue(any(x["record_type"] == "action" and x["side"] == "p2"
                            for x in p1["turn_timeline"]))

    def test_tactical_summary_records_observations_without_quality_claims(self):
        rows = Extractor(self.replay).parse()
        p1 = next(r for r in rows if r["turn"] == 1 and r["acting_side"] == "p1")
        summary = p1["tactical_summary"]
        self.assertTrue(summary["hp_changes"])
        self.assertTrue(summary["status_changes"])
        self.assertTrue(summary["stat_changes"])
        self.assertTrue(summary["field_changes"])
        self.assertEqual(p1["decision_review"]["status"], "unreviewed")
        self.assertIsNone(p1["decision_review"]["quality"])
        self.assertEqual(p1["label_quality"], "observed_action_not_expert_annotation")

if __name__ == "__main__":
    unittest.main()
