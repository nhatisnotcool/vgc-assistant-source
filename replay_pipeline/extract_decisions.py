#!/usr/bin/env python3
"""Extract turn-level, per-side decisions from public Showdown replay JSON.

States are snapshots at turn start. Actions are observed protocol actions, not
claims about optimal play. Hidden information is never guessed.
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

def replay_sample_weight(meta, turns):
    if meta.get("source_type") == "high_rated_ladder":
        base = ladder_sample_weight(meta.get("rating"))
    else:
        try:
            base = float(meta.get("weight") or 1.0)
        except (TypeError, ValueError):
            base = 1.0
    duration = duration_sample_weight(turns)
    return round(base * duration, 3)

class Extractor:
    def __init__(self, replay):
        self.replay = replay
        self.meta = replay.get("_collection") or {}
        self.rid = str(replay.get("id") or self.meta.get("replay_id") or "unknown")
        self.turn = 0
        self.players = {}
        self.teams = {"p1": [], "p2": []}
        self.active = {}
        self.weather = None
        self.terrain = None
        self.pseudo = {}
        self.conditions = {"p1": {}, "p2": {}}
        self.winner = None
        self.ended = False
        self.start_state = None
        self.actions = {"p1": [], "p2": []}
        self.leads = {"p1": [], "p2": []}
        self.preview_state = None
        self.events = []
        self.rows = []
        self.battle_turns = sum(
            1 for line in lines_of(replay.get("log", []))
            if line.startswith("|turn|")
        )
        self.duration_weight = duration_sample_weight(self.battle_turns)
        self.rating_weight = (ladder_sample_weight(self.meta.get("rating"))
                              if self.meta.get("source_type") == "high_rated_ladder"
                              else float(self.meta.get("weight") or 1.0))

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
            "pseudo_weather": dict(self.pseudo),
            "side_conditions": {s: dict(v) for s, v in self.conditions.items()},
        })

    def event(self, kind, **data):
        self.events.append({"kind": kind, "turn": self.turn, **data})

    def add(self, side, action):
        if side in ("p1", "p2"):
            self.actions[side].append(action)

    def flush(self):
        if not self.turn or self.start_state is None:
            return
        winning_side = next((s for s, n in self.players.items()
                             if self.winner and n.lower() == self.winner.lower()), None)
        for side in ("p1", "p2"):
            if not self.actions[side]:
                continue
            self.rows.append({
                "example_id": f"{self.rid}:t{self.turn}:{side}",
                "replay_id": self.rid, "turn": self.turn, "acting_side": side,
                "state": self.start_state, "actions": self.actions[side],
                "events_during_turn": self.events,
                "outcome": {"winner": self.winner, "winning_side": winning_side,
                            "won": side == winning_side if winning_side else None,
                            "battle_ended": self.ended},
                "source": self.meta, "battle_turns": self.battle_turns,
                "rating_weight": self.rating_weight,
                "duration_weight": self.duration_weight,
                "sample_weight": self.sample_weight(),
                "label_quality": "observed_action_not_expert_annotation",
            })
        self.actions = {"p1": [], "p2": []}
        self.events = []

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
                try: self.turn = int(a[0])
                except (IndexError, ValueError): self.turn += 1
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
                if not side: continue
                prev = self.active.get(pos)
                mon = self.find_mon(side, a[0], a[1])
                mon["condition"] = condition(a[2])
                mon["status"] = mon["condition"]["status"]
                mon["active"] = True
                mon["fainted"] = mon["condition"]["fainted"]
                if prev: prev["active"] = False
                self.active[pos] = mon
                if self.turn == 0 and prev is None and cmd == "switch":
                    self.leads[side].append({"type": "lead_deployment", "position": pos,
                                             "pokemon": mon.get("species"), "nickname": nick})
                elif self.turn:
                    self.add(side, {"type": "switch", "position": pos,
                                    "from_species": prev.get("species") if prev else None,
                                    "to_species": mon.get("species"), "nickname": nick,
                                    "forced": cmd == "drag", "protocol_event": cmd})
                self.event("switch", side=side, position=pos, species=mon.get("species"))
            elif cmd == "move" and len(a) >= 2:
                side, pos, nick = ident_parts(a[0])
                if not side: continue
                mon = self.find_mon(side, a[0])
                move = a[1]
                if move not in mon["moves_seen"]: mon["moves_seen"].append(move)
                action = {"type": "move", "position": pos, "pokemon": mon.get("species"),
                          "nickname": nick, "move": move, "target": a[2] if len(a) > 2 and a[2] else None}
                self.add(side, action)
                self.event("move", side=side, **action)
            elif cmd == "cant" and len(a) >= 2:
                side, pos, nick = ident_parts(a[0])
                self.add(side, {"type": "failed_action", "position": pos, "nickname": nick,
                                "reason": a[1], "move": a[2] if len(a) > 2 else None})
            elif cmd in ("-damage", "-heal") and len(a) >= 2:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0])
                    mon["condition"] = condition(a[1])
                    if cmd == "-damage":
                        mon["status"] = mon["condition"]["status"] or mon.get("status")
                    self.event("hp_update", side=side, position=pos, species=mon.get("species"),
                               condition=mon["condition"], event=cmd)
            elif cmd in ("-status", "-curestatus") and a:
                side, _, _ = ident_parts(a[0])
                if side:
                    self.find_mon(side, a[0])["status"] = a[1] if cmd == "-status" and len(a) > 1 else None
            elif cmd in ("-boost", "-unboost", "-setboost") and len(a) >= 3:
                side, _, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0]); stat = a[1]
                    try: value = int(a[2])
                    except ValueError: value = 0
                    old = mon["boosts"].get(stat, 0)
                    mon["boosts"][stat] = max(-6, min(6, old + value if cmd == "-boost" else old - value if cmd == "-unboost" else value))
            elif cmd in ("-clearboost", "-clearallboost") and a:
                if cmd == "-clearallboost":
                    for mon in self.active.values(): mon["boosts"] = {}
                else:
                    side, _, _ = ident_parts(a[0])
                    if side: self.find_mon(side, a[0])["boosts"] = {}
            elif cmd in ("-item", "-enditem") and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0]); mon["item"] = None if cmd == "-enditem" else a[1]
                    mon["item_revealed"] = True
            elif cmd == "-ability" and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side: self.find_mon(side, a[0])["ability"] = a[1]
            elif cmd == "-mega" and a:
                side, _, _ = ident_parts(a[0])
                if side: self.find_mon(side, a[0])["mega"] = True
            elif cmd == "-terastallize" and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0]); mon["terastallized"] = True; mon["tera_type"] = a[1]
            elif cmd == "-weather" and a:
                if a[0].lower() == "none": self.weather = None
                elif not any(x.startswith("[upkeep]") for x in a[1:]):
                    self.weather = {"id": a[0], "set_turn": self.turn}
            elif cmd == "-fieldstart" and a:
                effect = a[0].replace("move: ", "")
                if "terrain" in effect.lower(): self.terrain = {"id": effect, "set_turn": self.turn}
                else: self.pseudo[effect] = {"set_turn": self.turn}
            elif cmd == "-fieldend" and a:
                effect = a[0].replace("move: ", "")
                if "terrain" in effect.lower(): self.terrain = None
                else: self.pseudo.pop(effect, None)
            elif cmd == "-sidestart" and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side: self.conditions[side][a[1].replace("move: ", "")] = {"set_turn": self.turn}
            elif cmd == "-sideend" and len(a) >= 2:
                side, _, _ = ident_parts(a[0])
                if side: self.conditions[side].pop(a[1].replace("move: ", ""), None)
            elif cmd == "faint" and a:
                side, pos, _ = ident_parts(a[0])
                if side:
                    mon = self.find_mon(side, a[0]); mon["fainted"] = True; mon["active"] = False
                    if pos: self.active.pop(pos, None)
            elif cmd == "win" and a:
                self.winner = a[0]; self.ended = True
            elif cmd == "tie":
                self.ended = True
        self.flush()
        if self.preview_state is not None:
            for side in ("p1", "p2"):
                if self.leads[side]:
                    self.rows.append({
                        "example_id": f"{self.rid}:preview:{side}",
                        "replay_id": self.rid, "turn": 0, "acting_side": side,
                        "state": self.preview_state, "actions": self.leads[side],
                        "events_during_turn": [],
                        "outcome": {"winner": self.winner, "winning_side": None,
                                    "won": None, "battle_ended": self.ended},
                        "source": self.meta, "battle_turns": self.battle_turns,
                        "rating_weight": self.rating_weight,
                        "duration_weight": self.duration_weight,
                        "sample_weight": self.sample_weight(),
                        "label_quality": "observed_lead_not_expert_annotation",
                    })
        winning_side = next((s for s, n in self.players.items()
                             if self.winner and n.lower() == self.winner.lower()), None)
        for row in self.rows:
            row["outcome"] = {
                "winner": self.winner,
                "winning_side": winning_side,
                "won": row["acting_side"] == winning_side if winning_side else None,
                "battle_ended": self.ended,
            }
        return self.rows

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--raw-dir", type=Path, default=Path("data/raw-replays"))
    p.add_argument("--out", type=Path, default=Path("data/datasets/decisions.jsonl"))
    p.add_argument("--format-contains", default="gen9championsvgc2026regmc")
    args = p.parse_args()
    files = sorted(args.raw_dir.glob("*.json"))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    written = invalid = 0
    for path in files:
        try:
            replay = json.loads(path.read_text(encoding="utf-8"))
            fmt = str(replay.get("formatid") or replay.get("format") or "")
            normalized_fmt = re.sub(r"[^a-z0-9]", "", fmt.lower())
            if args.format_contains and args.format_contains.lower() not in normalized_fmt:
                continue
            rows = Extractor(replay).parse()
            with args.out.open("a", encoding="utf-8") as out:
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
