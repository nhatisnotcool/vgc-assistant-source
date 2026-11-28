# VGC replay data pipeline

Offline collection and extraction for the Showdown VGC Assistant. It does not automate battles or submit moves.

## Sources and sampling weights
- High-rated ladder replays are collected from public Showdown replays in Champions Reg M-C and its BO3 variant.
- Tournament replays must be entered explicitly in \`tournament_manifest.csv\`; event provenance is not guessed.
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

**Important:** Tactical events are chronological evidence, not automatically attributed to a specific move. Opponent actions are recorded as observed in the same turn; the pipeline does not claim that every later action was caused by the preceding move. Winner/outcome is not used as a decision-quality label.

## Switch and replacement semantics

The extractor distinguishes player-selected voluntary switches from protocol replacement events:
- A `switch` into a slot occupied by an active Pokémon is recorded as a voluntary switch action.
- A `switch` into a slot just vacated by a faint is recorded as a `replacement_entry` event, linked to the fainted Pokémon when the protocol provides that context.
- A `drag` is recorded as a forced replacement event, not as a player-selected switch action.
- An entry into an already-empty slot without a known faint is marked `unknown_empty_slot`; the extractor does not invent an outgoing Pokémon.

Replacement entries remain in the chronological timeline but are excluded from the side's selected-action list. Regression tests cover both faint replacements and genuine voluntary switches.

## Human decision review

The full dataset remains intact. To avoid reviewing every extracted decision, first create a smaller, diverse sample (40 by default):

```powershell
py .\\replay_pipeline\\select_review_sample.py --size 40
py .\\replay_pipeline\\review_app.py --input .\\data\\datasets\\review_sample.jsonl
```

The sampler prioritizes tactical information and spreads selections across replays. This is a review-priority heuristic only; it does not claim that a selected action was good or bad. Already-reviewed decisions are excluded. The dashboard still saves annotations to `data\\datasets\\review_annotations.json`.

Start the local browser review dashboard from the repository root:

\`\`\`powershell
py .\replay_pipeline\review_app.py
\`\`\`

It opens a browser page served only on \`127.0.0.1\`. The app shows one side-turn decision at a time, including both players' actions, the start-of-turn state, the chronological timeline and tactical observations. Use the quality buttons, confidence selector and rationale field. Progress is saved automatically to:

\`\`\`text
data\datasets\review_annotations.json
\`\`\`

The dashboard supports search, reviewed/unreviewed filters, keyboard navigation (left/right arrows) and quality shortcuts (1–5). Keep the terminal running while reviewing; press Ctrl+C in that terminal to stop the local server. The dashboard does not contact an external service.

When you want to merge the annotations, run:

\`\`\`powershell
py .\replay_pipeline\apply_reviews.py
py .\replay_pipeline\validate_dataset.py --input .\data\datasets\decisions_reviewed.jsonl
py .\replay_pipeline\create_review_queue.py --input .\data\datasets\decisions_reviewed.jsonl
\`\`\`

The merge writes a separate \`decisions_reviewed.jsonl\`; the original \`decisions.jsonl\` is not overwritten. The CSV queue will then include any completed quality, confidence and rationale values. The dashboard also has an export button to create a portable JSON backup of annotations.

Use one of these labels:
- \`strong\`
- \`acceptable\`
- \`risky\`
- \`poor\`
- \`situation_dependent\`

Judge the decision using the information available at that point. Consider the matchup, board state, likely alternatives, speed order, damage/KO pressure, defensive options and uncertainty. Leave uncertain examples unreviewed rather than guessing. A winner does not prove that every action was good, and a losing player can make strong decisions.

## Run checks and rebuild the dataset (PowerShell)

\`\`\`powershell
py -m unittest discover -s .\replay_pipeline -p "test_*.py" -v
py -m py_compile (Get-ChildItem .\replay_pipeline\*.py | ForEach-Object FullName)
py .\replay_pipeline\extract_decisions.py
py .\replay_pipeline\validate_dataset.py
py .\replay_pipeline\create_review_queue.py
\`\`\`

The extractor replaces the dataset by default. Use \`--append\` only when intentionally adding to an existing dataset; duplicate IDs will be flagged by validation.

Collection defaults: both Champions Reg M-C format IDs, ladder rating at least 1400, up to 4 search pages per format, 500 ladder downloads maximum, 0.8 seconds between replay downloads. Example:

\`\`\`powershell
py .\replay_pipeline\collect_replays.py --min-rating 1600 --max-pages 2 --max-replays 150
\`\`\`

Use \`--skip-tournaments\` or \`--skip-ladder\` to collect only one source.

## Tournament manifest
Add one row per public replay to \`replay_pipeline/tournament_manifest.csv\`. Record replay ID, exact event name, event stage, event level, whether player identities were verified, source name and notes. Top-cut rows may receive higher source weights, but that is not proof every move was correct.

## Known limitations
1. Replays record what players did, not whether it was optimal.
2. Hidden items, moves, spreads and intentions are never guessed.
3. Protocol markers do not always identify the move that caused an effect; event-to-move causality is deliberately not inferred.
4. A single turn's event sequence is shared by both side examples to preserve timing.
5. Human review is the initial source of decision-quality labels; the pipeline does not train an automated strategic quality classifier.
6. Split train/validation/test data by replay and preferably event/player to prevent leakage between turns from the same battle.
