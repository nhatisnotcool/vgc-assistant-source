# VGC replay data pipeline

Offline collection and extraction for the Showdown VGC Assistant. It does not automate battles or submit moves.

## Sources and sampling weights
- High-rated ladder replays are collected from public Showdown replays in Champions Reg M-C and its BO3 variant.
- Tournament replays must be entered explicitly in `tournament_manifest.csv`; event provenance is not guessed.
- Ladder rating weights: 1400–1599 = 1.0x; 1600–1799 = 1.5x; 1800–1999 = 2.0x; 2000+ = 3.0x.
- Duration weights: 1–3 turns = 0.65x; 4–6 turns = 0.85x; 7+ turns = 1.0x.
- These are sampling priorities only, not claims that actions are good. The extractor recalculates weights on each run.

## Extracted information
Each side-turn example contains:
- Start-of-turn state, observed own actions, and the opponent's observed actions.
- A sequence-numbered turn timeline combining both sides' actions and protocol events.
- Tactical observations: HP changes, faints, status changes, stat changes, weather/terrain/field and side-condition changes, item/ability reveals, Mega/Tera use, and battle markers such as misses, immunities, critical hits and effectiveness.
- Battle outcome when the replay identifies a winner.
- Rating, duration and combined sample weights.
- An explicit unreviewed decision-quality record.

**Important:** Tactical events are chronological evidence, not automatically attributed to a specific move. Opponent actions are recorded as observed responses in the same turn; the pipeline does not claim that every later action was caused by the preceding move. Winner/outcome is not used as a decision-quality label.

## Human decision review
After extraction, create a review queue:

```powershell
py .\replay_pipeline\create_review_queue.py
```

This creates `data/datasets/review_queue.csv`, excluding preview rows. Review each decision using one of:
- `strong`
- `acceptable`
- `risky`
- `poor`
- `situation_dependent`

Use the rationale column to explain the matchup, board state, likely alternatives and why the action was judged that way. Leave uncertain examples blank rather than guessing. The CSV is a human annotation workspace; the extractor never invents these labels.

## Run from repository root (PowerShell)

```powershell
py -m unittest discover -s .\replay_pipeline -p "test_*.py" -v
py -m py_compile (Get-ChildItem .\replay_pipeline\*.py | ForEach-Object FullName)
py .\replay_pipeline\extract_decisions.py
py .\replay_pipeline\validate_dataset.py
py .\replay_pipeline\create_review_queue.py
```

The extractor replaces the dataset by default. Use `--append` only when intentionally adding to an existing dataset; duplicate IDs will be flagged by validation.

Collection defaults: both Champions Reg M-C format IDs, ladder rating at least 1400, up to 4 search pages per format, 500 ladder downloads maximum, 0.8 seconds between replay downloads. Example:

```powershell
py .\replay_pipeline\collect_replays.py --min-rating 1600 --max-pages 2 --max-replays 150
```

Use `--skip-tournaments` or `--skip-ladder` to collect only one source.

## Tournament manifest
Add one row per public replay to `replay_pipeline/tournament_manifest.csv`. Record replay ID, exact event name, event stage, event level, whether player identities were verified, source name and notes. Top-cut rows may receive higher source weights, but that is not proof every move was correct.

## Known limitations
1. Replays record what players did, not whether it was optimal.
2. Hidden items, moves, spreads and intentions are never guessed.
3. Protocol markers do not always identify the move that caused an effect; event-to-move causality is deliberately not inferred.
4. A single turn's event sequence is shared by both side examples to preserve timing.
5. The first review queue is manual. No automated strategic quality classifier is trained by this pipeline.
6. Split train/validation/test data by replay and preferably event/player to prevent leakage between turns from the same battle.
