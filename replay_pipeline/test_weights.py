#!/usr/bin/env python3
"""Tests for the replay rating-weight policy."""
import unittest
from weights import ladder_sample_weight

class LadderWeightTests(unittest.TestCase):
    def test_rating_tiers(self):
        cases = [
            (1400, 1.0), (1599, 1.0),
            (1600, 1.5), (1799, 1.5),
            (1800, 2.0), (1999, 2.0),
            (2000, 3.0), (2300, 3.0),
        ]
        for rating, expected in cases:
            with self.subTest(rating=rating):
                self.assertEqual(ladder_sample_weight(rating), expected)

    def test_missing_rating_uses_neutral_weight(self):
        self.assertEqual(ladder_sample_weight(None), 1.0)

if __name__ == "__main__":
    unittest.main()
