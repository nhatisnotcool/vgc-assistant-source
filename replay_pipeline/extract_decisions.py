#!/usr/bin/env python3
"""Extract turn-level VGC decisions, tactical observations, and opponent responses.

All move choices are recorded as observed behavior, never as expert labels.
Tactical events are chronological observations; they are not automatically
attributed to a specific move or treated as proof that a decision was optimal.
"""
from __future__ import annotations
import argparse, copy, json, re
from pathlib import Path

from weights import ladder_sample_weight, duration_sample_weight

def lines_of(log):
    if isinstance(log, list):
        return [str(x).rstrip("\r\n") for x in log]
    return str(log or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")

def ident_parts(ident):
    m = re.match(r"^(p[1-4])([a-d])?:\s*(.*)$", ident or "")
    if not m:
        return None, None, None
    return m.group(1), m.group(1) + (m.group(2) or ""), m.group(3)

def condition(raw):
    parts = (raw or "").strip().split()
    token = parts[0] if parts else ""
    m = re.match(r"^(\d+)(?:/(\d+))?$", token)
    cur = int(m.group(1)) if m else None
    maximum = int(m.group(2)) if m and m.group(2) else None
    pct = round(cur / maximum * 100, 2) if cur is not None and maximum else cur
    return {"raw": raw, "current": cur, "maximum": maximum, "percent": pct,
            "status": parts[1] if len(parts) > 1 and parts[1] != "fnt" else None,
            "fainted": "fnt" in parts}

class Extractor:
    def __init__(self, replay):
        self.replay = replay
        self.meta = replay.get("_collection") or {}
        self.rid = str(replay.get("id") or self.meta.get("replay_id") or "unknown")
        self.turn = 0
        self.players = {}
        self.teams = {"p1": [], "p2": []}
        self.active = {}
        # A faint vacates its active slot. The next switch into that empty slot
        # is a replacement, not a second player-selected action.
        self.pending_replacements = {}
        self.weather = None
        self.terrain = None
        self.pseudo_weather = {}
        self.conditions = {"p1": {}, "p2": {}}
        self.winner = None
        self.ended = False
        self.start_state = None
        self.actions = {"p1": [], "p2": []}
        self.leads = {"p1": [], "p2": []}
        self.preview_state = None
        self.events = []
        self.timeline = []
        self.sequence = 0
        self.rows = []
        self.battle_turns = sum(1 for line in lines_of(replay.get("log", []))
                                if line.startswith("|turn|"))
        self.duration_weight = duration_sample_weight(self.battle_turns)
        if self.meta.get("source_type") == "high_rated_ladder":
            self.rating_weight = ladder_sample_weight(self.meta.get("rating"))
        else:
            try:
                self.rating_weight = float(self.meta.get("weight") or 1.0)
            except (TypeError, ValueError):
                self.rating_weight = 1.0

    def sample_weight(self):
        return round(self.rating_weight * self.duration_weight, 3)

    def find_mon(self, side, ident, details=None):
        _, _, nick = ident_parts(ident)
        roster = self.teams.setdefault(side, [])
        species = (details or "").split(",", 1)[0].strip() or nick or "Unknown"
        for mon in roster:
            if nick and mon.get("nickname") == nick:
                return mon
            if species and mon.get("species") == species and not mon.get("nickname"):
                if nick:
                    mon["nickname"] = nick
                if details:
                    mon["details"] = details
                return mon
        mon = {"species": species, "nickname": nick, "details": details,
               "condition": None, "status": None, "item": None, "ability": None,
               "moves_seen": [], "boosts": {}, "fainted": False, "active": False,
               "mega": False, "terastallized": False, "tera_type": None}
        roster.append(mon)
        return mon

    def snapshot(self):
        return copy.deepcopy({
            "turn": self.turn, "format": self.replay.get("formatid") or self.replay.get("format"),
            "players": dict(self.players),
            "teams": {s: [dict(m) for m in mons] for s, mons in self.teams.items()},
            "active": {p: dict(m) for p, m in self.active.items()},
            "weather": self.weather, "terrain": self.terrain,
            "pseudo_weather": dict(self.pseudo_weather),
            "side_conditions": {s: dict(v) for s, v in self.conditions.items()},
        })

    def event(self, kind, **data):
        self.sequence += 1
        item = {"sequence": self.sequence, "kind": kind, "turn": self.turn, **data}
        self.events.append(item)
        self.timeline.append({"sequence": self.sequence, "record_type": "event", **item})

    def add(self, side, action):
        if side not in ("p1", "p2"):
            return
        self.sequence += 1
        item = {**action, "sequence": self.sequence}
        self.actions[side].append(item)
        self.timeline.append({"sequence": self.sequence, "record_type": "action",
                              "side": side, **item})

    def tactical_summary(self):
        categories = {
            "hp_changes": {"hp_update"},
            "faints": {"faint"},
            "status_changes": {"status_change"},
            "stat_changes": {"stat_change"},
            "field_changes": {"weather_change", "terrain_change", "field_effect", "side_condition"},
            "reveals": {"item_reveal", "ability_reveal"},
            "mechanics": {"tera", "mega"},
            "switches": {"switch", "replacement_entry", "lead_deployment"},
            "battle_markers": {"battle_marker"},
        }
        return {name: [e for e in self.events if e["kind"] in kinds]
                for name, kinds in categories.items()}

    def flush(self):
        if not self.turn or self.start_state is None:
            return
        winning_side = next((s for s, n in self.players.items()
                             if self.winner and n.lower() == self.winner.lower()), None)
        summary = self.tactical_summary()
        for side in ("p1", "p2"):
            if not self.actions[side]:
                continue
            opponent = "p2" if side == "p1" else "p1"
            self.rows.append({
                "example_id": f"{self.rid}:t{self.turn}:{side}",
                "replay_id": self.rid, "turn": self.turn, "acting_side": side,
                "state": self.start_state, "actions": self.actions[side],
                "opponent_actions": self.actions[opponent],
                "turn_timeline": self.timeline,
                "events_during_turn": self.events,
                "tactical_summary": summary,
                "outcome": {"winner": self.winner, "winning_side": winning_side,
                            "won": side == winning_side if winning_side else None,
                            "battle_ended": self.ended},
                "source": self.meta, "battle_turns": self.battle_turns,
                "rating_weight": self.rating_weight,
                "duration_weight": self.duration_weight,
                "sample_weight": self.sample_weight(),
                "decision_review": {"status": "unreviewed", "quality": None,
                                    "confidence": None, "rationale": None},
                "label_quality": "observed_action_not_expert_annotation",
            })
        self.actions = {"p1": [], "p2": []}
        self.events = []
        self.timeline = []
        self.sequence = 0

    def parse(self):
        for raw in lines_of(self.replay.get("log", [])):
            if not raw.startswith("|"):
                continue
            parts = raw.split("|")
            if len(parts) < 2:
                continue
            cmd, a = parts[1], parts[2:]
            if cmd == "teampreview":
                self.preview_state = self.snapshot()
            elif cmd == "turn":
                self.flush()
                try:
                    next_turn = int(a[0])
                except (IndexError, ValueError):
                    next_turn = self.turn + 1
                if next_turn == 1:
                    # Lead deployment events belong to team preview, not turn one.
                    self.events = []
                    self.timeline = []
                    self.sequence = 0
                self.turn = next_turn
                if self.turn == 1 and self.preview_state is None:
                    self.preview_state = self.snapshot()
                self.start_state = self.snapshot()
            elif cmd == "player" and len(a) >= 2:
                self.players[a[0]] = a[1]
            elif cmd == "tier" and a:
                self.replay["format"] = self.replay.get("format") or a[0]
            elif cmd == "poke" and len(a) >= 2:
                self.find_mon(a[0], "", a[1])
            elif cmd in ("switch", "drag") and len(a) >= 3:
                side, pos, nick = ident_parts(a[0])
                if not side:
                    continue
                prev = self.active.get(pos)
                pending = self.pending_replacements.pop(pos, None)
                mon = self.find_mon(side, a[0], a[1])
                mon["condition"] = condition(a[2])
                mon["status"] = mon["condition"]["status"]
                mon["active"] = True
                mon["fainted"] = mon["condition"]["fainted"]
                if prev:
                    prev["active"] = False
                self.active[pos] = mon
                if self.turn == 0 and prev is None and cmd == "switch":
                    self.leads[side].append({"type": "lead_deployment", "position": pos,
                                             "pokemon": mon.get("species"), "nickname": nick})
                    self.event("lead_deployment", side=side, position=pos,
                               species=mon.get("species"))
                elif self.turn:
                    # Only a switch replacing a still-active Pokémon is a
                    # voluntary switch action. Faint replacements and protocol
                    # drags are consequences/events, not selected actions.
                    is_replacement = cmd == "drag" or prev is None
                    if is_replacement:
                        reason = "drag" if cmd == "drag" else (
                            "faint" if pending else "unknown_empty_slot")
                        outgoing = (pending or {}).get("species") or (
                            prev.get("species") if prev else None)
                        self.event("replacement_entry", side=side, position=pos,
                                   outgoing_species=outgoing,
                                   incoming_species=mon.get("species"),
                                   reason=reason, forced=cmd == "drag")
                    else:
                        self.add(side, {"type": "switch", "position": pos,
                                        "from_species": prev.get("species"),
                                        "to_species": mon.get("species"), "nickname": nick,
                                        "forced": False, "protocol_event": cmd})
                        self.event("switch", side=side, position=pos,
                                   from_species=prev.get("species"),
                                   species=mon.get("species"), forced=False)
            elif cmd == "move" and len(a) >= 2:
                side, pos, nick = ident_parts(a[0])
                if not side:
                    continue
                mon = self.find_mon(side, a[0])
                move = a[1]
                if move not in mon["moves_seen"]:
                    mon["moves_seen"].append(move)
                self.add(side, {"type": "move", "position": pos, "pokemon": mon.get("species"),
                                "nickname": nick, "move": move,
                                "target": a[2] if len(a) > 2 and a[2] else None})
            elif cmd == "cant" and len(a) >= 2:
                side, pos, nick = ident_parts(a[0])
                self.add(side, {"type": "failed_action", "position": pos, "nickname": nick,
                                "reason": a[1], "move": a[2] if len(a) > 2 else None})
            elif cmd in ("-damage", "-heal") and len(a) >= 2:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    before = mon.get("condition")
                    after = condition(a[1])
                    mon["condition"] = after
                    if cmd == "-damage":
                        mon["status"] = after["status"] or mon.get("status")
                    self.event("hp_update", side=side, position=pos, species=mon.get("species"),
                               change="damage" if cmd == "-damage" else "heal",
                               before=before, after=after,
                               percent_delta=(round(after["percent"] - before["percent"], 2)
                                              if before and before.get("percent") is not None and after.get("percent") is not None
                                              else None))
            elif cmd in ("-status", "-curestatus") and a:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    old = mon.get("status")
                    new = a[1] if cmd == "-status" and len(a) > 1 else None
                    mon["status"] = new
                    self.event("status_change", side=side, position=pos,
                               species=mon.get("species"), before=old, after=new)
            elif cmd in ("-boost", "-unboost", "-setboost") and len(a) >= 3:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    stat = a[1]
                    try:
                        value = int(a[2])
                    except ValueError:
                        value = 0
                    old = mon["boosts"].get(stat, 0)
                    new = max(-6, min(6, old + value if cmd == "-boost" else
                                      old - value if cmd == "-unboost" else value))
                    mon["boosts"][stat] = new
                    self.event("stat_change", side=side, position=pos,
                               species=mon.get("species"), stat=stat, before=old, after=new,
                               protocol_command=cmd)
            elif cmd in ("-clearboost", "-clearallboost") and a:
                targets = list(self.active.items()) if cmd == "-clearallboost" else []
                if cmd != "-clearallboost":
                    side, pos, _ = ident_parts(a[0])
                    if side:
                        targets = [(pos, self.find_mon(side, a[0]))]
                for pos, mon in targets:
                    before = dict(mon.get("boosts", {}))
                    mon["boosts"] = {}
                    self.event("stat_change", position=pos, species=mon.get("species"),
                               before=before, after={}, protocol_command=cmd)
            elif cmd in ("-item", "-enditem") and len(a) >= 2:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    old = mon.get("item")
                    mon["item"] = None if cmd == "-enditem" else a[1]
                    mon["item_revealed"] = True
                    self.event("item_reveal", side=side, position=pos, species=mon.get("species"),
                               item=mon["item"], previous_item=old, event=cmd)
            elif cmd == "-ability" and len(a) >= 2:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    mon["ability"] = a[1]
                    self.event("ability_reveal", side=side, position=pos,
                               species=mon.get("species"), ability=a[1])
            elif cmd == "-mega" and a:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    mon["mega"] = True
                    self.event("mega", side=side, position=pos, species=mon.get("species"))
            elif cmd == "-terastallize" and len(a) >= 2:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    mon["terastallized"] = True
                    mon["tera_type"] = a[1]
                    self.event("tera", side=side, position=pos,
                               species=mon.get("species"), tera_type=a[1])
            elif cmd == "-weather" and a:
                old = self.weather
                if a[0].lower() == "none":
                    self.weather = None
                elif not any(x.startswith("[upkeep]") for x in a[1:]):
                    self.weather = {"id": a[0], "set_turn": self.turn}
                if old != self.weather:
                    self.event("weather_change", before=old, after=self.weather)
            elif cmd == "-fieldstart" and a:
                effect = a[0].replace("move: ", "")
                if "terrain" in effect.lower():
                    self.terrain = {"id": effect, "set_turn": self.turn}
                    self.event("terrain_change", after=self.terrain)
                else:
                    self.pseudo_weather[effect] = {"set_turn": self.turn}
                    self.event("field_effect", effect=effect, active=True)
            elif cmd == "-fieldend" and a:
                effect = a[0].replace("move: ", "")
                if "terrain" in effect.lower():
                    old = self.terrain
                    self.terrain = None
                    self.event("terrain_change", before=old, after=None)
                else:
                    existed = self.pseudo_weather.pop(effect, None)
                    self.event("field_effect", effect=effect, active=False, previous=existed)
            elif cmd == "-sidestart" and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side:
                    effect = a[1].replace("move: ", "")
                    self.conditions[side][effect] = {"set_turn": self.turn}
                    self.event("side_condition", side=side, effect=effect, active=True)
            elif cmd == "-sideend" and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side:
                    effect = a[1].replace("move: ", "")
                    old = self.conditions[side].pop(effect, None)
                    self.event("side_condition", side=side, effect=effect, active=False, previous=old)
            elif cmd == "faint" and a:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    mon["fainted"] = True
                    mon["active"] = False
                    if pos:
                        self.active.pop(pos, None)
                        self.pending_replacements[pos] = {
                            "side": side, "species": mon.get("species"),
                            "nickname": mon.get("nickname")
                        }
                    self.event("faint", side=side, position=pos, species=mon.get("species"))
            elif cmd in ("-miss", "-immune", "-fail", "-supereffective", "-resisted",
                         "-crit", "-activate", "-start", "-end", "-singleturn",
                         "-singlemove", "-hitcount"):
                self.event("battle_marker", protocol_command=cmd, details=a)
            elif cmd == "win" and a:
                self.winner = a[0]
                self.ended = True
            elif cmd == "tie":
                self.ended = True
        self.flush()
        if self.preview_state is not None:
            for side in ("p1", "p2"):
                if self.leads[side]:
                    opponent = "p2" if side == "p1" else "p1"
                    self.rows.append({
                        "example_id": f"{self.rid}:preview:{side}",
                        "replay_id": self.rid, "turn": 0, "acting_side": side,
                        "state": self.preview_state, "actions": self.leads[side],
                        "opponent_actions": self.leads[opponent],
                        "turn_timeline": [], "events_during_turn": [],
                        "tactical_summary": {k: [] for k in (
                            "hp_changes", "faints", "status_changes", "stat_changes",
                            "field_changes", "reveals", "mechanics", "switches",
                            "battle_markers")},
                        "outcome": {"winner": self.winner, "winning_side": None,
                                    "won": None, "battle_ended": self.ended},
                        "source": self.meta, "battle_turns": self.battle_turns,
                        "rating_weight": self.rating_weight,
                        "duration_weight": self.duration_weight,
                        "sample_weight": self.sample_weight(),
                        "decision_review": {"status": "unreviewed", "quality": None,
                                            "confidence": None, "rationale": None},
                        "label_quality": "observed_lead_not_expert_annotation",
                    })
        winning_side = next((s for s, n in self.players.items()
                             if self.winner and n.lower() == self.winner.lower()), None)
        for row in self.rows:
            row["outcome"] = {
                "winner": self.winner, "winning_side": winning_side,
                "won": row["acting_side"] == winning_side if winning_side else None,
                "battle_ended": self.ended,
            }
        return self.rows

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--raw-dir", type=Path, default=Path("data/raw-replays"))
    p.add_argument("--out", type=Path, default=Path("data/datasets/decisions.jsonl"))
    p.add_argument("--format-contains", default="gen9championsvgc2026regmc")
    p.add_argument("--append", action="store_true",
                   help="append instead of replacing the output dataset")
    args = p.parse_args()
    files = sorted(args.raw_dir.glob("*.json"))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    written = invalid = 0
    mode = "a" if args.append else "w"
    with args.out.open(mode, encoding="utf-8") as out:
        for path in files:
            try:
                replay = json.loads(path.read_text(encoding="utf-8"))
                fmt = str(replay.get("formatid") or replay.get("format") or "")
                normalized_fmt = re.sub(r"[^a-z0-9]", "", fmt.lower())
                if args.format_contains and args.format_contains.lower() not in normalized_fmt:
                    continue
                rows = Extractor(replay).parse()
                for row in rows:
                    out.write(json.dumps(row, ensure_ascii=False) + "\n")
                    written += 1
            except (OSError, ValueError, TypeError, KeyError) as exc:
                invalid += 1
                print(f"[extract] skipped {path.name}: {exc}")
    print(f"Extracted {written} side-turn examples from {len(files)} replay files; {invalid} invalid.")
    print(f"Dataset: {args.out.resolve()}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
