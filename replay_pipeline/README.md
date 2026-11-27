# VGC replay training pipeline

Offline data collection and decision extraction for the Showdown VGC Assistant. It does not automate battles or submit moves.

## Sources
- **High-rated ladder:** public Showdown replays in Champions Reg M-C and its BO3 variant, filtered by replay rating.
- **Tournament:** public replay IDs explicitly added to `tournament_manifest.csv`. Event stage and provenance are recorded, not guessed.

## Ladder rating policy

The default minimum is **1400**, so 1700+ games are included automatically. Initial sample weights prioritize higher-rated games:

| Ladder rating | Rating weight |
|---|---:|
| 1400–1599 | 1.0× |
| 1600–1799 | 1.5× |
| 1800–1999 | 2.0× |
| 2000+ | 3.0× |

## Battle-duration policy

Duration is measured by the number of `|turn|` records in the replay. It is a weak quality signal, not a measure of strategic correctness:

| Battle length | Duration weight |
|---|---:|
| 1–3 turns | 0.65× |
| 4–6 turns | 0.85× |
| 7+ turns | 1.0× |

We only softly downweight very short games. A short replay can still contain a valuable tactical sequence; longer games are not automatically better. The final sample weight is rating (or tournament source) weight multiplied by duration weight. Both components and total turn count are stored on each extracted example.

The extractor recalculates weights from each replay's metadata and log, so existing downloaded JSON files receive the current policy without being downloaded again.

## Requirements
Python 3.10+; standard library only.

Run from repository root in PowerShell:

```powershell
py .\replay_pipeline\collect_replays.py
py .\replay_pipeline\extract_decisions.py
py .\replay_pipeline\validate_dataset.py
py -m unittest discover -s .\replay_pipeline -p "test_*.py" -v
```

Defaults: both Champions Reg M-C format IDs, ladder rating at least 1400, up to 4 search pages per format, 500 ladder downloads maximum, 0.8 seconds between replay downloads.

Example:

```powershell
py .\replay_pipeline\collect_replays.py --min-rating 1600 --max-pages 2 --max-replays 150
```

Use `--skip-tournaments` or `--skip-ladder` to collect only one source.

## Tournament manifest
Add one row per public replay to `replay_pipeline/tournament_manifest.csv`:

| Column | Meaning |
|---|---|
| replay_id | Public replay ID or URL |
| event_name | Exact event name |
| event_stage | Swiss, Top 16, Top 8, semifinal, final, etc. |
| event_level | official, community, or unknown |
| players_verified | yes, no, or unknown; never infer pro status |
| source_name | Where the replay came from |
| notes | Optional provenance |

Top-cut rows receive a higher initial sampling weight. That is not a claim that every recorded move was correct.

## Outputs
- `data/raw-replays/`: one replay JSON per file
- `data/datasets/decisions.jsonl`: one example per acting side per turn

Each example includes the start-of-turn state, observed actions, events during the turn, battle outcome if present, provenance, battle length, component weights, final sample weight, and an explicit `observed_action_not_expert_annotation` label.

## Important limitations
1. A replay records what someone did, not whether it was optimal.
2. Hidden items, moves, spreads, and opponent intentions are not guessed.
3. Switches, forced drags, and unusual protocol edge cases need additional review.
4. The state snapshot is taken at turn start, preventing that turn's result from leaking into its input.
5. The first version does not yet extract opponent probability distributions, move legality, or expert-quality labels.
6. Split train/validation/test data by replay and preferably event/player to prevent turns from the same battle leaking across splits.

Next step: create a human-reviewed annotation set (strong, acceptable, risky, poor, situation-dependent) and build format-aware evaluation. Do not blindly imitate every recorded move.
