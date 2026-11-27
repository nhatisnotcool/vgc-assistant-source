// ==UserScript==
// @name         Showdown VGC Assistant
// @namespace    local.sdai
// @version      1.2.0-dev
// @description  Private Champions VGC assistant: team analysis, speed uncertainty, move-by-move tactics, switching and damage calculations.
// @match        https://play.pokemonshowdown.com/*
// @match        https://*.pokemonshowdown.com/*
// @match        https://*.psim.us/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// ==/UserScript==

(function () {
  'use strict';

  const DEBUG = false; // true = log every raw protocol chunk to the console

  const stats = { sockets: 0, frames: 0, domRoots: 0, domLines: 0 };
  let calcStatus = 'loading';
  let usageStatus = 'idle';
  let usageFormatId = '';
  let usageMonth = '';
  let usageDb = {};
  const battles = {};
  let lastRoom = null;
  let myName = '';
  const domFeed = { roots: 0, lines: [], teams: [], signature: '' };
  const domEventKeys = new Set();

  const TEAM_PASTE_KEY = 'sdai.my-team-paste.v1';
  const TEAM_MODE_KEY = 'sdai.team-mode.v1';
  let teamPasteText = '';
  let teamMode = 'auto'; // 'auto' | 'champions' | 'standard'
  let teamPasteSets = [];
  let teamPasteInferredMode = 'champions';
  let teamPasteStatus = 'Paste your 6 Showdown sets so the assistant knows what you outspeed, tank, and KO.';
  let teamPasteError = '';

  // Optional Move-By-Move what-if simulation toggles (resets on turn change)
  const simState = {
    helpingHand: false,
    crit: false,
    teraPreview: false,
    turnKey: '',
  };

  // Track collapsible <details> keys so background updates keep user toggles intact
  const openDetails = new Set(['ohko-yours', 'ohko-danger', 'dmg-off', 'dmg-inc']);

  // ---------- helpers ----------
  const toId = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pretty = (s) => String(s || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
  const moveLabel = (move) => typeof move === 'string' ? move : move && (move.move || move.name || move.id || move.moveName) || '';
  const moveLabels = (moves) => (moves || []).map(moveLabel).filter(Boolean);
  const sideOfPos = (pos) => (String(pos).match(/^(p[1-4])/) || [])[1] || '';
  const battleRouteOpen = () => /\/battle-/.test(window.location.pathname);

  function stripGenderMarker(name) {
    return String(name || '').replace(/\s+\((M|F)\)\s*$/i, '').trim();
  }

  function parseIdent(ident) {
    // "p2a: Charizard" -> { side:'p2', pos:'p2a', nick:'Charizard' }
    const m = /^(p[1-4])([a-d])?: (.*)$/.exec(ident || '');
    if (!m) return null;
    return { side: m[1], pos: m[1] + (m[2] || ''), nick: m[3] };
  }

  function parseDetails(details) {
    // "Charizard-Mega-Y, L50, M"
    const p = String(details).split(',').map((s) => s.trim());
    const out = { species: p[0], level: null, gender: null, shiny: false };
    for (const x of p.slice(1)) {
      if (/^L\d+$/.test(x)) out.level = +x.slice(1);
      else if (x === 'M' || x === 'F') out.gender = x;
      else if (x === 'shiny') out.shiny = true;
    }
    return out;
  }

  function parseVisiblePokemonName(value) {
    const cleaned = stripGenderMarker(value);
    const nickname = /^(.*?)\s*\(([^()]+)\)$/.exec(cleaned);
    if (nickname && nickname[1].trim()) return { nick: nickname[1].trim(), species: nickname[2].trim() };
    return { nick: '', species: cleaned };
  }

  function sameSpecies(a, b) {
    const strip = (s) => String(s || '').replace(/-\*$/, '');
    a = strip(a);
    b = strip(b);
    return a === b || a.startsWith(b + '-') || b.startsWith(a + '-');
  }

  function parseHp(cond) {
    // "59/100", "152/175 par", "0 fnt"
    const parts = String(cond).trim().split(/\s+/);
    const status = parts[1] && parts[1] !== 'fnt' ? parts[1] : null;
    const m = /^(\d+)(?:\/(\d+))?$/.exec(parts[0]);
    if (!m) return { pct: null, cur: null, max: null, status };
    const cur = +m[1];
    const max = m[2] ? +m[2] : null;
    return { pct: max ? Math.round((cur / max) * 1000) / 10 : cur, cur, max, status };
  }

  function parseTags(args) {
    const tags = {};
    for (const a of args) {
      const m = /^\[(\w+)\]\s?(.*)$/.exec(a);
      if (m) tags[m[1]] = m[2] || true;
    }
    return tags;
  }

  function spToEvMap(sp) {
    if (!sp) return { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
    const keys = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
    const out = {};
    let total = 0;
    for (const k of keys) {
      const val = Number(sp[k] || 0);
      let ev = 0;
      if (val >= 32) ev = 252;
      else if (val > 0) ev = Math.min(252, Math.max(4, Math.round((val * 252 / 32) / 4) * 4));
      out[k] = ev;
      total += ev;
    }
    while (total > 508) {
      const largest = keys.reduce((a, b) => (out[a] >= out[b] ? a : b));
      if (out[largest] <= 0) break;
      const drop = Math.min(4, total - 508);
      out[largest] -= drop;
      total -= drop;
    }
    return out;
  }

  // ---------- state ----------
  function newSide() {
    return { roster: [], conditions: {}, megaUsed: false, teraUsed: false };
  }

  function newBattle(room) {
    const fmt = (String(room).match(/^battle-([a-z0-9]+)-/) || [])[1] || '';
    return {
      room,
      formatId: fmt,
      format: '',
      gen: 0,
      gametype: '',
      teamSize: { p1: 6, p2: 6 },
      rules: [],
      phase: 'init', // init | preview | battle | ended
      turn: 0,
      me: null, // 'p1' or 'p2'
      players: { p1: '', p2: '' },
      sides: { p1: newSide(), p2: newSide() },
      active: {}, // { p1a: mon, p1b: mon, p2a: mon, p2b: mon }
      field: { weather: null, terrain: null, pseudo: {} },
      turnMoves: [],
      recentMoves: [],
      recentEvents: [],
      request: null,
      myTeam: [],
      winner: null,
    };
  }

  function newMon(details) {
    const d = parseDetails(details);
    return {
      species: d.species,
      level: d.level || null,
      nick: null,
      hp: 100,
      cur: null,
      max: null,
      status: null,
      item: null,
      itemGone: false,
      ability: null,
      moves: [],
      boosts: {},
      teraType: null,
      terastallized: false,
      paradoxBoost: null,
      flashFire: false,
      slowStart: false,
      protectedLastTurn: false,
      protectedThisTurn: false,
      active: false,
      brought: false,
      fainted: false,
      mega: false,
      enteredTurn: 0,
      firstActiveTurn: 0,
      actedThisTurn: false,
      actedSinceEntry: false,
    };
  }

  function findMon(b, sideId, nick, details) {
    const roster = b.sides[sideId].roster;
    const d = details ? parseDetails(details) : null;
    let m =
      roster.find((x) => x.nick && x.nick === nick) ||
      (d && roster.find((x) => !x.nick && sameSpecies(x.species, d.species))) ||
      (d && roster.find((x) => sameSpecies(x.species, d.species)));
    if (!m) {
      m = newMon(details || nick);
      roster.push(m);
    }
    m.nick = nick;
    return m;
  }

  function monFromIdent(b, ident) {
    const id = parseIdent(ident);
    if (!id) return null;
    if (b.active[id.pos] && b.active[id.pos].nick === id.nick) return b.active[id.pos];
    return findMon(b, id.side, id.nick, null);
  }

  function mergeMyTeam(b) {
    if (!b.me) return;
    for (const p of b.myTeam) {
      const id = parseIdent(p.ident);
      if (!id) continue;
      const m = findMon(b, b.me, id.nick, p.details);
      const d = parseDetails(p.details);
      if (d.level) m.level = d.level;
      m.stats = p.stats || m.stats;
      if (p.item) m.item = p.item;
      if (p.ability || p.baseAbility) m.ability = p.ability || p.baseAbility;
      if (p.teraType) m.teraType = p.teraType;
      if (p.terastallized) {
        m.terastallized = true;
        m.teraType = p.terastallized;
      }
      for (const mv of p.moves || []) addMove(m, mv);
    }
  }

  function addMove(mon, name) {
    const label = moveLabel(name);
    if (label && !mon.moves.some((x) => toId(x) === toId(label))) mon.moves.push(label);
  }

  function pushBattleEvent(b, text, kind) {
    if (!b || !text) return;
    b.recentEvents.unshift({ text: String(text), kind: kind || 'info', turn: b.turn || 0 });
    if (b.recentEvents.length > 14) b.recentEvents.length = 14;
  }

  function applyFromTag(mon, tags) {
    if (!mon || !tags.from || tags.of) return;
    const m = /^(item|ability): (.+)$/.exec(tags.from);
    if (!m) return;
    if (m[1] === 'item') mon.item = m[2];
    else mon.ability = m[2];
  }

  const PROTECT_MOVES = new Set([
    'protect', 'detect', 'kingsshield', 'spikyshield', 'banefulbunker',
    'silktrap', 'burningbulwark', 'endure', 'obstruct',
  ]);

  // ---------- protocol handlers ----------
  const H = {
    player(b, a) {
      if (a[1]) b.players[a[0]] = a[1];
      const selfName = myName || pageUserName();
      if (!b.me && selfName && a[1] && toId(a[1]) === toId(selfName)) b.me = a[0];
    },
    gametype(b, a) { b.gametype = a[0]; },
    gen(b, a) { b.gen = Number(a[0]) || 0; },
    teamsize(b, a) {
      if (b.teamSize && a[0]) b.teamSize[a[0]] = Number(a[1]) || 6;
    },
    rule(b, a) {
      if (a[0] && !b.rules.includes(a[0])) b.rules.push(a[0]);
    },
    tier(b, a) {
      b.format = a[0] || '';
      if (!b.formatId && a[0]) b.formatId = toId(a[0]);
    },
    clearpoke(b) {
      b.sides.p1.roster = [];
      b.sides.p2.roster = [];
    },
    poke(b, a) {
      b.sides[a[0]].roster.push(newMon(a[1]));
    },
    teampreview(b) {
      b.phase = 'preview';
      activeTab = 'lead';
      mergeMyTeam(b);
      emit('preview', b);
    },
    start(b) {
      b.phase = 'battle';
      activeTab = 'moves';
      mergeMyTeam(b);
      if (b.formatId && usageFormatId !== b.formatId) loadUsage(b);
    },

    switch(b, a) {
      const id = parseIdent(a[0]);
      if (!id) return;
      const prev = b.active[id.pos];
      if (prev) {
        prev.active = false;
        prev.boosts = {};
        prev.paradoxBoost = null;
        prev.protectedLastTurn = false;
        prev.protectedThisTurn = false;
        prev.flashFire = false;
        prev.slowStart = false;
      }
      const m = findMon(b, id.side, id.nick, a[1]);
      const d = parseDetails(a[1]);
      m.species = d.species;
      if (d.level) m.level = d.level;
      const hp = parseHp(a[2] || '100/100');
      m.hp = hp.pct;
      m.cur = hp.cur;
      m.max = hp.max;
      m.status = hp.status;
      m.active = true;
      m.brought = true;
      m.enteredTurn = b.turn || 1;
      m.firstActiveTurn = b.turn ? b.turn + 1 : 1;
      m.actedThisTurn = false;
      m.actedSinceEntry = false;
      m.protectedLastTurn = false;
      m.protectedThisTurn = false;
      b.active[id.pos] = m;
      pushBattleEvent(b, (id.side === b.me ? 'You sent out ' : 'Opponent sent out ') + (m.nick || m.species) + '.', 'switch');
    },
    drag(b, a) {
      H.switch(b, a);
      pushBattleEvent(b, 'Forced switch: ' + (parseIdent(a[0])?.nick || parseDetails(a[1]).species) + '.', 'switch');
    },
    replace(b, a) {
      H.switch(b, a);
      pushBattleEvent(b, 'Illusion revealed: ' + (parseDetails(a[1]).species) + '.', 'info');
    },
    detailschange(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      const d = parseDetails(a[1]);
      m.species = d.species;
      if (d.level) m.level = d.level;
      if (/-Mega/.test(m.species)) {
        m.mega = true;
        const id = parseIdent(a[0]);
        if (id) b.sides[id.side].megaUsed = true;
      }
    },
    '-formechange'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m && a[1]) m.species = a[1];
    },
    '-mega'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      m.mega = true;
      if (a[2]) m.item = a[2];
      const id = parseIdent(a[0]);
      if (id) b.sides[id.side].megaUsed = true;
      pushBattleEvent(b, (m.nick || m.species) + ' Mega Evolved!', 'info');
    },
    '-primal'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      if (a[1]) m.item = a[1];
      pushBattleEvent(b, (m.nick || m.species) + ' Primal Reverted!', 'info');
    },
    '-terastallize'(b, a) {
      const m = monFromIdent(b, a[0]);
      const id = parseIdent(a[0]);
      if (!m || !id) return;
      m.teraType = a[1];
      m.terastallized = true;
      b.sides[id.side].teraUsed = true;
      pushBattleEvent(b, (m.nick || m.species) + ' Terastallized (' + a[1] + ').', 'info');
    },
    move(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      const id = parseIdent(a[0]);
      const tags = parseTags(a.slice(3));
      if (!tags.from || /lockedmove/.test(tags.from)) addMove(m, a[1]);
      m.actedThisTurn = true;
      m.actedSinceEntry = true;
      if (PROTECT_MOVES.has(toId(a[1])) && !tags.still) m.protectedThisTurn = true;
      const action = { pos: id.pos, side: id.side, mon: m.species, move: a[1], target: a[2] || null, turn: b.turn };
      b.turnMoves.push(action);
      b.recentMoves.unshift(action);
      if (b.recentMoves.length > 10) b.recentMoves.length = 10;
    },
    '-damage'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      const before = m.hp;
      const hp = parseHp(a[1]);
      m.hp = hp.pct;
      m.cur = hp.cur;
      m.max = hp.max;
      if (hp.status) m.status = hp.status;
      applyFromTag(m, parseTags(a.slice(2)));
      if (before != null && hp.pct != null && Math.round(before) !== Math.round(hp.pct)) {
        pushBattleEvent(b, (m.nick || m.species) + ' HP ' + Math.round(before) + '% → ' + Math.round(hp.pct) + '%.', hp.pct < before ? 'damage' : 'heal');
      }
    },
    '-heal'(b, a) {
      H['-damage'](b, a);
    },
    faint(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      m.fainted = true;
      m.active = false;
      m.hp = 0;
      const id = parseIdent(a[0]);
      if (id) delete b.active[id.pos];
      pushBattleEvent(b, (m.nick || m.species) + ' fainted.', 'faint');
    },
    '-status'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.status = a[1];
    },
    '-curestatus'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.status = null;
    },
    '-boost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.boosts[a[1]] = Math.max(-6, Math.min(6, (m.boosts[a[1]] || 0) + Number(a[2])));
    },
    '-unboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.boosts[a[1]] = Math.max(-6, Math.min(6, (m.boosts[a[1]] || 0) - Number(a[2])));
    },
    '-setboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.boosts[a[1]] = Math.max(-6, Math.min(6, Number(a[2]) || 0));
    },
    '-clearallboost'(b) {
      for (const m of Object.values(b.active)) m.boosts = {};
    },
    '-clearboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.boosts = {};
    },
    '-clearpositiveboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      for (const k of Object.keys(m.boosts)) if (m.boosts[k] > 0) delete m.boosts[k];
    },
    '-clearnegativeboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      for (const k of Object.keys(m.boosts)) if (m.boosts[k] < 0) delete m.boosts[k];
    },
    '-invertboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      for (const k of Object.keys(m.boosts)) m.boosts[k] = -m.boosts[k];
    },
    '-copyboost'(b, a) {
      const m = monFromIdent(b, a[0]);
      const src = monFromIdent(b, a[1]);
      if (m && src) m.boosts = Object.assign({}, src.boosts);
    },
    '-item'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) {
        m.item = a[1];
        m.itemGone = false;
      }
    },
    '-enditem'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) {
        m.item = a[1];
        m.itemGone = true;
      }
    },
    '-ability'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (m) m.ability = a[1];
    },
    '-activate'(b, a) {
      const tags = parseTags(a.slice(1));
      const m = monFromIdent(b, a[0]);
      if (m && /^ability: /.test(a[1] || '')) m.ability = a[1].replace(/^ability: /, '');
      if (tags.of && /^ability: /.test(tags.from || '')) {
        const src = monFromIdent(b, tags.of);
        if (src) src.ability = tags.from.replace('ability: ', '');
      }
    },
    '-start'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      const eff = toId(a[1]);
      const pMatch = /^(?:protosynthesis|quarkdrive)(atk|def|spa|spd|spe)$/.exec(eff);
      if (pMatch) {
        m.paradoxBoost = pMatch[1];
        m.ability = eff.startsWith('proto') ? 'Protosynthesis' : 'Quark Drive';
      } else if (eff === 'flashfire') m.flashFire = true;
      else if (eff === 'slowstart') m.slowStart = true;
    },
    '-end'(b, a) {
      const m = monFromIdent(b, a[0]);
      if (!m) return;
      const eff = toId(a[1]);
      if (eff.startsWith('protosynthesis') || eff.startsWith('quarkdrive')) m.paradoxBoost = null;
      else if (eff === 'flashfire') m.flashFire = false;
      else if (eff === 'slowstart') m.slowStart = false;
    },
    '-weather'(b, a) {
      const tags = parseTags(a.slice(1));
      if (tags.upkeep) return;
      const id = toId(a[0]);
      b.field.weather = id === 'none' ? null : { id, since: b.turn };
      const weatherLabels = { sunnyday: 'Sun', desolateland: 'Harsh Sun', raindance: 'Rain', primordialsea: 'Heavy Rain', sandstorm: 'Sand', hail: 'Hail', snowscape: 'Snow', deltastream: 'Strong Winds' };
      if (id !== 'none') pushBattleEvent(b, 'Weather is now ' + (weatherLabels[id] || pretty(id)) + '.', 'field');
      else pushBattleEvent(b, 'Weather ended.', 'field');
      if (tags.of && /^ability: /.test(tags.from || '')) {
        const m = monFromIdent(b, tags.of);
        if (m) m.ability = tags.from.replace('ability: ', '');
      }
    },
    '-fieldstart'(b, a) {
      const id = toId(String(a[0]).replace(/^move: /, ''));
      if (/terrain$/.test(id)) b.field.terrain = { id, since: b.turn };
      else b.field.pseudo[id] = { since: b.turn };
    },
    '-fieldend'(b, a) {
      const id = toId(String(a[0]).replace(/^move: /, ''));
      if (/terrain$/.test(id)) b.field.terrain = null;
      else delete b.field.pseudo[id];
    },
    '-sidestart'(b, a) {
      const side = /^(p[1-4])/.exec(a[0]);
      if (side) b.sides[side[1]].conditions[toId(String(a[1]).replace(/^move: /, ''))] = { since: b.turn };
    },
    '-sideend'(b, a) {
      const side = /^(p[1-4])/.exec(a[0]);
      if (side) delete b.sides[side[1]].conditions[toId(String(a[1]).replace(/^move: /, ''))];
    },
    turn(b, a) {
      b.turn = Number(a[0]);
      b.turnMoves = [];
      for (const m of Object.values(b.active)) {
        m.protectedLastTurn = !!m.protectedThisTurn;
        m.protectedThisTurn = false;
        m.actedThisTurn = false;
      }
      emit('turn', b);
    },
    win(b, a) {
      b.phase = 'ended';
      b.winner = a[0];
      emit('end', b);
    },
    tie(b) {
      b.phase = 'ended';
      emit('end', b);
    },
    request(b, a) {
      let req;
      try {
        req = JSON.parse(a.join('|'));
      } catch (e) {
        return;
      }
      b.request = req;
      if (req.side) {
        b.me = req.side.id;
        b.myTeam = (req.side.pokemon || []).map((p) => ({
          ident: p.ident,
          details: p.details,
          condition: p.condition,
          active: p.active,
          stats: p.stats,
          moves: p.moves,
          item: p.item,
          ability: p.ability || p.baseAbility,
          teraType: p.teraType || null,
          terastallized: p.terastallized || null,
        }));
        mergeMyTeam(b);
      }
      emit('request', b);
    },
  };

  // ---------- parsing ----------
  function handleLine(room, line) {
    const parts = line.slice(1).split('|');
    const cmd = parts[0];
    const args = parts.slice(1);

    if (cmd === 'updateuser' && !room) {
      myName = (args[0] || '').replace(/^[ +%@*#&~]/, '').trim();
      return;
    }
    if (!room || room.indexOf('battle-') !== 0) return;

    let b = battles[room];
    if (!b) b = battles[room] = newBattle(room);
    if (!lastRoom || getVisibleRoomId() === room) lastRoom = room;
    if (H[cmd]) {
      try {
        H[cmd](b, args);
      } catch (e) {
        console.warn('[SDAI] handler failed for', cmd, args, e);
      }
      scheduleRender();
    }
  }

  function handleChunk(chunk) {
    if (DEBUG) console.log('[SDAI raw]', chunk);
    const lines = chunk.split('\n');
    let room = '';
    if (lines[0] && lines[0][0] === '>') room = lines.shift().slice(1);
    for (const line of lines) {
      if (line[0] === '|') handleLine(room, line);
    }
  }

  function onFrame(data) {
    if (typeof data !== 'string') return;
    stats.frames++;
    let chunks;
    if (data[0] === 'a' && data[1] === '[') {
      try {
        chunks = JSON.parse(data.slice(1));
      } catch (e) {
        return;
      }
    } else if (data[0] === 'm' && data[1] === '"') {
      try {
        chunks = [JSON.parse(data.slice(1))];
      } catch (e) {
        return;
      }
    } else if (data === 'o' || data === 'h' || data[0] === 'c') {
      return;
    } else {
      chunks = [data];
    }
    for (const c of chunks) handleChunk(c);
    updateHud();
  }

  // ---------- output / events ----------
  function summarize(b) {
    const rows = [];
    for (const side of ['p1', 'p2']) {
      for (const m of b.sides[side].roster) {
        rows.push({
          side: side + (side === b.me ? ' (me)' : ''),
          mon: m.species,
          hp: m.hp,
          status: m.status || '',
          item: m.item || '',
          ability: m.ability || '',
          tera: m.terastallized ? m.teraType : '',
          moves: m.moves.join(', '),
          mega: m.mega ? 'yes' : '',
          out: m.active ? 'yes' : '',
          fainted: m.fainted ? 'yes' : '',
        });
      }
    }
    return rows;
  }

  function emit(type, b) {
    window.dispatchEvent(new CustomEvent('sdai', { detail: { type, state: b } }));
    if (type === 'preview' || type === 'request') maybeScore(b);
    scheduleRender();
  }

  // ---------- calc / format context ----------
  const CALC = () => (typeof calc !== 'undefined' ? calc : window.calc);
  const PROXY_BP = 90;
  const SKIP_MOVES = new Set([
    'explosion', 'selfdestruct', 'mistyexplosion', 'finalgambit', 'focuspunch',
    'dreameater', 'lastresort', 'steelroller', 'burnup', 'belch', 'rest',
  ]);

  const NATURES = [
    ['Hardy'], ['Lonely', 'atk', 'def'], ['Brave', 'atk', 'spe'], ['Adamant', 'atk', 'spa'], ['Naughty', 'atk', 'spd'],
    ['Bold', 'def', 'atk'], ['Docile'], ['Relaxed', 'def', 'spe'], ['Impish', 'def', 'spa'], ['Lax', 'def', 'spd'],
    ['Timid', 'spe', 'atk'], ['Hasty', 'spe', 'def'], ['Serious'], ['Jolly', 'spe', 'spa'], ['Naive', 'spe', 'spd'],
    ['Modest', 'spa', 'atk'], ['Mild', 'spa', 'def'], ['Quiet', 'spa', 'spe'], ['Bashful'], ['Rash', 'spa', 'spd'],
    ['Calm', 'spd', 'atk'], ['Gentle', 'spd', 'def'], ['Sassy', 'spd', 'spe'], ['Careful', 'spd', 'spa'], ['Quirky'],
  ];

  function resolveFormatContext(b) {
    const fmtId = toId((b && (b.formatId || b.format)) || '');
    const isChampionsFromBattle = /champions/.test(fmtId);
    let isChampions = isChampionsFromBattle;
    if (!b || !fmtId) {
      if (teamMode === 'champions') isChampions = true;
      else if (teamMode === 'standard') isChampions = false;
      else isChampions = teamPasteInferredMode === 'champions';
    } else if (!isChampionsFromBattle) {
      isChampions = teamMode === 'champions' && !/^gen[1-9]/.test(fmtId);
    }

    let genNum = isChampions ? 0 : 9;
    if (!isChampions && b) {
      if (b.gen && b.gen >= 1 && b.gen <= 9) genNum = b.gen;
      else {
        const gm = /^gen([1-9])/.exec(fmtId);
        if (gm) genNum = Number(gm[1]);
      }
    }

    const isSingles = !!(b && b.gametype === 'singles');
    let defaultLevel = 50;
    if (!isChampions && b && fmtId && !/vgc|bss|battlestadium|littlecup|lc\b/.test(fmtId)) {
      if (/ou|ubers|uu|ru|nu|pu|zu|doubles|anythinggoes|ag|nationaldex/.test(fmtId)) defaultLevel = 100;
    }
    return { isChampions, genNum, isSingles, gameType: isSingles ? 'Singles' : 'Doubles', defaultLevel };
  }

  function getCalcGen(C, b) {
    if (!C || !C.Generations) return null;
    const ctx = resolveFormatContext(b);
    try {
      const g = C.Generations.get(ctx.genNum);
      if (g) return { gen: g, ctx };
    } catch (e) {}
    return { gen: C.Generations.get(9) || C.Generations.get(0), ctx };
  }

  function fitSpread(base, final) {
    const hpSp = final.hp - base.hp - 75;
    if (hpSp < 0 || hpSp > 32) return null;
    let best = null;
    for (const [name, plus, minus] of NATURES) {
      const sp = { hp: hpSp };
      let total = hpSp;
      let ok = true;
      for (const s of ['atk', 'def', 'spa', 'spd', 'spe']) {
        const mult = !plus ? 1 : s === plus ? 1.1 : s === minus ? 0.9 : 1;
        let found = -1;
        for (let x = 0; x <= 32; x++) {
          if (Math.floor(mult * (base[s] + x + 20)) === final[s]) {
            found = x;
            break;
          }
        }
        if (found < 0) {
          ok = false;
          break;
        }
        sp[s] = found;
        total += found;
      }
      if (ok && total <= 66 && (!best || total > best.total)) best = { nature: name, sp, total };
    }
    return best;
  }

  function nameOf(table, id) {
    const o = id && table ? table.get(toId(id)) : null;
    return o ? o.name : undefined;
  }

  function computeStatBlock(baseStats, opts) {
    const level = (opts && opts.level) || 50;
    const isChampions = !!(opts && opts.isChampions);
    const natureName = (opts && opts.nature) || 'Serious';
    const natureEntry = NATURES.find((n) => toId(n[0]) === toId(natureName)) || ['Serious'];
    const plus = natureEntry[1] || '';
    const minus = natureEntry[2] || '';
    const spOrEv = (opts && (isChampions ? opts.sp : opts.evs)) || {};
    const ivs = (opts && opts.ivs) || {};
    const out = {};

    if (isChampions) {
      out.hp = baseStats.hp + Number(spOrEv.hp || 0) + 75;
      for (const s of ['atk', 'def', 'spa', 'spd', 'spe']) {
        const mult = s === plus ? 1.1 : s === minus ? 0.9 : 1;
        out[s] = Math.floor(mult * (baseStats[s] + Number(spOrEv[s] || 0) + 20));
      }
      return out;
    }
    const hpIv = ivs.hp != null ? Number(ivs.hp) : 31;
    const hpEv = Number(spOrEv.hp || 0);
    out.hp = baseStats.hp === 1 ? 1 : Math.floor(((2 * baseStats.hp + hpIv + Math.floor(hpEv / 4)) * level) / 100) + level + 10;
    for (const s of ['atk', 'def', 'spa', 'spd', 'spe']) {
      const iv = ivs[s] != null ? Number(ivs[s]) : 31;
      const ev = Number(spOrEv[s] || 0);
      const raw = Math.floor(((2 * baseStats[s] + iv + Math.floor(ev / 4)) * level) / 100) + 5;
      const mult = s === plus ? 1.1 : s === minus ? 0.9 : 1;
      out[s] = Math.floor(raw * mult);
    }
    return out;
  }

  // ---------- Showdown team paste parser ----------
  function parseShowdownTeam(text, modeOverride) {
    const errors = [];
    const warnings = [];
    const blocks = String(text || '').trim().split(/\r?\n\s*\r?\n+/).filter((blk) => blk.trim());
    const rawSets = blocks.map((block) => {
      const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (!lines.length) return null;
      const headerLine = lines[0];
      const atIdx = headerLine.lastIndexOf('@');
      const rawNameForm = (atIdx > 0 ? headerLine.slice(0, atIdx) : headerLine).trim();
      const item = atIdx > 0 ? headerLine.slice(atIdx + 1).trim() : '';
      const nameForm = stripGenderMarker(rawNameForm);
      const speciesMatch = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(nameForm);
      const species = speciesMatch ? speciesMatch[2].trim() : nameForm;
      const nickname = speciesMatch ? speciesMatch[1].trim() : species;
      const set = {
        name: nickname || species,
        species,
        item: /^none$/i.test(item) ? '' : item,
        ability: '',
        nature: '',
        level: null,
        teraType: '',
        spreadKind: '', // 'sp' or 'ev'
        rawSpread: null,
        sp: null,
        evs: null,
        ivs: null,
        moves: [],
      };
      const names = { hp: 'hp', atk: 'atk', def: 'def', spa: 'spa', spd: 'spd', spe: 'spe' };
      for (const line of lines.slice(1)) {
        let match = /^Ability:\s*(.+)$/i.exec(line);
        if (match) { set.ability = match[1].trim(); continue; }
        match = /^Level:\s*(\d+)$/i.exec(line);
        if (match) { set.level = Math.max(1, Math.min(100, Number(match[1]))); continue; }
        match = /^Tera Type:\s*(.+)$/i.exec(line);
        if (match) { set.teraType = match[1].trim(); continue; }
        if (/^(?:Shiny|Happiness|Gigantamax):/i.test(line)) continue;
        match = /^(?:Nature|Stat Alignment:\s*)?([A-Za-z]+) (?:Nature|Stat Alignment)$/i.exec(line);
        if (!match) match = /^(?:Nature|Stat Alignment):\s*([A-Za-z]+)$/i.exec(line);
        if (match) { set.nature = match[1].trim(); continue; }
        match = /^(SPs|Stat Points|EVs):\s*(.*)$/i.exec(line);
        if (match) {
          set.spreadKind = /^evs$/i.test(match[1]) ? 'ev' : 'sp';
          set.rawSpread = { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
          const re = /(-?\d+)\s*(HP|Atk|Def|SpA|SpD|Spe)\b/gi;
          let statMatch;
          let count = 0;
          while ((statMatch = re.exec(match[2]))) {
            count++;
            set.rawSpread[names[statMatch[2].toLowerCase()]] = Number(statMatch[1]);
          }
          if (!count && match[2].trim()) {
            warnings.push(set.species + ': could not parse stat spread line.');
            set.rawSpread = null;
          }
          continue;
        }
        match = /^IVs:\s*(.*)$/i.exec(line);
        if (match) {
          set.ivs = { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 };
          const re = /(-?\d+)\s*(HP|Atk|Def|SpA|SpD|Spe)\b/gi;
          let statMatch;
          while ((statMatch = re.exec(match[1]))) {
            const val = Number(statMatch[1]);
            set.ivs[names[statMatch[2].toLowerCase()]] = Math.max(0, Math.min(31, val));
          }
          continue;
        }
        match = /^-\s*(.+)$/.exec(line);
        if (match) set.moves.push(match[1].trim());
      }
      return set;
    }).filter(Boolean);

    if (!rawSets.length) errors.push('Paste at least one Pokémon set.');
    if (rawSets.length > 6) errors.push('Paste no more than 6 Pokémon sets; found ' + rawSets.length + '.');

    let inferredMode = modeOverride && modeOverride !== 'auto' ? modeOverride : '';
    if (!inferredMode) {
      const hasTera = rawSets.some((s) => !!s.teraType);
      const hasHighStat = rawSets.some((s) => s.rawSpread && Object.values(s.rawSpread).some((v) => v > 32));
      const hasHighTotal = rawSets.some((s) => s.rawSpread && Object.values(s.rawSpread).reduce((a, b) => a + b, 0) > 66);
      const hasExplicitSp = rawSets.some((s) => s.spreadKind === 'sp');
      if (hasTera || hasHighStat || hasHighTotal) inferredMode = 'standard';
      else if (hasExplicitSp || rawSets.some((s) => s.rawSpread)) inferredMode = 'champions';
      else inferredMode = 'champions';
    }

    for (const set of rawSets) {
      if (!set.rawSpread) continue;
      const vals = Object.values(set.rawSpread);
      const total = vals.reduce((a, b) => a + b, 0);
      if (inferredMode === 'champions') {
        if (vals.some((v) => v < 0 || v > 32)) {
          warnings.push(set.species + ': stat exceeds Champions 0–32 SP range (if using regular 0–252 EVs, switch mode to Standard EVs). Moves & item saved.');
          set.sp = null;
        } else if (total > 66) {
          warnings.push(set.species + ': ' + total + ' points exceeds Champions 66 SP limit. Moves & item saved.');
          set.sp = null;
        } else {
          set.sp = Object.assign({}, set.rawSpread);
          set.evs = spToEvMap(set.sp);
        }
      } else {
        if (set.spreadKind === 'sp' && vals.every((v) => v >= 0 && v <= 32) && total <= 66) {
          set.sp = Object.assign({}, set.rawSpread);
          set.evs = spToEvMap(set.sp);
          warnings.push(set.species + ': converted Champions SPs into equivalent Standard EVs.');
        } else if (vals.some((v) => v < 0 || v > 252)) {
          warnings.push(set.species + ': EV exceeds 0–252 range. Moves & item saved.');
          set.evs = null;
        } else if (total > 510) {
          warnings.push(set.species + ': ' + total + ' total EVs exceeds 510 limit. Moves & item saved.');
          set.evs = null;
        } else {
          set.evs = Object.assign({}, set.rawSpread);
        }
      }
    }

    return { sets: rawSets, errors, warnings, inferredMode };
  }

  function loadSavedTeamPaste() {
    try { teamMode = localStorage.getItem(TEAM_MODE_KEY) || 'auto'; } catch (e) { teamMode = 'auto'; }
    try { teamPasteText = localStorage.getItem(TEAM_PASTE_KEY) || ''; } catch (e) { teamPasteText = ''; }
    if (!teamPasteText) return;
    const parsed = parseShowdownTeam(teamPasteText, teamMode);
    if (parsed.errors.length) {
      teamPasteError = parsed.errors.join(' ');
      teamPasteStatus = 'Saved paste needs a correction.';
      return;
    }
    teamPasteSets = parsed.sets;
    teamPasteInferredMode = parsed.inferredMode;
    teamPasteError = parsed.warnings.join(' ');
    teamPasteStatus = 'Loaded ' + teamPasteSets.length + ' set' + (teamPasteSets.length === 1 ? '' : 's') + ' (' + (parsed.inferredMode === 'champions' ? 'Champions SPs' : 'Standard EVs') + ').';
  }

  loadSavedTeamPaste();

  function findPastedSet(mon, b) {
    if (!mon) return null;
    const rawSpecies = toId(mon.species);
    const C = CALC();
    const gctx = getCalcGen(C, b);
    const gen = gctx && gctx.gen;
    const isSpeciesId = (id) => !!(id && ((gen && gen.species.get(id)) || usageDb[id]));
    if (isSpeciesId(rawSpecies)) {
      const exact = teamPasteSets.find((set) => toId(set.species) === rawSpecies);
      if (exact) return exact;
      const forme = teamPasteSets.find((set) => isSpeciesId(toId(set.species)) && sameSpecies(toId(set.species), rawSpecies));
      if (forme) return forme;
    }
    const names = [mon.nick, mon.species].map(toId).filter(Boolean);
    return teamPasteSets.find((set) => names.includes(toId(set.name))) ||
      teamPasteSets.find((set) => sameSpecies(toId(set.species), rawSpecies));
  }

  function resolvedSpecies(b, side, mon) {
    if (!mon) return '';
    const pasted = side === (b && b.me) ? findPastedSet(mon, b) : null;
    if (pasted && !/-Mega/.test(mon.species || '')) return pasted.species;
    const raw = mon.species || mon.details || mon.nick || '';
    const id = toId(raw);
    const C = CALC();
    const gctx = getCalcGen(C, b);
    const gen = gctx && gctx.gen;
    const species = gen && gen.species.get(id);
    if (species) return species.name;
    if (usageDb[id]) return usageDb[id].name;
    return raw;
  }

  function buildMine(C, gen, p, ctx, liveMon) {
    const d = parseDetails(p.details || p.species || '');
    const spec = gen.species.get(toId(d.species));
    if (!spec) return null;
    const isChampions = ctx ? ctx.isChampions : true;
    const level = (liveMon && liveMon.level) || d.level || p.level || (ctx ? ctx.defaultLevel : 50);
    const hpMax = p.condition ? parseHp(p.condition).max : null;
    const fit = (isChampions && p.stats && !p.sp) ? fitSpread(spec.baseStats, Object.assign({ hp: hpMax }, p.stats)) : null;
    const profile = usageDb[toId(spec.name)];
    const defaultSpread = profile && profile.spreads && profile.spreads[0];
    const nature = p.nature || (fit && fit.nature) || (defaultSpread && defaultSpread.nature) || 'Serious';

    let calcEvs = {};
    if (isChampions) {
      calcEvs = p.sp || (fit && fit.sp) || (defaultSpread && defaultSpread.sp) || {};
    } else {
      calcEvs = p.evs || (p.sp ? spToEvMap(p.sp) : null) || (defaultSpread ? spToEvMap(defaultSpread.sp) : {});
    }

    const itemGone = !!(liveMon && liveMon.itemGone);
    const itemName = itemGone ? '' : (p.item || (liveMon && liveMon.item) || (profile && profile.items[0] && profile.items[0].name) || '');
    const abilityName = (liveMon && liveMon.ability) || p.ability || (profile && profile.abilities[0] && profile.abilities[0].name);
    const itemObj = itemName ? gen.items.get(toId(itemName)) : null;

    // Only apply Mega Evolution if it hasn't been used by another mon on your side, or if already Mega-evolved
    const alreadyMega = !!(liveMon && /-Mega/.test(liveMon.species || ''));
    const canApplyMega = itemObj && itemObj.megaStone && itemObj.megaStone[spec.name] && (!liveMon || alreadyMega || !ctx || !ctx.myMegaUsed);
    const megaForme = canApplyMega ? itemObj.megaStone[spec.name] : null;
    const targetSpeciesName = alreadyMega ? liveMon.species : (megaForme || spec.name);

    const teraType = (liveMon && liveMon.terastallized && liveMon.teraType)
      ? nameOf(gen.types, liveMon.teraType) || liveMon.teraType
      : (ctx && ctx.simulateTera && p.teraType ? p.teraType : undefined);

    const mon = new C.Pokemon(gen, targetSpeciesName, {
      level,
      nature,
      ivs: !isChampions && p.ivs ? p.ivs : undefined,
      // Champions uses SPs, not standard 0-252 EVs. Apply its formula below.
      evs: isChampions ? {} : calcEvs,
      item: itemObj ? itemObj.name : undefined,
      ability: megaForme ? undefined : nameOf(gen.abilities, abilityName),
      teraType,
    });
    if (isChampions) {
      const targetSpec = gen.species.get(toId(targetSpeciesName)) || spec;
      const champSp = p.sp || (fit && fit.sp) || (defaultSpread && defaultSpread.sp) || {};
      const requestStats = (!megaForme && !alreadyMega && p.stats && p.stats.hp) ? p.stats : null;
      const champStats = requestStats || computeStatBlock(targetSpec.baseStats, {
        level, isChampions: true, nature, sp: champSp,
      });
      mon.rawStats = Object.assign({}, champStats);
      mon.stats = Object.assign({}, champStats);
      if (requestStats && hpMax) mon.originalCurHP = hpMax;
    } else if (!p.evs && p.stats && !megaForme && !alreadyMega) {
      mon.rawStats = Object.assign({ hp: hpMax }, p.stats);
      mon.stats = Object.assign({}, mon.rawStats);
      if (hpMax) mon.originalCurHP = hpMax;
    }
    if (liveMon) {
      if (liveMon.status) mon.status = liveMon.status;
      if (liveMon.boosts) mon.boosts = Object.assign({}, liveMon.boosts);
      if (liveMon.cur != null && liveMon.max) {
        const ratio = Math.max(0.01, liveMon.cur / liveMon.max);
        mon.originalCurHP = Math.max(1, Math.round(mon.maxHP() * ratio));
      } else if (liveMon.hp != null && liveMon.hp < 100) {
        mon.originalCurHP = Math.max(1, Math.round(mon.maxHP() * (liveMon.hp / 100)));
      }
    }

    const moves = [];
    const moveNames = p.moves && p.moves.length ? moveLabels(p.moves) : profile ? profile.moves.slice(0, 4).map((move) => move.name) : [];
    for (const id of moveNames) {
      try {
        const m = new C.Move(gen, id);
        if (m.category !== 'Status' && m.bp > 0 && !SKIP_MOVES.has(toId(id))) moves.push(m);
      } catch (e) {}
    }
    const nick = (p.name && toId(p.name) !== toId(d.species) && toId(p.name) !== toId(targetSpeciesName)) ? p.name : '';
    return {
      name: targetSpeciesName,
      nick,
      species: targetSpeciesName,
      mon,
      moves,
      allMoveNames: moveNames.slice(),
      mega: !!(megaForme || alreadyMega),
      fitted: !!fit,
      item: itemName || '',
      ability: mon.ability || abilityName || '',
      nature,
      sp: isChampions ? calcEvs : null,
      evs: !isChampions ? calcEvs : null,
      ivs: p.ivs || null,
      teraType: p.teraType || (liveMon && liveMon.teraType) || '',
      level,
    };
  }

  // Bundled Smogon Champions VGC M-C usage snapshot (October 2026, 1760+ ladder).
  const BUNDLED_USAGE_FORMAT = 'gen9championsvgc2026regmc';
  const BUNDLED_USAGE_MONTH = '2026-10';
  const BUNDLED_USAGE_RAW = {"Sneasler":{"n":"Sneasler","a":[["Unburden",68.82]],"i":[["White Herb",33.43]],"s":[["Adamant",[2,32,0,0,0,32],13.15]],"m":[["Close Combat",99.9],["Dire Claw",68.61],["Fake Out",62.11],["Protect",56.57]]},"Kingambit":{"n":"Kingambit","a":[["Defiant",88.73]],"i":[["Chople Berry",44.89]],"s":[["Brave",[32,32,0,0,2,0],26.58]],"m":[["Kowtow Cleave",99.64],["Sucker Punch",99.46],["Iron Head",75.94],["Low Kick",67.04]]},"Basculegion":{"n":"Basculegion","a":[["Adaptability",97.98]],"i":[["Focus Sash",22.7]],"s":[["Brave",[2,32,32,0,0,0],13.56]],"m":[["Last Respects",99.61],["Aqua Jet",95.44],["Wave Crash",77.63],["Protect",71.6]]},"Charizard-Mega-Y":{"n":"Charizard-Mega-Y","a":[["Drought",100.0]],"i":[["Charizardite Y",100.0]],"s":[["Quiet",[32,0,2,32,0,0],30.85]],"m":[["Heat Wave",99.84],["Weather Ball",97.31],["Protect",69.04],["Ancient Power",52.68]]},"Rillaboom":{"n":"Rillaboom","a":[["Grassy Surge",99.89]],"i":[["Miracle Seed",74.02]],"s":[["Adamant",[32,32,0,0,0,2],4.91]],"m":[["Grassy Glide",99.3],["Fake Out",99.23],["Wood Hammer",87.04],["U-turn",51.35]]},"Incineroar":{"n":"Incineroar","a":[["Intimidate",99.73]],"i":[["Sitrus Berry",59.73]],"s":[["Adamant",[32,14,10,0,10,0],8.54]],"m":[["Fake Out",99.14],["Parting Shot",95.66],["Flare Blitz",94.02],["Darkest Lariat",41.89]]},"Garchomp":{"n":"Garchomp","a":[["Rough Skin",98.92]],"i":[["Choice Scarf",51.54]],"s":[["Adamant",[2,32,0,0,0,32],28.04]],"m":[["Dragon Claw",92.76],["Rock Slide",87.84],["Stomping Tantrum",85.96],["Earthquake",83.44]]},"Farigiraf":{"n":"Farigiraf","a":[["Armor Tail",98.88]],"i":[["Sitrus Berry",48.23]],"s":[["Quiet",[10,0,13,30,13,0],22.58]],"m":[["Trick Room",97.95],["Psychic",81.03],["Thunderbolt",69.93],["Helping Hand",42.04]]},"Archaludon":{"n":"Archaludon","a":[["Stamina",96.07]],"i":[["Leftovers",92.8]],"s":[["Bold",[30,0,1,1,19,15],7.8]],"m":[["Protect",97.43],["Electro Shot",97.22],["Dragon Pulse",83.91],["Flash Cannon",50.54]]},"Indeedee-F":{"n":"Indeedee-F","a":[["Psychic Surge",99.74]],"i":[["Rocky Helmet",60.23]],"s":[["Bold",[32,0,32,0,2,0],50.9]],"m":[["Follow Me",99.57],["Helping Hand",86.23],["Psychic",78.3],["Trick Room",53.14]]},"Floette-Mega":{"n":"Floette-Mega","a":[["Fairy Aura",100.0]],"i":[["Floettite",100.0]],"s":[["Modest",[16,0,12,15,0,23],9.63]],"m":[["Protect",99.73],["Dazzling Gleam",93.66],["Moonblast",79.85],["Calm Mind",70.68]]},"Dragonite-Mega":{"n":"Dragonite-Mega","a":[["Multiscale",100.0]],"i":[["Dragoninite",100.0]],"s":[["Modest",[25,0,0,32,0,9],32.1]],"m":[["Dragon Pulse",88.21],["Heat Wave",77.24],["Tailwind",75.74],["Extreme Speed",55.89]]},"Gardevoir-Mega":{"n":"Gardevoir-Mega","a":[["Pixilate",100.0]],"i":[["Gardevoirite",100.0]],"s":[["Quiet",[16,0,18,32,0,0],40.83]],"m":[["Hyper Voice",99.66],["Psychic",67.68],["Protect",58.14],["Trick Room",45.61]]},"Pelipper":{"n":"Pelipper","a":[["Drizzle",99.92]],"i":[["Sitrus Berry",34.91]],"s":[["Bold",[32,0,10,17,7,0],10.72]],"m":[["Hurricane",98.12],["Weather Ball",84.28],["Wide Guard",73.34],["Tailwind",58.35]]},"Sylveon":{"n":"Sylveon","a":[["Pixilate",99.92]],"i":[["Fairy Feather",96.12]],"s":[["Modest",[32,0,26,8,0,0],19.45]],"m":[["Hyper Voice",99.96],["Detect",78.53],["Hyper Beam",58.75],["Quick Attack",58.73]]},"Froslass-Mega":{"n":"Froslass-Mega","a":[["Snow Warning",100.0]],"i":[["Froslassite",100.0]],"s":[["Timid",[2,0,0,32,0,32],42.68]],"m":[["Blizzard",99.94],["Shadow Ball",99.32],["Aurora Veil",82.08],["Protect",62.01]]},"Raichu-Mega-Y":{"n":"Raichu-Mega-Y","a":[["No Guard",100.0]],"i":[["Raichunite Y",100.0]],"s":[["Timid",[32,0,11,0,0,23],16.21]],"m":[["Zap Cannon",99.76],["Protect",98.52],["Focus Blast",98.02],["Fake Out",75.27]]},"Gholdengo":{"n":"Gholdengo","a":[["Good as Gold",100.0]],"i":[["Life Orb",86.71]],"s":[["Modest",[7,0,8,32,0,19],11.28]],"m":[["Make It Rain",99.91],["Shadow Ball",99.72],["Protect",94.68],["Nasty Plot",78.23]]},"Whimsicott":{"n":"Whimsicott","a":[["Prankster",94.49]],"i":[["Focus Sash",69.69]],"s":[["Timid",[2,0,0,32,0,32],52.77]],"m":[["Tailwind",98.03],["Moonblast",96.44],["Encore",72.07],["Protect",69.36]]},"Salamence-Mega":{"n":"Salamence-Mega","a":[["Aerilate",100.0]],"i":[["Salamencite",100.0]],"s":[["Timid",[2,0,0,32,0,32],23.48]],"m":[["Protect",97.92],["Hyper Voice",95.86],["Tailwind",75.18],["Draco Meteor",63.58]]},"Garchomp-Mega-Z":{"n":"Garchomp-Mega-Z","a":[["Levitate",100.0]],"i":[["Garchompite Z",100.0]],"s":[["Modest",[2,0,0,32,0,32],34.82]],"m":[["Protect",98.7],["Power Gem",91.23],["Earth Power",81.42],["Dragon Pulse",59.5]]},"Golisopod-Mega":{"n":"Golisopod-Mega","a":[["Tough Claws",100.0]],"i":[["Golisopite",100.0]],"s":[["Adamant",[32,32,0,0,2,0],39.13]],"m":[["Leech Life",98.3],["Iron Head",92.26],["Protect",86.22],["Sucker Punch",66.38]]},"Kommo-o":{"n":"Kommo-o","a":[["Soundproof",83.97]],"i":[["Life Orb",59.47]],"s":[["Modest",[27,0,0,32,0,7],39.97]],"m":[["Protect",99.14],["Clanging Scales",97.54],["Aura Sphere",87.83],["Flamethrower",58.17]]},"Volcarona":{"n":"Volcarona","a":[["Flame Body",99.73]],"i":[["Rocky Helmet",39.08]],"s":[["Timid",[13,0,30,0,0,23],7.8]],"m":[["Rage Powder",61.04],["Struggle Bug",58.97],["Protect",56.31],["Overheat",50.18]]},"Venusaur":{"n":"Venusaur","a":[["Chlorophyll",99.66]],"i":[["Focus Sash",77.21]],"s":[["Modest",[2,0,0,32,0,32],70.84]],"m":[["Sludge Bomb",98.17],["Protect",96.15],["Leaf Storm",87.19],["Sleep Powder",84.06]]},"Armarouge":{"n":"Armarouge","a":[["Weak Armor",59.56]],"i":[["Focus Sash",71.28]],"s":[["Modest",[0,0,0,32,2,32],52.6]],"m":[["Expanding Force",98.49],["Armor Cannon",88.41],["Protect",83.81],["Wide Guard",78.8]]},"Staraptor-Mega":{"n":"Staraptor-Mega","a":[["Contrary",100.0]],"i":[["Staraptite",100.0]],"s":[["Jolly",[29,1,0,0,4,32],9.88]],"m":[["Close Combat",99.99],["Protect",98.38],["Brave Bird",94.47],["Tailwind",53.89]]},"Garchomp-Mega":{"n":"Garchomp-Mega","a":[["Sand Force",100.0]],"i":[["Garchompite",100.0]],"s":[["Quiet",[32,0,0,32,2,0],93.04]],"m":[["Earth Power",95.21],["Power Gem",95.01],["Dragon Pulse",93.52],["Flamethrower",93.32]]},"Grimmsnarl":{"n":"Grimmsnarl","a":[["Prankster",99.91]],"i":[["Light Clay",93.36]],"s":[["Sassy",[29,0,22,0,15,0],12.59]],"m":[["Parting Shot",97.89],["Light Screen",94.08],["Reflect",92.57],["Spirit Break",82.74]]},"Ninetales-Alola":{"n":"Ninetales-Alola","a":[["Snow Warning",99.86]],"i":[["Never-Melt Ice",81.48]],"s":[["Timid",[9,0,11,19,0,27],79.48]],"m":[["Blizzard",98.88],["Freeze-Dry",92.3],["Aurora Veil",90.45],["Rain Dance",79.58]]},"Gengar-Mega":{"n":"Gengar-Mega","a":[["Shadow Tag",100.0]],"i":[["Gengarite",100.0]],"s":[["Modest",[32,0,0,0,26,8],9.33]],"m":[["Protect",99.22],["Shadow Ball",99.19],["Sludge Bomb",74.96],["Perish Song",67.17]]},"Milotic":{"n":"Milotic","a":[["Competitive",99.36]],"i":[["Leftovers",55.35]],"s":[["Calm",[32,0,29,0,5,0],4.72]],"m":[["Protect",68.22],["Scald",52.81],["Muddy Water",45.68],["Ice Beam",45.46]]},"Basculegion-F":{"n":"Basculegion-F","a":[["Swift Swim",94.33]],"i":[["Focus Sash",84.75]],"s":[["Modest",[0,0,1,32,1,32],37.1]],"m":[["Shadow Ball",99.63],["Muddy Water",99.22],["Ice Beam",96.55],["Protect",96.14]]},"Sinistcha":{"n":"Sinistcha","a":[["Hospitality",99.22]],"i":[["Colbur Berry",26.95]],"s":[["Bold",[32,0,14,0,19,1],14.57]],"m":[["Rage Powder",95.93],["Matcha Gotcha",94.66],["Protect",72.01],["Trick Room",70.19]]},"Metagross-Mega":{"n":"Metagross-Mega","a":[["Tough Claws",100.0]],"i":[["Metagrossite",100.0]],"s":[["Jolly",[28,8,1,0,1,28],26.0]],"m":[["Psychic Fangs",93.75],["Protect",79.31],["Body Press",48.42],["Stomping Tantrum",37.15]]},"Politoed":{"n":"Politoed","a":[["Drizzle",99.78]],"i":[["Sitrus Berry",51.72]],"s":[["Calm",[32,0,24,0,7,3],10.28]],"m":[["Protect",85.8],["Weather Ball",78.72],["Muddy Water",59.24],["Ice Beam",54.32]]},"Arcanine-Hisui":{"n":"Arcanine-Hisui","a":[["Rock Head",95.72]],"i":[["Focus Sash",93.88]],"s":[["Jolly",[2,32,0,0,0,32],36.88]],"m":[["Flare Blitz",99.36],["Protect",96.0],["Head Smash",93.19],["Extreme Speed",89.25]]},"Raichu-Mega-X":{"n":"Raichu-Mega-X","a":[["Electric Surge",100.0]],"i":[["Raichunite X",100.0]],"s":[["Jolly",[30,0,4,0,0,32],16.77]],"m":[["Fake Out",96.6],["Volt Tackle",86.28],["Volt Switch",76.06],["Feint",53.52]]},"Primarina":{"n":"Primarina","a":[["Liquid Voice",99.04]],"i":[["Leftovers",44.97]],"s":[["Modest",[22,0,24,4,0,16],7.2]],"m":[["Protect",99.35],["Hyper Voice",99.12],["Moonblast",97.67],["Calm Mind",59.46]]},"Tyranitar-Mega":{"n":"Tyranitar-Mega","a":[["Sand Stream",100.0]],"i":[["Tyranitarite",100.0]],"s":[["Jolly",[17,17,0,0,0,32],11.62]],"m":[["Rock Slide",99.5],["Protect",98.61],["Knock Off",94.53],["Low Kick",50.43]]},"Delphox-Mega":{"n":"Delphox-Mega","a":[["Levitate",100.0]],"i":[["Delphoxite",100.0]],"s":[["Timid",[9,0,14,11,0,32],18.48]],"m":[["Protect",99.73],["Heat Wave",99.28],["Nasty Plot",81.72],["Psychic",67.43]]},"Indeedee":{"n":"Indeedee","a":[["Psychic Surge",99.62]],"i":[["Focus Sash",53.65]],"s":[["Timid",[2,0,0,32,0,32],57.41]],"m":[["Expanding Force",99.87],["Trick Room",61.03],["Imprison",54.71],["Mystical Fire",38.67]]},"Swampert-Mega":{"n":"Swampert-Mega","a":[["Swift Swim",100.0]],"i":[["Swampertite",100.0]],"s":[["Adamant",[2,32,0,0,0,32],39.79]],"m":[["Protect",98.43],["Wave Crash",97.22],["Ice Punch",88.16],["Earthquake",72.7]]},"Torkoal":{"n":"Torkoal","a":[["Drought",99.91]],"i":[["Charcoal",89.88]],"s":[["Quiet",[32,0,0,32,2,0],57.93]],"m":[["Eruption",96.69],["Protect",91.93],["Weather Ball",76.35],["Earth Power",54.26]]},"Aerodactyl-Mega":{"n":"Aerodactyl-Mega","a":[["Tough Claws",100.0]],"i":[["Aerodactylite",100.0]],"s":[["Jolly",[0,32,0,0,2,32],35.99]],"m":[["Rock Slide",99.92],["Dual Wingbeat",93.44],["Tailwind",90.74],["Ice Fang",71.26]]},"Excadrill":{"n":"Excadrill","a":[["Sand Rush",98.57]],"i":[["Focus Sash",90.52]],"s":[["Adamant",[2,32,0,0,0,32],51.21]],"m":[["Iron Head",98.63],["Protect",98.49],["High Horsepower",94.09],["Rock Slide",79.13]]},"Annihilape":{"n":"Annihilape","a":[["Defiant",99.45]],"i":[["Choice Scarf",61.04]],"s":[["Jolly",[2,32,0,0,0,32],32.22]],"m":[["Close Combat",78.02],["Phantom Force",49.0],["Ice Punch",47.88],["Rock Slide",38.37]]},"Hydreigon":{"n":"Hydreigon","a":[["Levitate",100.0]],"i":[["Choice Scarf",85.87]],"s":[["Modest",[0,0,3,31,0,32],67.28]],"m":[["Draco Meteor",97.46],["Dark Pulse",93.84],["Snarl",91.32],["Flamethrower",71.83]]},"Blastoise-Mega":{"n":"Blastoise-Mega","a":[["Mega Launcher",100.0]],"i":[["Blastoisinite",100.0]],"s":[["Modest",[2,0,0,32,0,32],40.59]],"m":[["Water Spout",97.14],["Protect",71.24],["Shell Smash",65.04],["Dark Pulse",47.28]]},"Glimmora":{"n":"Glimmora","a":[["Toxic Debris",99.84]],"i":[["Life Orb",53.82]],"s":[["Modest",[2,0,0,32,0,32],22.63]],"m":[["Power Gem",99.27],["Sludge Bomb",98.51],["Earth Power",98.32],["Spiky Shield",97.86]]},"Camerupt-Mega":{"n":"Camerupt-Mega","a":[["Sheer Force",100.0]],"i":[["Cameruptite",100.0]],"s":[["Quiet",[32,0,2,32,0,0],43.05]],"m":[["Earth Power",99.92],["Heat Wave",94.48],["Ancient Power",88.13],["Protect",85.91]]},"Snorlax":{"n":"Snorlax","a":[["Thick Fat",99.4]],"i":[["Leftovers",92.02]],"s":[["Relaxed",[26,4,32,0,4,0],74.52]],"m":[["Protect",94.5],["High Horsepower",77.48],["Yawn",76.97],["Heavy Slam",76.36]]},"Glimmora-Mega":{"n":"Glimmora-Mega","a":[["Adaptability",100.0]],"i":[["Glimmoranite",100.0]],"s":[["Timid",[2,0,0,32,0,32],21.3]],"m":[["Power Gem",99.87],["Earth Power",97.19],["Sludge Bomb",96.38],["Spiky Shield",94.21]]},"Vivillon":{"n":"Vivillon","a":[["Compound Eyes",97.66]],"i":[["Focus Sash",96.72]],"s":[["Timid",[0,0,2,32,0,32],41.5]],"m":[["Sleep Powder",99.22],["Protect",93.14],["Hurricane",92.69],["Rage Powder",90.62]]},"Pyroar-Mega":{"n":"Pyroar-Mega","a":[["Fire Mane",100.0]],"i":[["Pyroarite",100.0]],"s":[["Timid",[2,0,0,32,0,32],89.6]],"m":[["Protect",99.98],["Heat Wave",99.97],["Overheat",96.9],["Solar Beam",56.57]]},"Espathra":{"n":"Espathra","a":[["Speed Boost",99.58]],"i":[["Electric Seed",40.08]],"s":[["Timid",[22,0,22,0,9,13],9.33]],"m":[["Protect",99.46],["Lumina Crash",90.42],["Baton Pass",81.87],["Calm Mind",81.45]]},"Scovillain-Mega":{"n":"Scovillain-Mega","a":[["Spicy Spray",100.0]],"i":[["Scovillainite",100.0]],"s":[["Bold",[32,0,15,0,15,4],19.15]],"m":[["Rage Powder",99.69],["Protect",98.1],["Overheat",91.91],["Giga Drain",78.1]]},"Dragapult":{"n":"Dragapult","a":[["Clear Body",57.04]],"i":[["Life Orb",54.82]],"s":[["Timid",[2,0,0,32,0,32],21.51]],"m":[["Draco Meteor",64.78],["Protect",61.39],["Shadow Ball",54.35],["Will-O-Wisp",52.19]]},"Corviknight":{"n":"Corviknight","a":[["Mirror Armor",97.21]],"i":[["Psychic Seed",46.6]],"s":[["Careful",[32,1,1,0,15,17],14.5]],"m":[["Brave Bird",84.58],["Roost",79.85],["Bulk Up",70.87],["Power Trip",49.38]]},"Lucario-Mega-Z":{"n":"Lucario-Mega-Z","a":[["Aura Guard",100.0]],"i":[["Lucarionite Z",100.0]],"s":[["Modest",[2,0,0,32,0,32],43.64]],"m":[["Aura Sphere",97.47],["Flash Cannon",89.62],["Protect",71.91],["Steel Beam",43.59]]},"Maushold":{"n":"Maushold","a":[["Friend Guard",59.5]],"i":[["Wide Lens",41.55]],"s":[["Jolly",[2,32,0,0,0,32],26.81]],"m":[["Follow Me",95.25],["Protect",89.29],["Population Bomb",46.4],["Super Fang",34.7]]},"Talonflame":{"n":"Talonflame","a":[["Gale Wings",99.17]],"i":[["Sharp Beak",21.44]],"s":[["Jolly",[2,32,0,0,0,32],38.7]],"m":[["Tailwind",98.65],["Protect",60.48],["Brave Bird",52.91],["Flare Blitz",47.63]]},"Toxapex":{"n":"Toxapex","a":[["Regenerator",98.78]],"i":[["Leftovers",95.11]],"s":[["Relaxed",[32,0,18,0,16,0],21.14]],"m":[["Toxic",97.87],["Infestation",96.95],["Baneful Bunker",96.26],["Wide Guard",86.94]]},"Hatterene":{"n":"Hatterene","a":[["Magic Bounce",98.12]],"i":[["Life Orb",82.04]],"s":[["Quiet",[32,0,2,32,0,0],42.23]],"m":[["Trick Room",95.96],["Dazzling Gleam",94.68],["Expanding Force",93.53],["Protect",71.2]]},"Blaziken-Mega":{"n":"Blaziken-Mega","a":[["Speed Boost",100.0]],"i":[["Blazikenite",100.0]],"s":[["Adamant",[2,32,0,0,0,32],30.41]],"m":[["Close Combat",97.34],["Flare Blitz",97.11],["Rock Slide",88.44],["Detect",62.59]]},"Ninetales":{"n":"Ninetales","a":[["Drought",99.52]],"i":[["Choice Scarf",82.7]],"s":[["Modest",[1,0,1,32,0,32],41.09]],"m":[["Heat Wave",94.78],["Solar Beam",86.5],["Overheat",84.9],["Fake Tears",80.55]]},"Lycanroc-Dusk":{"n":"Lycanroc-Dusk","a":[["Tough Claws",100.0]],"i":[["Focus Sash",98.19]],"s":[["Adamant",[1,32,0,0,1,32],34.16]],"m":[["Accelerock",99.68],["Protect",99.15],["Rock Slide",98.21],["Close Combat",97.23]]},"Tyranitar":{"n":"Tyranitar","a":[["Sand Stream",99.85]],"i":[["Chople Berry",29.24]],"s":[["Jolly",[2,32,0,0,0,32],15.93]],"m":[["Rock Slide",89.07],["Knock Off",84.29],["Protect",68.07],["Low Kick",49.79]]},"Hippowdon":{"n":"Hippowdon","a":[["Sand Stream",99.63]],"i":[["Leftovers",85.5]],"s":[["Brave",[25,8,1,0,32,0],27.81]],"m":[["Protect",93.7],["Yawn",91.27],["High Horsepower",91.23],["Stone Edge",75.57]]},"Mawile-Mega":{"n":"Mawile-Mega","a":[["Huge Power",100.0]],"i":[["Mawilite",100.0]],"s":[["Brave",[32,32,0,0,2,0],39.36]],"m":[["Play Rough",97.55],["Sucker Punch",85.52],["Protect",81.4],["Iron Head",60.46]]},"Absol-Mega-Z":{"n":"Absol-Mega-Z","a":[["Sharpness",100.0]],"i":[["Absolite Z",100.0]],"s":[["Jolly",[2,32,0,0,0,32],31.58]],"m":[["Night Slash",88.66],["Shadow Claw",64.3],["Close Combat",52.42],["Protect",47.89]]},"Pawmot":{"n":"Pawmot","a":[["Iron Fist",81.9]],"i":[["Focus Sash",79.41]],"s":[["Jolly",[2,32,0,0,0,32],81.33]],"m":[["Close Combat",97.02],["Double Shock",93.35],["Revival Blessing",76.04],["Fake Out",60.77]]},"Ceruledge":{"n":"Ceruledge","a":[["Flash Fire",96.68]],"i":[["Grassy Seed",51.47]],"s":[["Adamant",[31,7,24,0,3,1],29.01]],"m":[["Bitter Blade",99.98],["Protect",85.42],["Shadow Sneak",81.92],["Swords Dance",70.49]]},"Aerodactyl":{"n":"Aerodactyl","a":[["Unnerve",92.37]],"i":[["Focus Sash",92.18]],"s":[["Jolly",[2,32,0,0,0,32],85.25]],"m":[["Rock Slide",99.69],["Tailwind",97.82],["Protect",65.63],["Wide Guard",59.01]]},"Mimikyu":{"n":"Mimikyu","a":[["Disguise",100.0]],"i":[["Life Orb",84.02]],"s":[["Adamant",[1,32,1,0,0,32],47.6]],"m":[["Play Rough",97.13],["Shadow Sneak",88.77],["Wood Hammer",67.42],["Sunny Day",53.43]]},"Sableye":{"n":"Sableye","a":[["Prankster",99.84]],"i":[["Light Clay",43.01]],"s":[["Bold",[32,0,9,0,25,0],8.26]],"m":[["Light Screen",58.8],["Rain Dance",47.86],["Encore",47.77],["Reflect",47.5]]},"Aegislash":{"n":"Aegislash","a":[["Stance Change",100.0]],"i":[["Spell Tag",48.13]],"s":[["Adamant",[16,32,2,0,1,15],24.87]],"m":[["Poltergeist",86.56],["King's Shield",86.52],["Wide Guard",71.54],["Shadow Sneak",66.12]]},"Dragonite":{"n":"Dragonite","a":[["Inner Focus",70.75]],"i":[["Life Orb",64.77]],"s":[["Adamant",[7,32,0,0,0,27],15.42]],"m":[["Dragon Claw",61.62],["Extreme Speed",60.17],["Protect",59.3],["Dragon Dance",30.37]]},"Typhlosion-Hisui":{"n":"Typhlosion-Hisui","a":[["Frisk",63.6]],"i":[["Choice Scarf",79.83]],"s":[["Modest",[2,0,0,32,0,32],26.86]],"m":[["Eruption",98.58],["Shadow Ball",93.92],["Heat Wave",73.56],["Overheat",42.95]]},"Rotom-Wash":{"n":"Rotom-Wash","a":[["Levitate",100.0]],"i":[["Sitrus Berry",50.36]],"s":[["Modest",[32,0,4,8,16,6],12.18]],"m":[["Hydro Pump",92.97],["Will-O-Wisp",75.11],["Thunderbolt",71.85],["Protect",46.49]]},"Baxcalibur-Mega":{"n":"Baxcalibur-Mega","a":[["Thermal Exchange",100.0]],"i":[["Baxcalibrite",100.0]],"s":[["Adamant",[1,32,0,0,1,32],7.79]],"m":[["Glaive Rush",91.34],["Protect",90.97],["Ice Shard",80.58],["Swords Dance",34.75]]},"Meganium-Mega":{"n":"Meganium-Mega","a":[["Mega Sol",100.0]],"i":[["Meganiumite",100.0]],"s":[["Modest",[23,0,0,32,0,11],11.31]],"m":[["Weather Ball",98.47],["Solar Beam",97.46],["Protect",96.51],["Dazzling Gleam",93.66]]},"Grapploct":{"n":"Grapploct","a":[["Technician",99.8]],"i":[["Life Orb",56.93]],"s":[["Brave",[32,32,0,0,2,0],35.67]],"m":[["Storm Throw",98.49],["Mach Punch",77.46],["Detect",75.29],["Stomping Tantrum",44.05]]},"Meowstic-F-Mega":{"n":"Meowstic-F-Mega","a":[["Trace",100.0]],"i":[["Meowsticite",100.0]],"s":[["Timid",[2,0,0,32,0,32],75.99]],"m":[["Expanding Force",99.15],["Protect",98.6],["Thunderbolt",89.93],["Fake Out",80.35]]},"Sceptile-Mega":{"n":"Sceptile-Mega","a":[["Lightning Rod",100.0]],"i":[["Sceptilite",100.0]],"s":[["Timid",[2,0,0,32,0,32],52.71]],"m":[["Dragon Pulse",99.22],["Earth Power",97.97],["Energy Ball",74.11],["Detect",64.9]]},"Gallade":{"n":"Gallade","a":[["Sharpness",99.85]],"i":[["White Herb",23.32]],"s":[["Brave",[32,32,2,0,0,0],23.2]],"m":[["Sacred Sword",99.56],["Psycho Cut",98.05],["Trick Room",46.09],["Wide Guard",45.71]]},"Kangaskhan-Mega":{"n":"Kangaskhan-Mega","a":[["Parental Bond",100.0]],"i":[["Kangaskhanite",100.0]],"s":[["Brave",[32,32,0,0,2,0],29.17]],"m":[["Fake Out",97.1],["Double-Edge",94.37],["Hammer Arm",61.78],["Crunch",53.94]]},"Rotom-Heat":{"n":"Rotom-Heat","a":[["Levitate",100.0]],"i":[["Choice Scarf",89.05]],"s":[["Timid",[2,0,0,32,0,32],50.68]],"m":[["Overheat",99.84],["Discharge",83.31],["Volt Switch",82.99],["Trick",71.18]]},"Hawlucha-Mega":{"n":"Hawlucha-Mega","a":[["No Guard",100.0]],"i":[["Hawluchanite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],37.75]],"m":[["Entrainment",72.61],["Brave Bird",70.91],["Detect",67.12],["Close Combat",55.09]]},"Baxcalibur":{"n":"Baxcalibur","a":[["Thermal Exchange",98.15]],"i":[["Life Orb",70.92]],"s":[["Adamant",[2,32,0,0,0,32],44.27]],"m":[["Glaive Rush",97.21],["Ice Shard",91.75],["Protect",87.95],["Icicle Crash",71.1]]},"Lopunny-Mega":{"n":"Lopunny-Mega","a":[["Scrappy",100.0]],"i":[["Lopunnite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],83.09]],"m":[["Close Combat",99.09],["Fake Out",93.62],["Triple Axel",82.15],["Encore",53.16]]},"Kleavor":{"n":"Kleavor","a":[["Sharpness",96.66]],"i":[["Focus Sash",52.38]],"s":[["Jolly",[2,32,0,0,0,32],23.05]],"m":[["Stone Axe",96.57],["X-Scissor",85.25],["Close Combat",65.04],["Protect",56.09]]},"Clefable":{"n":"Clefable","a":[["Unaware",82.84]],"i":[["Sitrus Berry",50.86]],"s":[["Calm",[32,0,14,0,20,0],21.41]],"m":[["Moonblast",89.82],["Follow Me",84.14],["Protect",66.95],["Life Dew",39.7]]},"Goodra-Hisui":{"n":"Goodra-Hisui","a":[["Shell Armor",75.82]],"i":[["Leftovers",85.44]],"s":[["Modest",[21,0,5,30,0,10],36.72]],"m":[["Protect",76.9],["Flamethrower",56.98],["Flash Cannon",51.87],["Dragon Pulse",51.56]]},"Zoroark-Hisui":{"n":"Zoroark-Hisui","a":[["Illusion",100.0]],"i":[["Focus Sash",56.18]],"s":[["Timid",[2,0,0,32,0,32],50.56]],"m":[["Taunt",54.38],["Icy Wind",45.86],["Will-O-Wisp",41.26],["Bitter Malice",37.97]]},"Altaria":{"n":"Altaria","a":[["Cloud Nine",98.89]],"i":[["Haban Berry",42.98]],"s":[["Sassy",[32,0,9,0,25,0],19.99]],"m":[["Protect",86.01],["Will-O-Wisp",81.7],["Tailwind",52.26],["Perish Song",30.34]]},"Charizard-Mega-X":{"n":"Charizard-Mega-X","a":[["Tough Claws",100.0]],"i":[["Charizardite X",100.0]],"s":[["Jolly",[2,32,0,0,0,32],16.11]],"m":[["Protect",94.66],["Flare Blitz",75.23],["Dragon Claw",65.19],["Dragon Dance",52.88]]},"Mamoswine":{"n":"Mamoswine","a":[["Oblivious",96.53]],"i":[["Focus Sash",52.92]],"s":[["Adamant",[2,32,0,0,0,32],38.35]],"m":[["High Horsepower",91.04],["Icicle Crash",82.22],["Ice Shard",82.01],["Protect",80.13]]},"Raichu":{"n":"Raichu","a":[["Lightning Rod",99.19]],"i":[["Focus Sash",77.12]],"s":[["Timid",[2,0,0,32,0,32],51.27]],"m":[["Fake Out",97.67],["Charm",62.56],["Encore",56.75],["Thunderbolt",53.28]]},"Tsareena":{"n":"Tsareena","a":[["Queenly Majesty",99.44]],"i":[["Wide Lens",35.68]],"s":[["Jolly",[2,32,0,0,0,32],29.55]],"m":[["Triple Axel",93.11],["Power Whip",72.17],["Protect",54.28],["Low Kick",33.05]]},"Gliscor":{"n":"Gliscor","a":[["Hyper Cutter",98.65]],"i":[["Psychic Seed",65.08]],"s":[["Adamant",[15,25,0,0,0,26],20.95]],"m":[["High Horsepower",95.02],["Protect",94.56],["Acrobatics",78.8],["Tailwind",69.01]]},"Venusaur-Mega":{"n":"Venusaur-Mega","a":[["Thick Fat",100.0]],"i":[["Venusaurite",100.0]],"s":[["Bold",[32,0,23,0,8,3],12.09]],"m":[["Sludge Bomb",93.26],["Protect",80.64],["Earth Power",73.9],["Giga Drain",62.61]]},"Manectric-Mega":{"n":"Manectric-Mega","a":[["Intimidate",100.0]],"i":[["Manectite",100.0]],"s":[["Timid",[2,0,0,32,0,32],22.97]],"m":[["Protect",98.62],["Snarl",82.93],["Volt Switch",73.52],["Thunderbolt",67.5]]},"Houndstone":{"n":"Houndstone","a":[["Sand Rush",96.74]],"i":[["Life Orb",80.97]],"s":[["Adamant",[2,29,7,0,0,28],46.91]],"m":[["Last Respects",95.98],["Protect",93.94],["Substitute",73.56],["Play Rough",43.5]]},"Blaziken":{"n":"Blaziken","a":[["Speed Boost",99.95]],"i":[["Focus Sash",51.13]],"s":[["Modest",[2,0,0,32,0,32],28.87]],"m":[["Protect",53.58],["Aura Sphere",51.93],["Heat Wave",49.74],["Detect",46.1]]},"Starmie-Mega":{"n":"Starmie-Mega","a":[["Huge Power",100.0]],"i":[["Starminite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],36.62]],"m":[["Protect",93.28],["Liquidation",82.83],["Expanding Force",54.44],["Flip Turn",50.12]]},"Overqwil":{"n":"Overqwil","a":[["Intimidate",46.41]],"i":[["Leftovers",56.48]],"s":[["Adamant",[1,32,0,0,1,32],26.17]],"m":[["Throat Chop",79.05],["Minimize",56.9],["Stockpile",55.52],["Protect",44.29]]},"Meowscarada":{"n":"Meowscarada","a":[["Protean",82.0]],"i":[["Choice Scarf",42.87]],"s":[["Jolly",[2,32,0,0,0,32],50.65]],"m":[["Flower Trick",95.34],["Knock Off",77.75],["Triple Axel",60.42],["U-turn",46.12]]},"Empoleon":{"n":"Empoleon","a":[["Competitive",98.68]],"i":[["Chople Berry",48.58]],"s":[["Modest",[32,0,0,19,0,15],35.41]],"m":[["Flash Cannon",83.15],["Ice Beam",80.93],["Protect",57.7],["Hydro Pump",48.13]]},"Alakazam-Mega":{"n":"Alakazam-Mega","a":[["Trace",100.0]],"i":[["Alakazite",100.0]],"s":[["Timid",[2,0,0,32,0,32],41.9]],"m":[["Expanding Force",97.69],["Protect",92.2],["Focus Blast",44.84],["Dazzling Gleam",35.34]]},"Toxtricity":{"n":"Toxtricity","a":[["Punk Rock",91.56]],"i":[["Choice Scarf",42.87]],"s":[["Timid",[2,0,0,32,0,32],46.43]],"m":[["Overdrive",95.85],["Sludge Bomb",87.59],["Boomburst",64.68],["Protect",55.24]]},"Araquanid":{"n":"Araquanid","a":[["Water Bubble",99.54]],"i":[["Mystic Water",47.82]],"s":[["Adamant",[32,32,0,0,2,0],20.87]],"m":[["Liquidation",93.11],["Wide Guard",86.07],["Protect",70.23],["Leech Life",58.08]]},"Staraptor":{"n":"Staraptor","a":[["Intimidate",88.48]],"i":[["Choice Scarf",97.28]],"s":[["Jolly",[32,2,0,0,0,32],31.66]],"m":[["Final Gambit",98.03],["Close Combat",80.13],["Brave Bird",79.4],["U-turn",75.19]]},"Drampa":{"n":"Drampa","a":[["Cloud Nine",96.55]],"i":[["Life Orb",27.74]],"s":[["Quiet",[32,0,2,32,0,0],35.75]],"m":[["Protect",89.79],["Flamethrower",58.61],["Draco Meteor",53.07],["Thunderbolt",45.68]]},"Samurott-Hisui":{"n":"Samurott-Hisui","a":[["Sharpness",99.85]],"i":[["Focus Sash",33.4]],"s":[["Adamant",[2,32,0,0,0,32],49.82]],"m":[["Sacred Sword",86.5],["Aqua Cutter",66.84],["Ceaseless Edge",66.08],["Protect",40.9]]},"Altaria-Mega":{"n":"Altaria-Mega","a":[["Pixilate",100.0]],"i":[["Altarianite",100.0]],"s":[["Modest",[31,0,10,3,14,8],12.16]],"m":[["Protect",87.46],["Hyper Voice",84.26],["Tailwind",58.36],["Dragon Pulse",36.52]]},"Chesnaught-Mega":{"n":"Chesnaught-Mega","a":[["Bulletproof",100.0]],"i":[["Chesnaughtite",100.0]],"s":[["Impish",[31,0,28,0,0,7],29.19]],"m":[["Spiky Shield",76.73],["Body Press",60.85],["Wide Guard",51.58],["Drain Punch",39.1]]},"Klefki":{"n":"Klefki","a":[["Prankster",100.0]],"i":[["Light Clay",81.55]],"s":[["Bold",[32,0,13,0,21,0],32.5]],"m":[["Light Screen",88.84],["Reflect",83.23],["Dazzling Gleam",66.26],["Rain Dance",63.54]]},"Rhyperior":{"n":"Rhyperior","a":[["Solid Rock",88.46]],"i":[["Life Orb",89.34]],"s":[["Brave",[29,32,0,0,5,0],68.99]],"m":[["Rock Slide",98.6],["High Horsepower",97.61],["Protect",96.3],["Ice Punch",86.38]]},"Umbreon":{"n":"Umbreon","a":[["Inner Focus",94.63]],"i":[["Leftovers",41.45]],"s":[["Bold",[32,0,32,0,2,0],16.27]],"m":[["Foul Play",97.09],["Snarl",76.67],["Yawn",64.76],["Protect",38.72]]},"Tinkaton":{"n":"Tinkaton","a":[["Mold Breaker",84.97]],"i":[["Occa Berry",29.19]],"s":[["Jolly",[32,0,2,0,0,32],19.44]],"m":[["Gigaton Hammer",99.46],["Fake Out",91.08],["Encore",70.04],["Protect",45.75]]},"Vanilluxe":{"n":"Vanilluxe","a":[["Snow Warning",99.5]],"i":[["Choice Scarf",64.06]],"s":[["Timid",[2,0,0,32,0,32],14.58]],"m":[["Blizzard",97.65],["Freeze-Dry",95.09],["Icy Wind",57.82],["Sheer Cold",38.99]]},"Kangaskhan":{"n":"Kangaskhan","a":[["Scrappy",98.93]],"i":[["Silk Scarf",69.59]],"s":[["Brave",[32,32,1,0,1,0],31.28]],"m":[["Nothing",128.54],["Fake Out",100.0],["Last Resort",64.3],["Double-Edge",34.28]]},"Dragalge-Mega":{"n":"Dragalge-Mega","a":[["Regenerator",100.0]],"i":[["Dragalgite",100.0]],"s":[["Quiet",[32,0,0,32,2,0],19.08]],"m":[["Protect",95.83],["Sludge Bomb",91.05],["Draco Meteor",88.8],["Flip Turn",23.1]]},"Gyarados-Mega":{"n":"Gyarados-Mega","a":[["Mold Breaker",100.0]],"i":[["Gyaradosite",100.0]],"s":[["Adamant",[24,16,0,0,0,26],41.58]],"m":[["Waterfall",99.09],["Protect",95.74],["Dragon Dance",90.06],["Crunch",89.31]]},"Slowbro-Mega":{"n":"Slowbro-Mega","a":[["Shell Armor",100.0]],"i":[["Slowbronite",100.0]],"s":[["Calm",[31,0,0,0,20,15],11.61]],"m":[["Slack Off",58.11],["Trick Room",55.61],["Body Press",52.08],["Stored Power",46.49]]},"Salamence":{"n":"Salamence","a":[["Intimidate",98.98]],"i":[["Haban Berry",27.45]],"s":[["Timid",[1,0,0,32,1,32],23.25]],"m":[["Draco Meteor",82.49],["Tailwind",78.61],["Protect",72.36],["Flamethrower",46.2]]},"Chandelure":{"n":"Chandelure","a":[["Flash Fire",94.33]],"i":[["Focus Sash",70.31]],"s":[["Quiet",[32,0,1,32,1,0],39.02]],"m":[["Shadow Ball",97.03],["Heat Wave",96.76],["Trick Room",82.55],["Protect",79.12]]},"Greninja-Mega":{"n":"Greninja-Mega","a":[["Protean",100.0]],"i":[["Greninjite",100.0]],"s":[["Timid",[2,0,0,32,0,32],44.26]],"m":[["Dark Pulse",73.84],["Ice Beam",69.2],["Protect",67.13],["Rock Slide",30.62]]},"Oranguru":{"n":"Oranguru","a":[["Inner Focus",71.11]],"i":[["Colbur Berry",37.64]],"s":[["Relaxed",[32,0,32,0,2,0],17.75]],"m":[["Trick Room",98.47],["Instruct",96.54],["Psychic",48.04],["Protect",43.18]]},"Sirfetch'd":{"n":"Sirfetch'd","a":[["Scrappy",99.66]],"i":[["Leek",87.41]],"s":[["Adamant",[32,32,0,0,2,0],40.42]],"m":[["Close Combat",90.73],["Meteor Assault",81.19],["Feint",52.55],["Protect",49.56]]},"Pincurchin":{"n":"Pincurchin","a":[["Electric Surge",97.22]],"i":[["Magnet",40.36]],"s":[["Quiet",[32,0,0,32,2,0],39.26]],"m":[["Rising Voltage",90.41],["Protect",83.02],["Sucker Punch",65.57],["Scald",44.18]]},"Skarmory-Mega":{"n":"Skarmory-Mega","a":[["Stalwart",100.0]],"i":[["Skarmorite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],45.38]],"m":[["Protect",94.51],["Iron Head",93.73],["Brave Bird",90.99],["Tailwind",35.1]]},"Audino":{"n":"Audino","a":[["Healer",72.55]],"i":[["Mental Herb",68.24]],"s":[["Sassy",[32,0,2,0,32,0],27.58]],"m":[["Simple Beam",90.43],["Trick Room",90.27],["Protect",71.1],["Heal Pulse",63.69]]},"Bellibolt":{"n":"Bellibolt","a":[["Electromorphosis",99.91]],"i":[["Sitrus Berry",52.05]],"s":[["Quiet",[28,0,14,1,23,0],33.98]],"m":[["Protect",91.05],["Parabolic Charge",86.56],["Soak",77.02],["Thunderbolt",73.99]]},"Palafin":{"n":"Palafin","a":[["Zero to Hero",100.0]],"i":[["Choice Scarf",33.8]],"s":[["Jolly",[2,32,0,0,0,32],20.42]],"m":[["Wave Crash",85.78],["Close Combat",63.29],["Jet Punch",60.71],["Flip Turn",59.16]]},"Chandelure-Mega":{"n":"Chandelure-Mega","a":[["Infiltrator",100.0]],"i":[["Chandelurite",100.0]],"s":[["Timid",[2,0,0,32,0,32],18.28]],"m":[["Shadow Ball",95.67],["Protect",93.48],["Heat Wave",92.13],["Trick Room",31.01]]},"Azumarill":{"n":"Azumarill","a":[["Huge Power",97.22]],"i":[["Sitrus Berry",85.83]],"s":[["Adamant",[19,30,0,0,0,17],38.96]],"m":[["Play Rough",97.34],["Aqua Jet",96.56],["Belly Drum",83.33],["Protect",54.47]]},"Skeledirge":{"n":"Skeledirge","a":[["Unaware",98.42]],"i":[["Colbur Berry",45.61]],"s":[["Bold",[32,0,9,0,9,16],41.12]],"m":[["Torch Song",98.57],["Shadow Ball",80.59],["Slack Off",73.7],["Earth Power",65.46]]},"Inteleon":{"n":"Inteleon","a":[["Sniper",96.28]],"i":[["Scope Lens",54.68]],"s":[["Timid",[2,0,0,32,0,32],51.5]],"m":[["Snipe Shot",98.81],["Protect",90.35],["Ice Beam",78.24],["Focus Energy",47.21]]},"Swampert":{"n":"Swampert","a":[["Torrent",79.28]],"i":[["Leftovers",42.53]],"s":[["Adamant",[32,8,14,0,12,0],14.36]],"m":[["Protect",62.85],["High Horsepower",62.85],["Wide Guard",60.85],["Yawn",60.16]]},"Slowking-Galar":{"n":"Slowking-Galar","a":[["Regenerator",62.57]],"i":[["Sitrus Berry",22.82]],"s":[["Quiet",[32,0,0,32,2,0],9.47]],"m":[["Trick Room",78.9],["Sludge Bomb",66.3],["Expanding Force",47.06],["Chilly Reception",43.28]]},"Vileplume":{"n":"Vileplume","a":[["Chlorophyll",98.09]],"i":[["Focus Sash",88.77]],"s":[["Timid",[2,0,0,32,0,32],67.25]],"m":[["After You",95.97],["Sleep Powder",91.76],["Sludge Bomb",87.74],["Energy Ball",56.22]]},"Weavile":{"n":"Weavile","a":[["Pickpocket",75.31]],"i":[["Focus Sash",78.54]],"s":[["Jolly",[2,32,0,0,0,32],69.04]],"m":[["Fake Out",87.1],["Knock Off",85.28],["Ice Spinner",63.86],["Protect",38.91]]},"Scrafty-Mega":{"n":"Scrafty-Mega","a":[["Intimidate",100.0]],"i":[["Scraftinite",100.0]],"s":[["Brave",[32,32,0,0,2,0],15.53]],"m":[["Knock Off",76.95],["Fake Out",74.42],["Drain Punch",52.17],["Close Combat",46.96]]},"Arcanine":{"n":"Arcanine","a":[["Intimidate",97.59]],"i":[["Sitrus Berry",86.18]],"s":[["Timid",[11,0,0,29,0,26],17.06]],"m":[["Protect",95.51],["Flare Blitz",65.43],["Will-O-Wisp",49.91],["Extreme Speed",49.71]]},"Clefable-Mega":{"n":"Clefable-Mega","a":[["Magic Bounce",100.0]],"i":[["Clefablite",100.0]],"s":[["Bold",[32,0,27,0,7,0],12.74]],"m":[["Moonblast",84.69],["Follow Me",82.41],["Protect",82.21],["Flamethrower",39.12]]},"Audino-Mega":{"n":"Audino-Mega","a":[["Healer",100.0]],"i":[["Audinite",100.0]],"s":[["Relaxed",[32,0,24,0,10,0],59.57]],"m":[["Trick Room",85.5],["Simple Beam",84.52],["Life Dew",66.54],["Yawn",59.02]]},"Gengar":{"n":"Gengar","a":[["Cursed Body",100.0]],"i":[["Focus Sash",84.21]],"s":[["Quiet",[32,0,2,32,0,0],27.27]],"m":[["Sludge Bomb",93.79],["Shadow Ball",93.72],["Trick Room",49.18],["Psychic",40.13]]},"Alcremie":{"n":"Alcremie","a":[["Sweet Veil",67.3]],"i":[["Rocky Helmet",53.17]],"s":[["Bold",[32,0,32,0,2,0],45.39]],"m":[["Decorate",99.43],["Dazzling Gleam",87.57],["Helping Hand",71.65],["Mystical Fire",68.53]]},"Drampa-Mega":{"n":"Drampa-Mega","a":[["Berserk",100.0]],"i":[["Drampanite",100.0]],"s":[["Quiet",[32,0,0,32,2,0],25.9]],"m":[["Protect",71.63],["Hyper Voice",62.48],["Dragon Pulse",59.65],["Earth Power",56.01]]},"Spiritomb":{"n":"Spiritomb","a":[["Infiltrator",88.4]],"i":[["Roseli Berry",75.6]],"s":[["Relaxed",[2,0,32,0,32,0],52.01]],"m":[["Trick Room",99.26],["Will-O-Wisp",72.27],["Snarl",69.41],["Pain Split",66.01]]},"Houndoom-Mega":{"n":"Houndoom-Mega","a":[["Solar Power",100.0]],"i":[["Houndoominite",100.0]],"s":[["Modest",[2,0,0,32,0,32],28.09]],"m":[["Protect",99.21],["Heat Wave",98.81],["Dark Pulse",96.7],["Overheat",54.03]]},"Abomasnow-Mega":{"n":"Abomasnow-Mega","a":[["Snow Warning",100.0]],"i":[["Abomasite",100.0]],"s":[["Quiet",[32,0,2,32,0,0],39.69]],"m":[["Blizzard",93.46],["Protect",90.15],["Earth Power",67.66],["Energy Ball",66.73]]},"Clawitzer":{"n":"Clawitzer","a":[["Mega Launcher",100.0]],"i":[["Life Orb",43.03]],"s":[["Modest",[11,0,0,32,0,23],25.76]],"m":[["Water Pulse",88.13],["Protect",77.11],["Aura Sphere",67.46],["Dark Pulse",44.43]]},"Ditto":{"n":"Ditto","a":[["Imposter",98.57]],"i":[["Sitrus Berry",53.26]],"s":[["Bold",[32,0,32,0,2,0],67.04]],"m":[["Nothing",300.0],["Transform",100.0]]},"Noivern":{"n":"Noivern","a":[["Telepathy",45.84]],"i":[["Focus Sash",48.21]],"s":[["Timid",[2,0,0,32,0,32],55.33]],"m":[["Tailwind",94.99],["Draco Meteor",81.48],["Protect",76.18],["Hurricane",23.02]]},"Scizor":{"n":"Scizor","a":[["Technician",99.86]],"i":[["Life Orb",69.44]],"s":[["Adamant",[32,32,0,0,2,0],47.06]],"m":[["Bullet Punch",99.48],["Protect",95.56],["Bug Bite",88.63],["Swords Dance",69.88]]},"Aggron-Mega":{"n":"Aggron-Mega","a":[["Filter",100.0]],"i":[["Aggronite",100.0]],"s":[["Careful",[32,2,0,0,32,0],21.1]],"m":[["Body Press",98.38],["Protect",90.76],["Heavy Slam",83.28],["Iron Defense",75.46]]},"Mr. Mime":{"n":"Mr. Mime","a":[["Soundproof",92.13]],"i":[["Sitrus Berry",38.42]],"s":[["Modest",[2,0,0,32,0,32],36.78]],"m":[["Fake Out",93.93],["Dazzling Gleam",75.6],["Wide Guard",75.1],["Expanding Force",42.57]]},"Sableye-Mega":{"n":"Sableye-Mega","a":[["Magic Bounce",100.0]],"i":[["Sablenite",100.0]],"s":[["Careful",[32,0,19,0,15,0],46.12]],"m":[["Recover",92.11],["Psych Up",88.89],["Night Shade",70.2],["Knock Off",48.41]]},"Excadrill-Mega":{"n":"Excadrill-Mega","a":[["Piercing Drill",100.0]],"i":[["Excadrite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],40.64]],"m":[["Protect",97.75],["Iron Head",97.33],["High Horsepower",92.12],["Rock Slide",69.18]]},"Ampharos-Mega":{"n":"Ampharos-Mega","a":[["Mold Breaker",100.0]],"i":[["Ampharosite",100.0]],"s":[["Quiet",[32,0,0,32,2,0],22.96]],"m":[["Dragon Pulse",97.82],["Protect",96.37],["Thunderbolt",76.87],["Parabolic Charge",24.93]]},"Metagross":{"n":"Metagross","a":[["Clear Body",100.0]],"i":[["Life Orb",44.91]],"s":[["Adamant",[2,32,0,0,0,32],14.86]],"m":[["Psychic Fangs",80.65],["Protect",71.0],["Iron Head",41.8],["Bullet Punch",32.8]]},"Krookodile":{"n":"Krookodile","a":[["Intimidate",87.23]],"i":[["Choice Scarf",55.4]],"s":[["Jolly",[2,32,0,0,0,32],18.23]],"m":[["High Horsepower",82.36],["Knock Off",48.8],["Rock Slide",46.42],["Earthquake",41.28]]},"Steelix-Mega":{"n":"Steelix-Mega","a":[["Sand Force",100.0]],"i":[["Steelixite",100.0]],"s":[["Brave",[32,32,0,0,2,0],38.47]],"m":[["High Horsepower",79.3],["Heavy Slam",76.12],["Protect",71.42],["Wide Guard",63.88]]},"Crabominable-Mega":{"n":"Crabominable-Mega","a":[["Iron Fist",100.0]],"i":[["Crabominite",100.0]],"s":[["Brave",[32,32,0,0,2,0],57.68]],"m":[["Protect",91.09],["Ice Hammer",86.01],["Drain Punch",85.04],["Mach Punch",48.51]]},"Gallade-Mega":{"n":"Gallade-Mega","a":[["Inner Focus",100.0]],"i":[["Galladite",100.0]],"s":[["Adamant",[32,32,2,0,0,0],41.9]],"m":[["Protect",94.72],["Psycho Cut",76.82],["Sacred Sword",62.36],["Night Slash",35.21]]},"Slurpuff":{"n":"Slurpuff","a":[["Unburden",99.76]],"i":[["Psychic Seed",67.39]],"s":[["Timid",[32,0,0,2,0,32],29.61]],"m":[["After You",76.36],["Dazzling Gleam",60.25],["Fake Tears",43.91],["Flamethrower",39.55]]},"Jolteon":{"n":"Jolteon","a":[["Volt Absorb",85.25]],"i":[["Focus Sash",57.65]],"s":[["Timid",[1,0,1,32,0,32],37.36]],"m":[["Detect",51.92],["Thunderbolt",51.4],["Sunny Day",46.84],["Eerie Impulse",36.48]]},"Golurk-Mega":{"n":"Golurk-Mega","a":[["Unseen Fist",100.0]],"i":[["Golurkite",100.0]],"s":[["Brave",[32,32,0,0,2,0],25.88]],"m":[["Poltergeist",91.78],["Headlong Rush",82.46],["Protect",80.86],["Ice Punch",58.84]]},"Malamar-Mega":{"n":"Malamar-Mega","a":[["Contrary",100.0]],"i":[["Malamarite",100.0]],"s":[["Sassy",[32,0,2,0,32,0],48.93]],"m":[["Superpower",98.46],["Psych Up",51.66],["Rest",50.02],["Stored Power",46.05]]},"Malamar":{"n":"Malamar","a":[["Contrary",100.0]],"i":[["Choice Scarf",41.75]],"s":[["Jolly",[32,2,0,0,0,32],15.93]],"m":[["Superpower",91.13],["Skill Swap",58.49],["Knock Off",55.54],["Psycho Cut",41.6]]},"Tauros-Paldea-Aqua":{"n":"Tauros-Paldea-Aqua","a":[["Intimidate",85.53]],"i":[["Focus Sash",47.22]],"s":[["Adamant",[2,32,0,0,0,32],45.34]],"m":[["Close Combat",92.83],["Protect",85.87],["Raging Bull",64.44],["Aqua Jet",45.53]]},"Meowstic":{"n":"Meowstic","a":[["Prankster",96.85]],"i":[["Mental Herb",40.32]],"s":[["Modest",[32,0,11,17,6,0],28.72]],"m":[["Fake Out",70.67],["Rain Dance",51.25],["Psychic",43.04],["Quick Guard",37.19]]},"Squawkabilly":{"n":"Squawkabilly","a":[["Intimidate",95.26]],"i":[["Choice Scarf",82.89]],"s":[["Jolly",[32,2,0,0,0,32],53.14]],"m":[["Parting Shot",87.26],["Final Gambit",86.11],["Brave Bird",44.06],["U-turn",36.33]]},"Espeon":{"n":"Espeon","a":[["Magic Bounce",99.95]],"i":[["Grassy Seed",41.19]],"s":[["Relaxed",[32,0,32,0,2,0],40.18]],"m":[["Protect",84.84],["Expanding Force",75.27],["Trick Room",49.88],["Power Gem",48.63]]},"Cinderace":{"n":"Cinderace","a":[["Libero",87.09]],"i":[["Choice Scarf",33.31]],"s":[["Jolly",[2,32,0,0,0,32],33.19]],"m":[["Pyro Ball",94.49],["U-turn",51.52],["Protect",42.53],["High Jump Kick",40.79]]},"Alakazam":{"n":"Alakazam","a":[["Inner Focus",84.28]],"i":[["Focus Sash",90.87]],"s":[["Timid",[2,0,0,32,0,32],88.6]],"m":[["Speed Swap",86.27],["Expanding Force",79.42],["Protect",78.38],["Trick Room",66.79]]},"Wyrdeer":{"n":"Wyrdeer","a":[["Intimidate",97.56]],"i":[["Sitrus Berry",31.56]],"s":[["Sassy",[27,0,0,7,32,0],18.67]],"m":[["Trick Room",89.32],["Skill Swap",89.08],["Earth Power",50.46],["Expanding Force",34.79]]},"Slowking":{"n":"Slowking","a":[["Regenerator",74.2]],"i":[["Life Orb",53.14]],"s":[["Quiet",[29,0,5,32,0,0],36.24]],"m":[["Trick Room",94.62],["Scald",72.68],["Expanding Force",51.7],["Flamethrower",43.33]]},"Scrafty":{"n":"Scrafty","a":[["Intimidate",98.05]],"i":[["Sitrus Berry",21.0]],"s":[["Impish",[32,32,0,0,0,0],11.68]],"m":[["Fake Out",86.53],["Knock Off",77.98],["Protect",51.13],["Close Combat",47.53]]},"Perrserker":{"n":"Perrserker","a":[["Steely Spirit",88.96]],"i":[["Focus Sash",34.63]],"s":[["Adamant",[32,32,0,0,2,0],20.94]],"m":[["Fake Out",98.62],["Iron Head",87.5],["Helping Hand",63.16],["Protect",58.16]]},"Vaporeon":{"n":"Vaporeon","a":[["Water Absorb",99.9]],"i":[["Rocky Helmet",43.67]],"s":[["Bold",[32,0,32,0,1,1],43.32]],"m":[["Yawn",80.13],["Detect",76.34],["Scald",58.62],["Fake Tears",43.32]]},"Beedrill-Mega":{"n":"Beedrill-Mega","a":[["Adaptability",100.0]],"i":[["Beedrillite",100.0]],"s":[["Jolly",[1,32,0,0,1,32],34.41]],"m":[["Poison Jab",99.78],["Protect",96.67],["U-turn",93.04],["Drill Run",45.54]]},"Heliolisk":{"n":"Heliolisk","a":[["Solar Power",47.85]],"i":[["Choice Scarf",55.54]],"s":[["Timid",[2,0,0,32,0,32],45.03]],"m":[["Hyper Voice",67.16],["Shed Tail",51.97],["Electroweb",50.02],["Thunderbolt",33.48]]},"Infernape":{"n":"Infernape","a":[["Blaze",79.72]],"i":[["Focus Sash",81.68]],"s":[["Timid",[2,0,0,32,0,32],55.97]],"m":[["Fake Out",90.64],["Aura Sphere",69.41],["Heat Wave",62.82],["Encore",50.6]]},"Scizor-Mega":{"n":"Scizor-Mega","a":[["Technician",100.0]],"i":[["Scizorite",100.0]],"s":[["Adamant",[32,32,0,0,2,0],37.0]],"m":[["Bullet Punch",97.76],["Protect",76.45],["Bug Bite",73.14],["Swords Dance",69.71]]},"Liepard":{"n":"Liepard","a":[["Prankster",99.31]],"i":[["Focus Sash",69.51]],"s":[["Timid",[32,0,1,0,1,32],34.95]],"m":[["Fake Out",79.25],["Encore",75.52],["Snarl",66.41],["Rain Dance",44.21]]},"Arboliva":{"n":"Arboliva","a":[["Seed Sower",72.16]],"i":[["Grassy Seed",57.17]],"s":[["Quiet",[32,0,0,32,2,0],52.8]],"m":[["Protect",95.22],["Giga Drain",90.57],["Earth Power",81.37],["Hyper Voice",65.23]]},"Floette-Eternal":{"n":"Floette-Eternal","a":[["Flower Veil",99.72]],"i":[["Choice Scarf",67.58]],"s":[["Modest",[2,0,0,32,0,32],60.34]],"m":[["Dazzling Gleam",96.28],["Light of Ruin",78.31],["Moonblast",70.9],["Trick",39.12]]},"Eelektross-Mega":{"n":"Eelektross-Mega","a":[["Eelevate",100.0]],"i":[["Eelektrossite",100.0]],"s":[["Timid",[3,0,0,32,0,31],18.18]],"m":[["Protect",95.98],["Thunderbolt",62.73],["Giga Drain",38.12],["Flamethrower",32.79]]},"Hawlucha":{"n":"Hawlucha","a":[["Unburden",97.64]],"i":[["Electric Seed",48.68]],"s":[["Adamant",[2,32,0,0,0,32],25.0]],"m":[["Acrobatics",92.8],["Close Combat",77.27],["Protect",48.84],["Coaching",40.48]]},"Barbaracle-Mega":{"n":"Barbaracle-Mega","a":[["Tough Claws",100.0]],"i":[["Barbaracite",100.0]],"s":[["Adamant",[10,30,2,0,0,24],31.29]],"m":[["Protect",97.35],["Close Combat",95.51],["Rock Slide",94.63],["Shell Smash",60.73]]},"Orthworm":{"n":"Orthworm","a":[["Earth Eater",100.0]],"i":[["Sitrus Berry",83.13]],"s":[["Sassy",[31,0,4,0,31,0],52.8]],"m":[["Body Press",93.58],["Shed Tail",92.5],["Helping Hand",65.71],["Metal Sound",52.8]]},"Toxicroak":{"n":"Toxicroak","a":[["Dry Skin",98.03]],"i":[["Focus Sash",67.64]],"s":[["Adamant",[2,32,0,0,0,32],63.62]],"m":[["Sucker Punch",85.1],["Close Combat",83.33],["Gunk Shot",74.84],["Protect",65.72]]},"Gyarados":{"n":"Gyarados","a":[["Intimidate",98.39]],"i":[["Sitrus Berry",49.91]],"s":[["Jolly",[4,21,0,0,17,24],31.26]],"m":[["Waterfall",97.86],["Power Whip",54.57],["Dragon Dance",49.46],["Protect",45.78]]},"Blastoise":{"n":"Blastoise","a":[["Torrent",68.95]],"i":[["Eject Button",51.8]],"s":[["Quiet",[32,0,2,32,0,0],57.43]],"m":[["Fake Out",83.8],["Muddy Water",67.08],["Ice Beam",64.29],["Helping Hand",58.65]]},"Persian-Alola":{"n":"Persian-Alola","a":[["Fur Coat",96.68]],"i":[["Chople Berry",65.96]],"s":[["Timid",[32,0,2,0,0,32],25.78]],"m":[["Fake Out",92.27],["Parting Shot",90.63],["Icy Wind",64.56],["Fake Tears",57.41]]},"Feraligatr-Mega":{"n":"Feraligatr-Mega","a":[["Dragonize",100.0]],"i":[["Feraligite",100.0]],"s":[["Adamant",[32,32,0,0,0,2],25.59]],"m":[["Protect",98.18],["Liquidation",89.67],["Double-Edge",66.6],["Dragon Dance",42.92]]},"Mudsdale":{"n":"Mudsdale","a":[["Inner Focus",69.24]],"i":[["Life Orb",33.44]],"s":[["Brave",[32,32,0,0,2,0],22.27]],"m":[["High Horsepower",86.24],["Protect",78.58],["Heavy Slam",70.33],["Rock Slide",67.2]]},"Greninja":{"n":"Greninja","a":[["Protean",86.68]],"i":[["Choice Scarf",36.18]],"s":[["Modest",[2,0,0,32,0,32],43.48]],"m":[["Dark Pulse",74.5],["Ice Beam",51.19],["Icy Wind",44.15],["Water Shuriken",39.31]]},"Decidueye-Hisui":{"n":"Decidueye-Hisui","a":[["Scrappy",99.9]],"i":[["Scope Lens",40.88]],"s":[["Brave",[32,32,2,0,0,0],20.67]],"m":[["Leaf Blade",96.6],["Triple Arrows",87.37],["Protect",84.47],["Sucker Punch",30.81]]},"Hydrapple":{"n":"Hydrapple","a":[["Regenerator",93.6]],"i":[["Life Orb",73.45]],"s":[["Quiet",[27,0,0,32,7,0],55.42]],"m":[["Protect",94.26],["Fickle Beam",76.27],["Energy Ball",68.32],["Pollen Puff",61.11]]},"Banette-Mega":{"n":"Banette-Mega","a":[["Prankster",100.0]],"i":[["Banettite",100.0]],"s":[["Adamant",[32,32,0,0,0,2],43.46]],"m":[["Poltergeist",84.4],["Destiny Bond",74.42],["Encore",59.92],["Shadow Sneak",53.37]]},"Pikachu":{"n":"Pikachu","a":[["Lightning Rod",99.38]],"i":[["Focus Sash",80.41]],"s":[["Jolly",[0,0,2,0,32,32],58.44]],"m":[["Fake Out",99.21],["Nuzzle",83.81],["Endeavor",80.1],["Helping Hand",80.04]]},"Golisopod":{"n":"Golisopod","a":[["Emergency Exit",100.0]],"i":[["Sitrus Berry",49.3]],"s":[["Adamant",[32,32,0,0,0,2],31.08]],"m":[["Leech Life",91.45],["Wide Guard",80.14],["Aqua Jet",52.01],["First Impression",50.15]]},"Pidgeot-Mega":{"n":"Pidgeot-Mega","a":[["No Guard",100.0]],"i":[["Pidgeotite",100.0]],"s":[["Timid",[2,0,0,32,0,32],41.14]],"m":[["Hurricane",100.0],["Protect",95.33],["Tailwind",81.71],["Heat Wave",80.19]]},"Serperior":{"n":"Serperior","a":[["Contrary",99.49]],"i":[["Leftovers",61.9]],"s":[["Modest",[32,0,0,0,2,32],31.2]],"m":[["Leaf Storm",99.6],["Protect",92.96],["Dragon Pulse",82.53],["Synthesis",41.9]]},"Salazzle":{"n":"Salazzle","a":[["Corrosion",60.94]],"i":[["Focus Sash",86.35]],"s":[["Timid",[2,0,0,32,0,32],39.48]],"m":[["Fake Out",93.26],["Overheat",70.23],["Sludge Bomb",67.29],["Encore",61.05]]},"Glalie-Mega":{"n":"Glalie-Mega","a":[["Refrigerate",100.0]],"i":[["Glalitite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],45.9]],"m":[["Protect",95.51],["Explosion",89.76],["Body Slam",47.0],["Freeze-Dry",30.38]]},"Scolipede":{"n":"Scolipede","a":[["Speed Boost",99.97]],"i":[["Grassy Seed",51.28]],"s":[["Careful",[32,0,2,0,32,0],51.3]],"m":[["Protect",99.75],["Swords Dance",65.82],["Baton Pass",65.45],["Poison Jab",58.48]]},"Gardevoir":{"n":"Gardevoir","a":[["Telepathy",56.58]],"i":[["Choice Scarf",30.11]],"s":[["Bold",[32,0,30,3,0,0],27.21]],"m":[["Moonblast",73.78],["Protect",60.5],["Psychic",53.21],["Trick Room",34.72]]},"Lucario-Mega":{"n":"Lucario-Mega","a":[["Adaptability",100.0]],"i":[["Lucarionite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],24.44]],"m":[["Protect",62.13],["Close Combat",60.89],["Meteor Mash",54.96],["Detect",34.14]]},"Charizard":{"n":"Charizard","a":[["Solar Power",96.74]],"i":[["Choice Scarf",66.44]],"s":[["Timid",[2,0,0,32,0,32],47.05]],"m":[["Heat Wave",95.94],["Solar Beam",84.06],["Weather Ball",48.59],["Ancient Power",40.65]]},"Victreebel-Mega":{"n":"Victreebel-Mega","a":[["Innards Out",100.0]],"i":[["Victreebelite",100.0]],"s":[["Modest",[32,0,1,10,1,22],36.4]],"m":[["Protect",90.54],["Sludge Bomb",89.5],["Sleep Powder",73.88],["Giga Drain",60.35]]},"Torterra":{"n":"Torterra","a":[["Shell Armor",87.47]],"i":[["Life Orb",29.12]],"s":[["Brave",[32,32,0,0,2,0],30.56]],"m":[["Wood Hammer",76.3],["Headlong Rush",55.64],["Protect",50.68],["Wide Guard",48.51]]},"Aurorus":{"n":"Aurorus","a":[["Snow Warning",82.42]],"i":[["Never-Melt Ice",76.81]],"s":[["Modest",[19,0,12,32,3,0],67.6]],"m":[["Protect",97.72],["Ancient Power",86.66],["Blizzard",82.63],["Freeze-Dry",77.59]]},"Conkeldurr":{"n":"Conkeldurr","a":[["Iron Fist",62.46]],"i":[["Life Orb",42.63]],"s":[["Brave",[32,32,0,0,2,0],44.19]],"m":[["Drain Punch",75.7],["Ice Punch",67.2],["Wide Guard",47.47],["Poison Jab",38.44]]},"Rotom-Mow":{"n":"Rotom-Mow","a":[["Levitate",100.0]],"i":[["Choice Scarf",84.05]],"s":[["Timid",[32,0,1,0,1,32],59.02]],"m":[["Leaf Storm",99.96],["Volt Switch",87.06],["Trick",74.69],["Electroweb",73.51]]},"Steelix":{"n":"Steelix","a":[["Sturdy",93.85]],"i":[["White Herb",31.56]],"s":[["Careful",[28,32,0,0,2,4],32.32]],"m":[["Protect",96.64],["Body Press",90.16],["Wide Guard",67.89],["High Horsepower",63.75]]},"Aromatisse":{"n":"Aromatisse","a":[["Aroma Veil",99.46]],"i":[["Chesto Berry",48.12]],"s":[["Bold",[32,0,18,0,0,16],48.12]],"m":[["Moonblast",86.29],["Psych Up",48.14],["Rest",48.13],["Nasty Plot",48.12]]},"Glaceon":{"n":"Glaceon","a":[["Snow Cloak",94.99]],"i":[["Bright Powder",45.43]],"s":[["Modest",[31,0,0,32,3,0],23.73]],"m":[["Blizzard",85.33],["Freeze-Dry",84.77],["Protect",71.26],["Ice Shard",29.51]]},"Abomasnow":{"n":"Abomasnow","a":[["Snow Warning",99.65]],"i":[["Light Clay",43.06]],"s":[["Quiet",[27,0,0,32,4,3],38.54]],"m":[["Protect",91.88],["Blizzard",90.16],["Energy Ball",78.24],["Aurora Veil",54.02]]},"Flareon":{"n":"Flareon","a":[["Flash Fire",98.92]],"i":[["White Herb",89.01]],"s":[["Brave",[31,20,15,0,0,0],80.58]],"m":[["Flare Blitz",99.27],["Superpower",98.21],["Detect",81.09],["Roar",80.79]]},"Falinks-Mega":{"n":"Falinks-Mega","a":[["Defiant",100.0]],"i":[["Falinksite",100.0]],"s":[["Adamant",[6,32,0,0,0,28],15.31]],"m":[["Close Combat",92.26],["Protect",90.76],["No Retreat",79.31],["Rock Slide",70.42]]},"Lucario":{"n":"Lucario","a":[["Inner Focus",92.68]],"i":[["Focus Sash",44.5]],"s":[["Adamant",[2,32,0,0,0,32],38.29]],"m":[["Close Combat",74.92],["Meteor Mash",55.16],["Final Gambit",30.99],["Coaching",27.52]]},"Slowbro-Galar":{"n":"Slowbro-Galar","a":[["Quick Draw",90.05]],"i":[["Quick Claw",82.99]],"s":[["Quiet",[32,0,2,32,0,0],43.64]],"m":[["Shell Side Arm",91.18],["Psychic",52.28],["Ice Beam",50.68],["Flamethrower",48.67]]},"Garganacl":{"n":"Garganacl","a":[["Purifying Salt",89.63]],"i":[["Leftovers",51.41]],"s":[["Jolly",[31,0,3,0,32,0],12.72]],"m":[["Salt Cure",89.46],["Protect",68.64],["Wide Guard",61.64],["Recover",51.99]]},"Luxray":{"n":"Luxray","a":[["Intimidate",99.95]],"i":[["Life Orb",80.56]],"s":[["Adamant",[32,32,1,0,1,0],33.6]],"m":[["Ice Fang",87.95],["Superpower",82.69],["Wild Charge",62.4],["Volt Switch",46.57]]},"Cofagrigus":{"n":"Cofagrigus","a":[["Mummy",100.0]],"i":[["Leftovers",56.16]],"s":[["Sassy",[32,0,2,0,32,0],13.21]],"m":[["Trick Room",94.17],["Body Press",59.62],["Will-O-Wisp",58.84],["Shadow Ball",58.11]]},"Typhlosion":{"n":"Typhlosion","a":[["Flash Fire",99.27]],"i":[["Choice Scarf",67.13]],"s":[["Modest",[4,0,0,32,0,30],40.19]],"m":[["Eruption",90.03],["Heat Wave",89.73],["Scorching Sands",67.82],["Shadow Ball",39.99]]},"Mr. Rime":{"n":"Mr. Rime","a":[["Screen Cleaner",70.24]],"i":[["Focus Sash",34.6]],"s":[["Modest",[18,0,0,32,0,16],15.49]],"m":[["Fake Out",61.61],["Freeze-Dry",56.82],["Trick Room",44.39],["Protect",35.79]]},"Golurk":{"n":"Golurk","a":[["Iron Fist",75.74]],"i":[["Life Orb",73.59]],"s":[["Brave",[32,32,0,0,2,0],22.7]],"m":[["Poltergeist",86.3],["Headlong Rush",85.25],["Protect",84.75],["Ice Punch",39.04]]},"Rotom-Frost":{"n":"Rotom-Frost","a":[["Levitate",100.0]],"i":[["Choice Scarf",49.52]],"s":[["Timid",[2,0,0,32,0,32],25.77]],"m":[["Blizzard",99.9],["Thunderbolt",58.56],["Protect",45.6],["Volt Switch",44.59]]},"Beartic":{"n":"Beartic","a":[["Slush Rush",52.03]],"i":[["Focus Sash",36.33]],"s":[["Jolly",[2,32,0,0,0,32],43.65]],"m":[["Protect",83.57],["Icicle Crash",78.79],["Close Combat",65.8],["Rock Slide",48.77]]},"Heracross-Mega":{"n":"Heracross-Mega","a":[["Skill Link",100.0]],"i":[["Heracronite",100.0]],"s":[["Brave",[32,15,0,0,0,0],12.64]],"m":[["Rock Blast",93.41],["Pin Missile",92.08],["Close Combat",89.75],["Detect",67.22]]},"Raichu-Alola":{"n":"Raichu-Alola","a":[["Surge Surfer",100.0]],"i":[["Life Orb",47.35]],"s":[["Modest",[2,0,0,32,0,32],37.8]],"m":[["Protect",77.75],["Rising Voltage",73.78],["Expanding Force",71.09],["Fake Out",51.57]]},"Wigglytuff":{"n":"Wigglytuff","a":[["Competitive",99.84]],"i":[["Bright Powder",39.36]],"s":[["Modest",[32,0,0,32,2,0],47.84]],"m":[["Protect",93.82],["Moonblast",80.08],["Thunderbolt",51.87],["Ice Beam",45.58]]},"Reuniclus":{"n":"Reuniclus","a":[["Magic Guard",63.91]],"i":[["Life Orb",63.91]],"s":[["Quiet",[32,0,2,32,0,0],23.65]],"m":[["Trick Room",77.62],["Protect",69.64],["Expanding Force",62.56],["Psychic",40.88]]},"Runerigus":{"n":"Runerigus","a":[["Wandering Spirit",100.0]],"i":[["Leftovers",39.97]],"s":[["Relaxed",[32,0,26,0,8,0],16.86]],"m":[["Trick Room",93.9],["Poltergeist",61.55],["Body Press",52.42],["Will-O-Wisp",50.28]]},"Victreebel":{"n":"Victreebel","a":[["Chlorophyll",99.88]],"i":[["Focus Sash",97.86]],"s":[["Adamant",[1,32,0,0,1,32],87.48]],"m":[["Protect",99.6],["Sleep Powder",98.01],["Poison Jab",94.01],["Encore",92.17]]},"Pinsir-Mega":{"n":"Pinsir-Mega","a":[["Aerilate",100.0]],"i":[["Pinsirite",100.0]],"s":[["Jolly",[1,32,0,0,1,32],19.95]],"m":[["Body Slam",86.73],["Feint",76.98],["Protect",55.63],["Lunge",38.26]]},"Quaquaval":{"n":"Quaquaval","a":[["Moxie",97.87]],"i":[["Focus Sash",55.24]],"s":[["Jolly",[1,32,0,0,1,32],27.46]],"m":[["Aqua Step",91.65],["Close Combat",89.97],["Protect",48.69],["Detect",33.89]]},"Chimecho-Mega":{"n":"Chimecho-Mega","a":[["Levitate",100.0]],"i":[["Chimechite",100.0]],"s":[["Modest",[15,0,2,32,0,17],15.31]],"m":[["Flash Cannon",71.91],["Psychic",59.48],["Protect",50.5],["Calm Mind",47.35]]},"Delphox":{"n":"Delphox","a":[["Blaze",71.28]],"i":[["Life Orb",60.34]],"s":[["Timid",[2,0,0,32,0,32],29.79]],"m":[["Expanding Force",93.6],["Protect",92.65],["Heat Wave",80.74],["Flamethrower",28.73]]},"Starmie":{"n":"Starmie","a":[["Natural Cure",86.21]],"i":[["Focus Sash",81.55]],"s":[["Timid",[2,0,0,32,0,32],86.74]],"m":[["Ice Beam",92.62],["Expanding Force",87.52],["Protect",68.74],["Thunderbolt",60.93]]},"Sharpedo":{"n":"Sharpedo","a":[["Speed Boost",99.94]],"i":[["Focus Sash",95.61]],"s":[["Hasty",[0,32,0,2,0,32],87.52]],"m":[["Protect",99.97],["Icy Wind",89.41],["Waterfall",88.76],["Destiny Bond",88.58]]},"Emboar-Mega":{"n":"Emboar-Mega","a":[["Mold Breaker",100.0]],"i":[["Emboarite",100.0]],"s":[["Adamant",[23,12,14,0,0,17],42.21]],"m":[["Flare Blitz",88.26],["Protect",88.24],["Drain Punch",77.02],["Bulk Up",52.76]]},"Morpeko":{"n":"Morpeko","a":[["Hunger Switch",100.0]],"i":[["Focus Sash",94.57]],"s":[["Adamant",[2,32,0,0,0,32],86.46]],"m":[["Aura Wheel",99.99],["Fake Out",98.46],["Knock Off",88.51],["Endeavor",83.71]]},"Lycanroc":{"n":"Lycanroc","a":[["Sand Rush",91.12]],"i":[["Focus Sash",88.92]],"s":[["Adamant",[0,32,0,0,2,32],47.94]],"m":[["Rock Slide",95.86],["Close Combat",90.78],["Protect",75.19],["Psychic Fangs",55.16]]},"Gourgeist-Super":{"n":"Gourgeist-Super","a":[["Frisk",82.6]],"i":[["Leftovers",22.26]],"s":[["Relaxed",[32,0,8,0,26,0],20.93]],"m":[["Trick Room",92.31],["Trick-or-Treat",66.56],["Seed Bomb",45.7],["Will-O-Wisp",42.92]]},"Sharpedo-Mega":{"n":"Sharpedo-Mega","a":[["Strong Jaw",100.0]],"i":[["Sharpedonite",100.0]],"s":[["Adamant",[2,32,0,0,0,32],40.98]],"m":[["Protect",99.94],["Crunch",92.1],["Liquidation",83.86],["Psychic Fangs",59.49]]},"Thievul":{"n":"Thievul","a":[["Unburden",96.68]],"i":[["Psychic Seed",74.48]],"s":[["Timid",[32,0,0,2,0,32],29.35]],"m":[["Snarl",70.89],["Fake Tears",67.28],["Foul Play",55.24],["Protect",48.37]]},"Zoroark":{"n":"Zoroark","a":[["Illusion",100.0]],"i":[["Focus Sash",70.68]],"s":[["Naive",[0,32,0,2,0,32],57.98]],"m":[["Protect",74.52],["Snarl",70.91],["Sunny Day",60.01],["Throat Chop",58.08]]},"Dedenne":{"n":"Dedenne","a":[["Plus",92.64]],"i":[["Choice Scarf",57.05]],"s":[["Timid",[18,0,1,31,0,16],31.11]],"m":[["Dazzling Gleam",93.73],["Electroweb",91.82],["Entrainment",89.74],["Thunderbolt",48.66]]},"Gourgeist-Small":{"n":"Gourgeist-Small","a":[["Frisk",86.9]],"i":[["Choice Scarf",98.38]],"s":[["Jolly",[32,0,0,0,2,32],55.82]],"m":[["Trick-or-Treat",99.34],["Power Whip",82.94],["Will-O-Wisp",57.78],["Curse",56.01]]},"Medicham":{"n":"Medicham","a":[["Pure Power",55.74]],"i":[["Focus Sash",29.57]],"s":[["Jolly",[2,32,0,0,0,32],46.88]],"m":[["Close Combat",94.37],["Fake Out",81.92],["Helping Hand",48.02],["Feint",39.54]]},"Chesnaught":{"n":"Chesnaught","a":[["Bulletproof",99.76]],"i":[["Leftovers",50.69]],"s":[["Impish",[32,2,32,0,0,0],20.61]],"m":[["Wide Guard",82.97],["Spiky Shield",77.09],["Body Press",59.66],["Wood Hammer",29.51]]},"Swalot":{"n":"Swalot","a":[["Liquid Ooze",90.0]],"i":[["Leftovers",82.05]],"s":[["Sassy",[32,0,17,0,17,0],77.57]],"m":[["Body Press",95.84],["Protect",95.62],["Stockpile",85.68],["Toxic",81.95]]},"Rampardos":{"n":"Rampardos","a":[["Sheer Force",96.7]],"i":[["Life Orb",64.53]],"s":[["Brave",[32,32,0,0,2,0],50.53]],"m":[["Rock Slide",85.86],["Protect",83.66],["Crunch",55.75],["Head Smash",47.29]]},"Medicham-Mega":{"n":"Medicham-Mega","a":[["Pure Power",100.0]],"i":[["Medichamite",100.0]],"s":[["Jolly",[2,32,0,0,0,32],40.39]],"m":[["Close Combat",71.07],["Fake Out",56.95],["Psycho Cut",47.11],["Rock Slide",43.45]]},"Manectric":{"n":"Manectric","a":[["Lightning Rod",99.36]],"i":[["Focus Sash",83.5]],"s":[["Timid",[2,0,0,32,0,32],85.97]],"m":[["Volt Switch",93.88],["Protect",84.29],["Overheat",81.05],["Rising Voltage",78.79]]},"Scovillain":{"n":"Scovillain","a":[["Chlorophyll",90.9]],"i":[["Focus Sash",50.11]],"s":[["Jolly",[31,3,0,0,0,32],45.18]],"m":[["Rage Powder",84.64],["Flare Blitz",74.67],["Protect",71.53],["Will-O-Wisp",37.24]]},"Pangoro":{"n":"Pangoro","a":[["Scrappy",92.76]],"i":[["Focus Sash",46.38]],"s":[["Brave",[32,32,0,0,2,0],32.87]],"m":[["Close Combat",71.45],["Protect",69.05],["Knock Off",37.83],["Throat Chop",34.85]]},"Machamp":{"n":"Machamp","a":[["No Guard",86.48]],"i":[["Life Orb",70.48]],"s":[["Adamant",[32,32,0,0,2,0],29.02]],"m":[["Dynamic Punch",83.33],["Protect",64.52],["Stone Edge",49.69],["Wide Guard",43.19]]},"Florges":{"n":"Florges","a":[["Flower Veil",76.74]],"i":[["Kebia Berry",32.83]],"s":[["Bold",[32,0,31,3,0,0],29.8]],"m":[["Moonblast",89.36],["Protect",87.71],["Helping Hand",51.79],["Psychic",32.78]]},"Trevenant":{"n":"Trevenant","a":[["Harvest",83.7]],"i":[["Sitrus Berry",82.03]],"s":[["Sassy",[32,0,16,0,18,0],22.56]],"m":[["Trick Room",67.04],["Horn Leech",55.88],["Poltergeist",46.67],["Forest's Curse",45.01]]},"Scolipede-Mega":{"n":"Scolipede-Mega","a":[["Shell Armor",100.0]],"i":[["Scolipite",100.0]],"s":[["Adamant",[2,32,0,0,0,32],28.94]],"m":[["Protect",87.34],["Leech Life",70.86],["Swords Dance",65.12],["Poison Jab",52.58]]},"Flapple":{"n":"Flapple","a":[["Hustle",98.56]],"i":[["Focus Sash",58.31]],"s":[["Jolly",[0,32,0,0,2,32],53.84]],"m":[["Grav Apple",100.0],["Dragon Rush",97.31],["Protect",92.63],["Dragon Dance",65.44]]},"Tyrantrum":{"n":"Tyrantrum","a":[["Strong Jaw",87.79]],"i":[["Choice Scarf",74.32]],"s":[["Jolly",[0,32,1,0,1,32],46.21]],"m":[["Psychic Fangs",80.08],["Head Smash",66.34],["Close Combat",56.01],["Breaking Swipe",49.79]]},"Leafeon":{"n":"Leafeon","a":[["Chlorophyll",99.44]],"i":[["Focus Sash",41.86]],"s":[["Adamant",[2,32,0,0,0,32],34.08]],"m":[["Solar Blade",92.8],["Knock Off",49.57],["Detect",43.1],["Leaf Blade",42.17]]},"Sandaconda":{"n":"Sandaconda","a":[["Sand Spit",63.34]],"i":[["Leftovers",62.14]],"s":[["Adamant",[32,0,1,0,32,1],51.6]],"m":[["Coil",60.08],["High Horsepower",57.51],["Glare",54.02],["Stone Edge",51.72]]},"Diggersby":{"n":"Diggersby","a":[["Huge Power",99.99]],"i":[["Life Orb",80.41]],"s":[["Jolly",[9,30,0,0,0,27],70.36]],"m":[["Ice Punch",93.6],["Protect",88.13],["Earthquake",81.31],["Body Slam",77.53]]},"Slowbro":{"n":"Slowbro","a":[["Regenerator",88.63]],"i":[["Leftovers",33.07]],"s":[["Bold",[23,0,10,1,32,0],12.75]],"m":[["Trick Room",92.55],["Scald",69.26],["Slack Off",40.45],["Protect",37.96]]},"Meowstic-M-Mega":{"n":"Meowstic-M-Mega","a":[["Trace",100.0]],"i":[["Meowsticite",100.0]],"s":[["Timid",[2,0,0,32,0,32],35.42]],"m":[["Expanding Force",89.78],["Protect",63.58],["Fake Out",40.27],["Thunderbolt",23.1]]},"Sceptile":{"n":"Sceptile","a":[["Unburden",74.4]],"i":[["Psychic Seed",53.27]],"s":[["Adamant",[2,32,0,0,0,32],30.61]],"m":[["Leaf Storm",41.79],["Acrobatics",35.42],["Shed Tail",35.0],["Leaf Blade",32.48]]}};

  function unpackBundledUsage(raw) {
    const out = {};
    const stats = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
    for (const [id, profile] of Object.entries(raw)) {
      out[id] = {
        name: profile.n,
        abilities: profile.a.map(([name, usage]) => ({ name, usage })),
        items: profile.i.map(([name, usage]) => ({ name, usage })),
        moves: profile.m.map(([name, usage]) => ({ name, usage })),
        spreads: profile.s.map(([nature, points, usage]) => ({
          name: nature + ':' + points.join('/'),
          nature,
          usage,
          sp: Object.fromEntries(stats.map((stat, index) => [stat, points[index]])),
        })),
      };
    }
    return out;
  }

  function ensureUsageLoaded(b) {
    const fmt = (b && b.formatId) || '';
    if (fmt && usageFormatId === fmt && usageStatus === 'ready') return true;
    usageFormatId = fmt || BUNDLED_USAGE_FORMAT;
    usageMonth = BUNDLED_USAGE_MONTH;
    usageDb = unpackBundledUsage(BUNDLED_USAGE_RAW);
    usageStatus = (!fmt || fmt === BUNDLED_USAGE_FORMAT) ? 'ready' : 'adapted';
    return true;
  }

  function loadUsage(b) {
    ensureUsageLoaded(b);
    scheduleRender();
    return true;
  }

  // Ensure bundled DB is unpacked on startup for offline/team-builder archetype previews
  ensureUsageLoaded(null);

  function buildOpp(C, gen, speciesName, observed, context) {
    const name = String(speciesName || '').replace(/-\*$/, '');
    const spec = gen.species.get(toId(name));
    if (!spec) return null;
    const ctx = context && context.ctx ? context.ctx : { isChampions: true, defaultLevel: 50 };
    const phys = spec.baseStats.atk >= spec.baseStats.spa;
    const profile = usageDb[toId(spec.name)];
    const observedItem = observed && observed.item && !observed.itemGone ? nameOf(gen.items, observed.item) : undefined;
    const observedAbility = observed && observed.ability ? nameOf(gen.abilities, observed.ability) : undefined;
    const itemWasObserved = !!(observed && (observed.item || observed.itemGone));
    const item = itemWasObserved ? observedItem : (profile && profile.items[0] ? profile.items[0].name : undefined);
    const ability = observedAbility || (profile && profile.abilities[0] ? profile.abilities[0].name : undefined);
    const teamSpreads = context && context.b && context.side !== context.b.me ? opponentSpreadGuesses(context.b, observed) : [];
    const commonSpread = (teamSpreads && teamSpreads[0]) || (profile && profile.spreads[0]);
    const rawSp = commonSpread && commonSpread.sp ? commonSpread.sp : null;
    const defEvs = ctx.isChampions ? (rawSp || { hp: 32, def: 17, spd: 17 }) : (rawSp ? spToEvMap(rawSp) : { hp: 252, def: 128, spd: 128 });
    const atkEvs = ctx.isChampions ? (rawSp || { hp: 2, [phys ? 'atk' : 'spa']: 32, spe: 32 }) : (rawSp ? spToEvMap(rawSp) : { hp: 4, [phys ? 'atk' : 'spa']: 252, spe: 252 });
    const nature = commonSpread && commonSpread.nature ? commonSpread.nature : (phys ? 'Adamant' : 'Modest');
    const level = (observed && observed.level) || ctx.defaultLevel || 50;
    const teraType = (observed && observed.terastallized && observed.teraType) ? (nameOf(gen.types, observed.teraType) || observed.teraType) : undefined;

    const def = new C.Pokemon(gen, spec.name, {
      level,
      nature: commonSpread && commonSpread.nature ? commonSpread.nature : 'Serious',
      evs: ctx.isChampions ? {} : defEvs,
      item,
      ability,
      teraType,
    });
    const atk = new C.Pokemon(gen, spec.name, {
      level,
      nature,
      evs: ctx.isChampions ? {} : atkEvs,
      item,
      ability,
      teraType,
    });
    if (ctx.isChampions) {
      // Known usage spread: use the same observed/popular spread for both roles.
      // Unknown species: keep a separate bulky defender and offensive attacker estimate.
      const defSp = rawSp || { hp: 32, def: 17, spd: 17 };
      const atkSp = rawSp || { hp: 2, [phys ? 'atk' : 'spa']: 32, spe: 32 };
      const defStats = computeStatBlock(spec.baseStats, {
        level, isChampions: true, nature: commonSpread && commonSpread.nature ? commonSpread.nature : 'Serious', sp: defSp,
      });
      const atkStats = computeStatBlock(spec.baseStats, {
        level, isChampions: true, nature, sp: atkSp,
      });
      def.rawStats = Object.assign({}, defStats);
      def.stats = Object.assign({}, defStats);
      atk.rawStats = Object.assign({}, atkStats);
      atk.stats = Object.assign({}, atkStats);
    }
    if (observed) {
      if (observed.status) { def.status = observed.status; atk.status = observed.status; }
      if (observed.boosts) { def.boosts = Object.assign({}, observed.boosts); atk.boosts = Object.assign({}, observed.boosts); }
      if (observed.cur != null && observed.max) {
        const hpVal = Math.max(1, Math.round(def.maxHP() * (observed.cur / observed.max)));
        def.originalCurHP = hpVal;
        atk.originalCurHP = hpVal;
      } else if (observed.hp != null && observed.hp < 100) {
        const hpVal = Math.max(1, Math.round(def.maxHP() * (observed.hp / 100)));
        def.originalCurHP = hpVal;
        atk.originalCurHP = hpVal;
      }
    }
    const proxies = def.types.map(
      (t) => new C.Move(gen, t + ' STAB', { overrides: { basePower: PROXY_BP, type: t, category: phys ? 'Physical' : 'Special' } })
    );
    const allMoveNames = observed && observed.moves && observed.moves.length
      ? moveLabels(observed.moves)
      : profile ? profile.moves.slice(0, 4).map((m) => m.name) : [];
    const usageMoves = allMoveNames
      .map((id) => { try { return new C.Move(gen, id); } catch (e) { return null; } })
      .filter((move) => move && move.category !== 'Status' && move.bp > 0 && !SKIP_MOVES.has(toId(move.name)));
    const canMega = (spec.otherFormes || []).some((f) => /-Mega/.test(f));
    return {
      name: spec.name,
      def,
      atk,
      proxies,
      moves: usageMoves,
      allMoveNames,
      ability: atk.ability || ability || '',
      item: item || '',
      profile,
      canMega,
      spread: commonSpread || null,
      level,
    };
  }

  function safeCalcDetails(C, gen, attacker, defender, move, field) {
    try {
      const result = C.calculate(gen, attacker, defender, move, field);
      const rng = result.range();
      if (!Array.isArray(rng) || rng.length < 2) return { range: [0, 0], rolls: null };
      const lo = Number(Array.isArray(rng[0]) ? rng[0][0] : rng[0]) || 0;
      const hi = Number(Array.isArray(rng[1]) ? rng[1][1] || rng[1][0] : rng[1]) || 0;
      const raw = result && result.damage;
      const rolls = Array.isArray(raw)
        ? raw.flat(Infinity).map(Number).filter((n) => Number.isFinite(n) && n >= 0)
        : Number.isFinite(Number(raw)) ? [Number(raw)] : null;
      return { range: [lo, hi], rolls: rolls && rolls.length ? rolls : null };
    } catch (e) {
      return { range: [0, 0], rolls: null };
    }
  }

  function safeCalcRange(C, gen, attacker, defender, move, field) {
    return safeCalcDetails(C, gen, attacker, defender, move, field).range;
  }

  function koChanceFromRolls(rolls, remainingHp) {
    if (!rolls || !rolls.length || !Number.isFinite(remainingHp)) return null;
    return Math.round((rolls.filter((damage) => damage >= remainingHp).length / rolls.length) * 1000) / 10;
  }

  function dmgFrac(C, gen, attacker, defender, move, field) {
    const rng = safeCalcRange(C, gen, attacker, defender, move, field);
    const maxHp = defender.maxHP() || 1;
    return (rng[0] + rng[1]) / 2 / maxHp;
  }

  // ---------- speed & priority helpers ----------
  function computeEffectiveSpeed(rawSpe, opts) {
    let spe = Number(rawSpe || 0);
    const stage = Math.max(-6, Math.min(6, Number(opts.speBoost || 0)));
    if (stage > 0) spe = Math.floor(spe * (2 + stage) / 2);
    else if (stage < 0) spe = Math.floor(spe * 2 / (2 - stage));

    const abilityId = toId(opts.ability);
    const itemId = opts.itemGone ? '' : toId(opts.item);
    const weatherId = toId(opts.weather);
    const terrainId = toId(opts.terrain);
    const tags = [];

    if (!opts.neutralizingGas) {
      if (abilityId === 'swiftswim' && /rain|heavyrain/.test(weatherId)) { spe *= 2; tags.push('Swift Swim 2×'); }
      else if (abilityId === 'chlorophyll' && /sun|desolate/.test(weatherId)) { spe *= 2; tags.push('Chlorophyll 2×'); }
      else if (abilityId === 'sandrush' && /sand/.test(weatherId)) { spe *= 2; tags.push('Sand Rush 2×'); }
      else if (abilityId === 'slushrush' && /snow|hail/.test(weatherId)) { spe *= 2; tags.push('Slush Rush 2×'); }
      else if (abilityId === 'surgesurfer' && /electric/.test(terrainId)) { spe *= 2; tags.push('Surge Surfer 2×'); }
      else if (abilityId === 'unburden' && opts.itemGone) { spe *= 2; tags.push('Unburden 2×'); }
      else if ((abilityId === 'protosynthesis' || abilityId === 'quarkdrive') && opts.paradoxBoost === 'spe') {
        spe = Math.floor(spe * 1.5);
        tags.push('Paradox +50%');
      } else if (abilityId === 'slowstart' && opts.slowStart) {
        spe = Math.floor(spe * 0.5);
        tags.push('Slow Start 0.5×');
      } else if (abilityId === 'quickfeet' && opts.status) {
        spe = Math.floor(spe * 1.5);
        tags.push('Quick Feet 1.5×');
      }
    }

    if (itemId === 'choicescarf') { spe = Math.floor(spe * 1.5); tags.push('Choice Scarf 1.5×'); }
    else if (itemId === 'ironball' || itemId === 'machobrace' || /^power(weight|bracer|belt|lens|band|anklet)$/.test(itemId)) {
      spe = Math.floor(spe * 0.5);
      tags.push('Half-Speed Item');
    }

    if (opts.status === 'par' && abilityId !== 'quickfeet') {
      spe = Math.floor(spe * 0.5);
      tags.push('Paralyzed 0.5×');
    }

    if (opts.tailwind) {
      spe *= 2;
      tags.push('Tailwind 2×');
    }
    if (stage !== 0) tags.push((stage > 0 ? '+' : '') + stage + ' Spe');
    return { spe, tags };
  }

  function speedBoundsForSpecies(baseSpe, level, isChampions, opts) {
    const minBase = computeStatBlock({ hp: 50, atk: 50, def: 50, spa: 50, spd: 50, spe: baseSpe }, {
      level, isChampions, nature: 'Brave', sp: { spe: 0 }, evs: { spe: 0 }, ivs: { spe: 0 },
    }).spe;
    const maxBase = computeStatBlock({ hp: 50, atk: 50, def: 50, spa: 50, spd: 50, spe: baseSpe }, {
      level, isChampions, nature: 'Jolly', sp: { spe: 32 }, evs: { spe: 252 }, ivs: { spe: 31 },
    }).spe;
    const boundedItem = opts.itemUnknown ? '' : opts.item;
    const boundedItemGone = opts.itemUnknown ? false : opts.itemGone;
    const minEff = computeEffectiveSpeed(minBase, Object.assign({}, opts, { item: boundedItem, itemGone: boundedItemGone })).spe;
    const maxEff = computeEffectiveSpeed(maxBase, Object.assign({}, opts, { item: boundedItem, itemGone: boundedItemGone })).spe;
    const maxScarfEff = computeEffectiveSpeed(maxBase, Object.assign({}, opts, { item: 'Choice Scarf', itemGone: false })).spe;
    return { minEff, maxEff, maxScarfEff };
  }

  function movePriorityInfo(move, attacker, b) {
    let prio = Number(move.priority) || 0;
    const id = toId(move.name);
    const abilityId = toId(attacker.ability);
    const terrainId = b && b.field && b.field.terrain && b.field.terrain.id;
    let note = '';
    if (id === 'grassyglide' && terrainId === 'grassyterrain') { prio += 1; note = 'Grassy Terrain +1'; }
    if (abilityId === 'galewings' && move.type === 'Flying' && (attacker.hp == null || attacker.hp >= 100)) {
      prio += 1;
      note = 'Gale Wings +1';
    }
    if (abilityId === 'prankster' && move.category === 'Status') {
      prio += 1;
      note = 'Prankster +1';
    }
    if (abilityId === 'triage' && ['drainpunch', 'gigadrain', 'matchagotcha', 'drainingkiss', 'paraboliccharge', 'hornleech', 'leechlife', 'synthesis', 'recover', 'roost', 'lifedew', 'slackoff', 'healpulse'].includes(id)) {
      prio += 3;
      note = 'Triage +3';
    }
    return { prio, note };
  }

  function isGroundedSpecies(types, ability, item, b) {
    if (b && b.field && b.field.pseudo && b.field.pseudo.gravity) return true;
    if ((types || []).includes('Flying')) return false;
    const abId = toId(ability);
    if (abId === 'levitate' || abId === 'eartheater') return false;
    if (toId(item) === 'airballoon') return false;
    return true;
  }

  // ---------- archetype analyzer ----------
  function analyzeTeamArchetype(entries, b, side) {
    // entries: array of { species, ability, item, moves, types, spe }
    if (!entries || !entries.length) {
      return {
        primary: 'No team loaded',
        tags: [],
        summary: 'Paste your team (or enter a battle) to detect archetype and speed tiers.',
        speedProfile: { fast: 0, mid: 0, slow: 0 },
        weaknesses: [],
      };
    }

    const moveSet = new Set();
    const abilitySet = new Set();
    const speciesIds = new Set();
    const typesByMon = [];
    let fast = 0, mid = 0, slow = 0;

    for (const e of entries) {
      speciesIds.add(toId(e.species));
      if (e.ability) abilitySet.add(toId(e.ability));
      for (const mv of moveLabels(e.moves || [])) moveSet.add(toId(mv));
      if (e.types && e.types.length) typesByMon.push({ name: e.species, types: e.types });
      const spe = Number(e.spe || 0);
      if (spe >= 120 || (spe === 0 && Number(e.baseSpe || 0) >= 95)) fast++;
      else if (spe <= 78 && (spe > 0 || Number(e.baseSpe || 0) <= 60)) slow++;
      else mid++;
    }

    const tags = [];
    const modes = [];
    const hasTR = moveSet.has('trickroom');
    const hasTW = moveSet.has('tailwind');
    const hasRain = abilitySet.has('drizzle') || speciesIds.has('pelipper') || speciesIds.has('politoed') || moveSet.has('raindance');
    const hasSun = abilitySet.has('drought') || speciesIds.has('torkoal') || speciesIds.has('ninetales') || speciesIds.has('charizardmegay') || moveSet.has('sunnyday');
    const hasSnow = abilitySet.has('snowwarning') || speciesIds.has('ninetalesalola') || speciesIds.has('froslassmega') || speciesIds.has('abomasnowmega');
    const hasSand = abilitySet.has('sandstream') || speciesIds.has('tyranitar') || speciesIds.has('tyranitarmega') || speciesIds.has('hippowdon');
    const hasPsySpam = (abilitySet.has('psychicsurge') || speciesIds.has('indeedee') || speciesIds.has('indeedeef')) && moveSet.has('expandingforce');
    const hasScreens = moveSet.has('reflect') && moveSet.has('lightscreen');
    const hasVeil = moveSet.has('auroraveil');
    const hasPerish = moveSet.has('perishsong') && (abilitySet.has('shadowtag') || speciesIds.has('gengarmega') || speciesIds.has('gothitelle'));
    const hasFakeOut = moveSet.has('fakeout');
    const hasRedir = moveSet.has('followme') || moveSet.has('ragepowder');
    const hasPivot = moveSet.has('partingshot') || moveSet.has('uturn') || moveSet.has('voltswitch') || moveSet.has('flipturn');
    const hasSetup = ['swordsdance', 'nastyplot', 'calmmind', 'dragondance', 'quiverdance', 'shellsmash', 'bulkup'].some((m) => moveSet.has(m));

    if (hasPsySpam) { modes.push('PsySpam'); tags.push('Expanding Force'); }
    if (hasRain) { modes.push('Rain'); tags.push('Rain Mode'); }
    if (hasSun) { modes.push('Sun'); tags.push('Sun Mode'); }
    if (hasSnow) { modes.push(hasVeil ? 'Snow / Veil' : 'Snow'); tags.push(hasVeil ? 'Aurora Veil' : 'Snow'); }
    if (hasSand) { modes.push('Sand'); tags.push('Sand Mode'); }
    if (hasPerish) { modes.push('Perish Trap'); tags.push('Perish Song'); }

    let primary = '';
    if (hasTR && slow >= 3 && !hasTW) primary = modes.length ? modes[0] + ' Hard Trick Room' : 'Hard Trick Room';
    else if (hasTR && hasTW) primary = modes.length ? modes[0] + ' TailRoom (TW + TR)' : 'TailRoom (Tailwind + Trick Room)';
    else if (hasTR) primary = modes.length ? modes[0] + ' Semi-Trick Room' : 'Semi-Trick Room';
    else if (hasTW && fast >= 2) primary = modes.length ? modes[0] + ' Tailwind Offense' : 'Tailwind Hyper Offense';
    else if (hasScreens && hasSetup) primary = (modes.length ? modes[0] + ' ' : '') + 'Screens Setup';
    else if (modes.length) primary = modes[0] + (hasPivot || hasFakeOut ? ' Balance' : ' Offense');
    else if (hasFakeOut && hasPivot && hasRedir) primary = 'Bulky Pivot Balance';
    else if (fast >= 3) primary = 'Fast Offense';
    else primary = 'Balanced Goodstuffs';

    if (hasTW && !tags.includes('Tailwind')) tags.push('Tailwind');
    if (hasTR && !tags.includes('Trick Room')) tags.push('Trick Room');
    if (hasFakeOut) tags.push('Fake Out');
    if (hasRedir) tags.push('Redirection');
    if (hasPivot) tags.push('Pivoting');
    if (hasSetup) tags.push('Setup');
    if (hasScreens) tags.push('Dual Screens');

    // Compute defensive type summary across the team
    const weakCounts = {};
    const resistCounts = {};
    for (const m of typesByMon) {
      for (const atkType of Object.keys(TYPE_WEAK_TO)) {
        let mult = 1;
        for (const defType of m.types) {
          if ((TYPE_IMMUNE_TO[defType] || []).includes(atkType)) { mult = 0; break; }
          if ((TYPE_WEAK_TO[defType] || []).includes(atkType)) mult *= 2;
          else if ((TYPE_RESISTS[defType] || []).includes(atkType)) mult *= 0.5;
        }
        if (mult > 1) weakCounts[atkType] = (weakCounts[atkType] || 0) + 1;
        else if (mult < 1) resistCounts[atkType] = (resistCounts[atkType] || 0) + 1;
      }
    }
    const weaknesses = Object.entries(weakCounts)
      .filter(([, count]) => count >= 2)
      .map(([type, count]) => ({ type, count, resists: resistCounts[type] || 0 }))
      .sort((a, b) => b.count - a.count || a.resists - b.resists)
      .slice(0, 5);

    let summary = '';
    if (primary.includes('Hard Trick Room')) summary = 'Dedicated Trick Room squad (' + slow + ' slow abusers). Protect your setter and sweep under reversed speed.';
    else if (primary.includes('TailRoom')) summary = 'Dual speed-control team with both Tailwind and Trick Room; pick whichever mode outpaces the opponent.';
    else if (primary.includes('Semi-Trick Room')) summary = 'Balanced core with a Trick Room mode to punish fast Tailwind teams.';
    else if (primary.includes('Rain')) summary = 'Rain pressure boosts Water attacks, weakens Fire threats, and enables rain abusers.';
    else if (primary.includes('Sun')) summary = 'Sun amplifies Fire damage, Weather Ball, and fast Chlorophyll/sun sweepers.';
    else if (primary.includes('PsySpam')) summary = 'Psychic Terrain blocks priority moves and turns Expanding Force into lethal spread pressure.';
    else if (primary.includes('Tailwind')) summary = 'Aggressive speed-control team aiming to outspeed and claim early KOs under Tailwind.';
    else if (primary.includes('Screens')) summary = 'Uses screens to cut incoming damage while setting up bulky sweepers.';
    else if (primary.includes('Perish')) summary = 'Traps and stalls turns with Perish Song, Protect, and Fake Out.';
    else summary = 'Flexible VGC core mixing disruption, pivots, and targeted offensive answers.';

    return {
      primary,
      tags: tags.slice(0, 5),
      summary,
      speedProfile: { fast, mid, slow },
      weaknesses,
    };
  }

  // ---------- preview & key OHKO scorer ----------
  function combos(n, k) {
    const out = [];
    const rec = (start, cur) => {
      if (cur.length === k) return out.push(cur.slice());
      for (let i = start; i < n; i++) {
        cur.push(i);
        rec(i + 1, cur);
        cur.pop();
      }
    };
    rec(0, []);
    return out;
  }

  function leadPairSynergy(pair, mine) {
    const left = mine[pair[0]];
    const right = mine[pair[1]];
    const reasons = [];
    const moves = (set) => new Set((set.allMoveNames && set.allMoveNames.length ? set.allMoveNames : moveLabels(set.moves)).map(toId));
    const abilities = (set) => toId(set.ability || (set.mon && set.mon.ability) || (set.atk && set.atk.ability));
    const stats = (set) => set.atk || set.mon || set.def;
    const lm = moves(left);
    const rm = moves(right);
    const ls = stats(left).rawStats.spe || 0;
    const rs = stats(right).rawStats.spe || 0;
    const lFast = ls >= 95;
    const rFast = rs >= 95;
    const lSlow = ls <= 70;
    const rSlow = rs <= 70;
    const hasDamage = (set) => set.moves && set.moves.length > 0;
    const hasWaterTyping = (set) => (stats(set).types || []).includes('Water');

    if ((lm.has('fakeout') && hasDamage(right)) || (rm.has('fakeout') && hasDamage(left))) reasons.push('Fake Out buys the partner a safer turn 1');
    if ((lm.has('followme') || lm.has('ragepowder')) && (rSlow || [...rm].some((id) => ['swordsdance', 'nastyplot', 'trickroom', 'calmmind'].includes(id)))) reasons.push('Redirection protects the partner while setting up or attacking');
    if ((rm.has('followme') || rm.has('ragepowder')) && (lSlow || [...lm].some((id) => ['swordsdance', 'nastyplot', 'trickroom', 'calmmind'].includes(id)))) reasons.push('Redirection protects the partner while setting up or attacking');
    if ((lm.has('tailwind') && rFast) || (rm.has('tailwind') && lFast)) reasons.push('Tailwind boosts the faster partner’s offensive pressure');
    if ((lm.has('trickroom') && rSlow) || (rm.has('trickroom') && lSlow)) reasons.push('Trick Room flips speed order for the slower partner');
    if ((abilities(left) === 'psychicsurge' && rm.has('expandingforce')) || (abilities(right) === 'psychicsurge' && lm.has('expandingforce'))) {
      reasons.push('Psychic Surge powers up Expanding Force and blocks priority');
    }
    const la = abilities(left);
    const ra = abilities(right);
    const rainMoves = new Set(['wavecrash', 'aquajet', 'muddywater', 'hydropump', 'hurricane', 'weatherball', 'surf', 'scald', 'waterfall', 'liquidation', 'originpulse', 'electroshot']);
    if ((la === 'drizzle' && (ra === 'swiftswim' || hasWaterTyping(right) || [...rm].some((move) => rainMoves.has(move)))) || (ra === 'drizzle' && (la === 'swiftswim' || hasWaterTyping(left) || [...lm].some((move) => rainMoves.has(move))))) {
      reasons.push('Drizzle empowers the partner’s Water / rain attacks');
    }
    if ((la === 'drought' && (rm.has('weatherball') || ra === 'chlorophyll' || rm.has('heatwave') || rm.has('eruption'))) || (ra === 'drought' && (lm.has('weatherball') || la === 'chlorophyll' || lm.has('heatwave') || lm.has('eruption')))) {
      reasons.push('Sun setter empowers the partner’s Fire / Chlorophyll offense');
    }
    if ((la === 'snowwarning' && (rm.has('blizzard') || rm.has('auroraveil'))) || (ra === 'snowwarning' && (lm.has('blizzard') || lm.has('auroraveil')))) {
      reasons.push('Snow Warning enables Blizzard accuracy / Aurora Veil defense');
    }
    return { score: Math.min(6, reasons.length * 2), reasons };
  }

  function scorePreview(b) {
    const C = CALC();
    if (!C || !C.Generations) return { error: 'calc library not loaded (CDN blocked or bundle failed)' };
    const gctx = getCalcGen(C, b);
    const gen = gctx.gen;
    const ctx = gctx.ctx;
    const field = new C.Field({ gameType: ctx.gameType });

    const mine = [];
    const notes = [];
    notes.push(usageStatus === 'ready'
      ? 'Opponent profiles use Smogon ' + usageMonth + ' usage stats (1760+).'
      : usageStatus === 'adapted'
        ? 'Usage spreads adapted from ' + usageMonth + ' Champions data; generic fallback for unbundled mons.'
        : 'Generic opponent profiles are being used.');

    for (const seen of b.sides[b.me].roster) {
      try {
        const p = findMySet(b, seen);
        const m = p && buildMine(C, gen, p, ctx, seen);
        if (m) {
          mine.push(m);
          if (p._sdaiSource === 'paste') notes.push('Saved paste supplies ' + seen.species + '.');
          else if (p._sdaiEstimate) notes.push('Estimated set for ' + seen.species + ' (paste your team in My Team for exact calcs).');
        } else {
          const guess = buildOpp(C, gen, resolvedSpecies(b, b.me, seen), seen, { ctx });
          if (guess) {
            mine.push({
              name: guess.name, species: seen.species, mon: guess.atk,
              moves: guess.moves.length ? guess.moves : guess.proxies,
              allMoveNames: guess.allMoveNames, mega: false, fitted: false, ability: guess.atk.ability,
            });
            notes.push('Generic fallback used for ' + seen.species + '.');
          } else notes.push('Unknown mon (yours): ' + seen.species);
        }
      } catch (e) {
        notes.push('Could not build ' + seen.species);
      }
    }

    const oppSide = b.me === 'p1' ? 'p2' : 'p1';
    const opps = [];
    for (let rosterIndex = 0; rosterIndex < b.sides[oppSide].roster.length; rosterIndex++) {
      const m = b.sides[oppSide].roster[rosterIndex];
      try {
        const o = buildOpp(C, gen, resolvedSpecies(b, oppSide, m), m, { b, side: oppSide, ctx });
        if (o) {
          o.rosterIndex = rosterIndex;
          o.mon = m;
          opps.push(o);
        } else notes.push('Unknown mon (opp): ' + m.species);
      } catch (e) {
        notes.push('Could not build opp ' + m.species);
      }
    }
    if (!mine.length || !opps.length) return { error: 'Nothing to score yet', notes };

    const S = mine.map(() => opps.map(() => 50));
    const R = opps.map(() => mine.map(() => 50));
    const bestMyAttack = mine.map(() => opps.map(() => null));
    const bestOppAttack = opps.map(() => mine.map(() => null));

    for (let i = 0; i < mine.length; i++) {
      for (let j = 0; j < opps.length; j++) {
        let o = 0;
        let topMineHit = null;
        for (const mv of mine[i].moves) {
          const rng = safeCalcRange(C, gen, mine[i].mon, opps[j].def, mv, field);
          const mhp = opps[j].def.maxHP() || 1;
          const loPct = Math.round((rng[0] / mhp) * 100);
          const hiPct = Math.round((rng[1] / mhp) * 100);
          const avgF = (rng[0] + rng[1]) / 2 / mhp;
          if (avgF > o) {
            o = avgF;
            topMineHit = { move: mv.name, low: loPct, high: hiPct, prio: Number(mv.priority) || 0 };
          }
        }
        bestMyAttack[i][j] = topMineHit;

        let d = 0;
        let topOppHit = null;
        for (const mv of (opps[j].moves.length ? opps[j].moves : opps[j].proxies)) {
          const rng = safeCalcRange(C, gen, opps[j].atk, mine[i].mon, mv, field);
          const mhp = mine[i].mon.maxHP() || 1;
          const loPct = Math.round((rng[0] / mhp) * 100);
          const hiPct = Math.round((rng[1] / mhp) * 100);
          const avgF = (rng[0] + rng[1]) / 2 / mhp;
          if (avgF > d) {
            d = avgF;
            topOppHit = { move: mv.name, low: loPct, high: hiPct, prio: Number(mv.priority) || 0 };
          }
        }
        bestOppAttack[j][i] = topOppHit;

        const mySpe = mine[i].mon.rawStats.spe;
        const theirSpe = opps[j].atk.rawStats.spe;
        const threat = Math.min(1, Math.max(o, d));
        const speed = (mySpe > theirSpe ? 1 : mySpe < theirSpe ? -1 : 0) * 10 * threat;
        S[i][j] = Math.max(0, Math.min(100, 50 + 50 * (Math.min(1.2, o) - Math.min(1.2, d)) + speed));
        R[j][i] = Math.max(0, Math.min(100, 50 + 50 * (Math.min(1.2, d) - Math.min(1.2, o)) - speed));
      }
    }

    const avg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
    const mineAvg = S.map((row) => avg(row));
    const bringCount = ctx.isSingles ? Math.min(3, mine.length) : Math.min(4, mine.length);
    const leadCount = ctx.isSingles ? 1 : Math.min(2, bringCount);

    let bring = null;
    for (const c of combos(mine.length, bringCount)) {
      const cover = avg(opps.map((_, j) => Math.max(...c.map((i) => S[i][j]))));
      const sc = cover + 0.1 * avg(c.map((i) => mineAvg[i]));
      const tieKey = c.map((i) => mine[i].name).sort().join('|');
      if (!bring || sc > bring.sc + 0.0001 || (Math.abs(sc - bring.sc) <= 0.0001 && tieKey < bring.tieKey)) bring = { c, sc, cover, tieKey };
    }

    const leadCandidates = [];
    for (const c of combos(bring.c.length, leadCount)) {
      const pair = c.map((x) => bring.c[x]);
      const cover = avg(opps.map((_, j) => Math.max(...pair.map((i) => S[i][j]))));
      const synergy = pair.length === 2 ? leadPairSynergy(pair, mine) : { score: 0, reasons: [] };
      const sc = cover + 0.1 * avg(pair.map((i) => mineAvg[i])) + synergy.score;
      const tieKey = pair.map((i) => mine[i].name).sort().join('|');
      leadCandidates.push({ pair, sc, cover, synergy, tieKey });
    }
    leadCandidates.sort((a, b) => b.sc - a.sc || a.tieKey.localeCompare(b.tieKey));
    const leads = leadCandidates[0];
    const leadRunnerUp = leadCandidates[1] || null;

    const opponentAvg = R.map((row) => avg(row));
    const oppBringCount = ctx.isSingles ? Math.min(3, opps.length) : Math.min(4, opps.length);
    const oppLeadCount = ctx.isSingles ? 1 : Math.min(2, oppBringCount);

    let opponentBring = null;
    for (const c of combos(opps.length, oppBringCount)) {
      const cover = avg(mine.map((_, i) => Math.max(...c.map((j) => R[j][i]))));
      const sc = cover + 0.1 * avg(c.map((j) => opponentAvg[j]));
      const tieKey = c.map((j) => opps[j].name).sort().join('|');
      if (!opponentBring || sc > opponentBring.sc + 0.0001 || (Math.abs(sc - opponentBring.sc) <= 0.0001 && tieKey < opponentBring.tieKey)) opponentBring = { c, sc, cover, tieKey };
    }

    const opponentLeadCandidates = [];
    for (const c of combos(opponentBring.c.length, oppLeadCount)) {
      const pair = c.map((x) => opponentBring.c[x]);
      const cover = avg(mine.map((_, i) => Math.max(...pair.map((j) => R[j][i]))));
      const synergy = pair.length === 2 ? leadPairSynergy(pair, opps) : { score: 0, reasons: [] };
      const sc = cover + 0.1 * avg(pair.map((j) => opponentAvg[j])) + synergy.score;
      const tieKey = pair.map((j) => opps[j].name).sort().join('|');
      opponentLeadCandidates.push({ pair, sc, cover, synergy, tieKey });
    }
    opponentLeadCandidates.sort((a, b) => b.sc - a.sc || a.tieKey.localeCompare(b.tieKey));
    const opponentLeads = opponentLeadCandidates[0];
    const opponentLeadRunnerUp = opponentLeadCandidates[1] || null;

    // Key OHKO scan: both directions (your team into theirs + theirs into yours)
    const keyOHKOsYours = [];
    const keyOHKOsDanger = [];
    for (let i = 0; i < mine.length; i++) {
      const inBring = bring.c.includes(i);
      const inLead = leads.pair.includes(i);
      for (let j = 0; j < opps.length; j++) {
        const oppInLead = opponentLeads.pair.includes(j);
        const oppInBring = opponentBring.c.includes(j);
        const myHit = bestMyAttack[i][j];
        if (myHit && myHit.high >= 95 && (inBring || myHit.low >= 100)) {
          const mySpe = mine[i].mon.rawStats.spe;
          const oppSpe = opps[j].atk.rawStats.spe;
          const sashRisk = opps[j].profile && opps[j].profile.items.some((it) => toId(it.name) === 'focussash' && it.usage >= 20);
          const sturdyRisk = ['sturdy', 'multiscale', 'disguise'].includes(toId(opps[j].ability));
          keyOHKOsYours.push({
            attacker: mine[i].name,
            defender: opps[j].name,
            move: myHit.move,
            low: myHit.low,
            high: myHit.high,
            guaranteed: myHit.low >= 100,
            role: inLead ? 'Lead' : inBring ? 'Bring' : 'Bench',
            oppRole: oppInLead ? 'Likely Lead' : oppInBring ? 'Likely Bring' : 'Bench',
            speedTag: myHit.prio > 0 ? 'Priority +' + myHit.prio : mySpe > oppSpe ? 'Outspeeds' : mySpe === oppSpe ? 'Speed tie' : 'Slower',
            caveat: sashRisk ? 'Watch Focus Sash' : sturdyRisk ? 'Watch ' + opps[j].ability : '',
            rank: (inLead ? 40 : inBring ? 20 : 0) + (oppInLead ? 25 : 0) + (myHit.low >= 100 ? 30 : 0) + Math.min(120, myHit.high),
          });
        }
        const oppHit = bestOppAttack[j][i];
        if (oppHit && oppHit.high >= 95 && (inBring || oppInLead)) {
          const mySpe = mine[i].mon.rawStats.spe;
          const oppSpe = opps[j].atk.rawStats.spe;
          keyOHKOsDanger.push({
            attacker: opps[j].name,
            defender: mine[i].name,
            move: oppHit.move,
            low: oppHit.low,
            high: oppHit.high,
            guaranteed: oppHit.low >= 100,
            role: inLead ? 'Your Lead' : inBring ? 'Your Bring' : 'Your Bench',
            oppRole: oppInLead ? 'Likely Lead' : oppInBring ? 'Likely Bring' : 'Bench',
            speedTag: oppHit.prio > 0 ? 'Priority +' + oppHit.prio : oppSpe > mySpe ? 'Moves First!' : oppSpe === mySpe ? 'Speed tie' : 'Slower',
            caveat: toId(mine[i].item) === 'focussash' ? 'Your Sash saves' : '',
            rank: (inLead ? 45 : inBring ? 20 : 0) + (oppInLead ? 30 : 0) + (oppSpe >= mySpe ? 20 : 0) + (oppHit.low >= 100 ? 30 : 0) + Math.min(120, oppHit.high),
          });
        }
      }
    }
    keyOHKOsYours.sort((a, b) => b.rank - a.rank);
    keyOHKOsDanger.sort((a, b) => b.rank - a.rank);

    const leadCoverage = opps.map((o, j) => {
      let bestIndex = leads.pair[0];
      for (const i of leads.pair) if (S[i][j] > S[bestIndex][j]) bestIndex = i;
      return { name: o.name, answer: mine[bestIndex].name, score: Math.round(S[bestIndex][j]) };
    });
    const opponentLeadCoverage = mine.map((m, i) => {
      let bestIndex = opponentLeads.pair[0];
      for (const j of opponentLeads.pair) if (R[j][i] > R[bestIndex][i]) bestIndex = j;
      return { name: m.name, answer: opps[bestIndex].name, score: Math.round(R[bestIndex][i]) };
    });
    const headToHeadScore = Math.round(avg(opponentLeads.pair.map((j) => Math.max(...leads.pair.map((i) => S[i][j])))));

    const hardestToCover = leadCoverage.slice().sort((a, b) => a.score - b.score).slice(0, 2);
    const bestCovered = leadCoverage.slice().sort((a, b) => b.score - a.score).slice(0, 3);
    const leadReasons = [
      'Best answers in this matchup model: ' + bestCovered.map((e) => e.name + ' (' + e.answer + ')').join(', ') + '.',
    ];
    if (leads.synergy.reasons.length) leadReasons.push(...leads.synergy.reasons.map((reason) => 'Synergy: ' + reason + '.'));
    if (hardestToCover.length) leadReasons.push('Watch out for ' + hardestToCover.map((e) => e.name).join(' & ') + ' — weakest pair coverage.');

    const opponentLeadReasons = [
      'Strongest pressure into your roster: ' + opponentLeadCoverage.slice().sort((a, b) => b.score - a.score).slice(0, 3).map((e) => e.name + ' (' + e.answer + ')').join(', ') + '.',
    ];
    if (opponentLeads.synergy.reasons.length) opponentLeadReasons.push(...opponentLeads.synergy.reasons.map((reason) => 'Synergy: ' + reason + '.'));

    const threats = opps
      .map((o, j) => {
        let bi = 0;
        for (let i = 1; i < mine.length; i++) if (S[i][j] > S[bi][j]) bi = i;
        return { name: o.name, canMega: o.canMega, answer: mine[bi].name, score: Math.round(S[bi][j]) };
      })
      .sort((a, b) => a.score - b.score);

    const oppArchetype = analyzeTeamArchetype(
      opps.map((o) => ({
        species: o.name, ability: o.ability, moves: o.allMoveNames,
        types: o.def.types, spe: o.atk.rawStats.spe,
      })),
      b,
      oppSide
    );

    const myArchetype = analyzeTeamArchetype(
      mine.map((m) => ({
        species: m.name, ability: m.ability, moves: m.allMoveNames,
        types: m.mon.types, spe: m.mon.rawStats.spe,
      })),
      b,
      b.me
    );

    return {
      mine: mine.map((m, i) => ({
        name: m.name, mega: m.mega, fitted: m.fitted, avg: Math.round(mineAvg[i]),
        topMatchups: opps.map((o, j) => ({ name: o.name, score: Math.round(S[i][j]) })).sort((a, b) => b.score - a.score).slice(0, 2),
      })),
      bring: bring.c,
      back: bring.c.filter((i) => !leads.pair.includes(i)),
      doNotBring: mine.map((_, i) => i).filter((i) => !bring.c.includes(i)),
      leads: leads.pair,
      leadScore: Math.max(0, Math.min(100, Math.round(leads.cover + leads.synergy.score))),
      leadRunnerUp: leadRunnerUp ? { names: leadRunnerUp.pair.map((i) => mine[i].name), score: Math.max(0, Math.min(100, Math.round(leadRunnerUp.cover + leadRunnerUp.synergy.score))) } : null,
      leadReasons,
      leadCoverage,
      opponentBring: opponentBring.c,
      opponentBack: opponentBring.c.filter((j) => !opponentLeads.pair.includes(j)),
      opponentDoNotBring: opps.map((_, j) => j).filter((j) => !opponentBring.c.includes(j)),
      opponentLeads: opponentLeads.pair,
      opponentLeadScore: Math.max(0, Math.min(100, Math.round(opponentLeads.cover + opponentLeads.synergy.score))),
      headToHeadScore,
      opponentLeadRunnerUp: opponentLeadRunnerUp ? { names: opponentLeadRunnerUp.pair.map((j) => opps[j].name), score: Math.max(0, Math.min(100, Math.round(opponentLeadRunnerUp.cover + opponentLeadRunnerUp.synergy.score))) } : null,
      opponentLeadReasons,
      opponentLeadCoverage,
      opponentStats: opps.map((o, i) => ({
        name: o.name, rosterIndex: o.rosterIndex, avg: Math.round(opponentAvg[i]), profile: !!o.profile,
        spread: o.spread,
        topMatchups: mine.map((m, j) => ({ name: m.name, score: Math.round(R[i][j]) })).sort((a, b) => b.score - a.score).slice(0, 2),
      })),
      opponentArchetype: oppArchetype,
      myArchetype,
      keyOHKOsYours: keyOHKOsYours.slice(0, 6),
      keyOHKOsDanger: keyOHKOsDanger.slice(0, 6),
      opponentCount: opps.length,
      opponentRosterCount: b.sides[oppSide].roster.length,
      unscoredOpps: b.sides[oppSide].roster.filter((mon) => !opps.some((opp) => sameSpecies(opp.name, mon.species))).map((mon) => mon.species),
      threats,
      notes,
      matrix: S.map((r) => r.map((x) => Math.round(x))),
      oppNames: opps.map((o) => o.name),
    };
  }

  // ---------- Move-By-Move Engine (Speed Order, Best Move, Damage Calc) ----------
  let liveCacheKey = '';
  let liveCacheValue = null;

  function makeCalcField(C, b, targetSide, ctx, opts) {
    const weatherIds = {
      sunnyday: 'Sun', sun: 'Sun', desolateland: 'Sun',
      raindance: 'Rain', rain: 'Rain', primordialsea: 'Rain', heavyrain: 'Rain',
      sandstorm: 'Sand', sand: 'Sand', hail: 'Hail', snow: 'Snow', snowscape: 'Snow', chillyreception: 'Snow',
    };
    const terrainIds = { electricterrain: 'Electric', grassyterrain: 'Grassy', mistyterrain: 'Misty', psychicterrain: 'Psychic' };
    const weather = b.field.weather && weatherIds[b.field.weather.id];
    const terrain = b.field.terrain && terrainIds[b.field.terrain.id];
    const activeAbilities = Object.values(b.active || {}).map((m) => toId(m.ability));
    const neutralizing = activeAbilities.includes('neutralizinggas');

    const field = new C.Field({
      gameType: ctx ? ctx.gameType : 'Doubles',
      weather: weather || undefined,
      terrain: terrain || undefined,
      isTrickRoom: !!b.field.pseudo.trickroom,
      isBeadsOfRuin: !neutralizing && activeAbilities.includes('beadsofruin'),
      isSwordOfRuin: !neutralizing && activeAbilities.includes('swordofruin'),
      isTabletsOfRuin: !neutralizing && activeAbilities.includes('tabletsofruin'),
      isVesselOfRuin: !neutralizing && activeAbilities.includes('vesselofruin'),
    });

    const conditions = (b.sides[targetSide] && b.sides[targetSide].conditions) || {};
    if (field.defenderSide) {
      if (conditions.reflect) field.defenderSide.isReflect = true;
      if (conditions.lightscreen) field.defenderSide.isLightScreen = true;
      if (conditions.auroraveil) field.defenderSide.isAuroraVeil = true;
      const foeActive = Object.entries(b.active || {})
        .filter(([pos]) => sideOfPos(pos) === targetSide)
        .map(([, m]) => toId(m.ability));
      if (!neutralizing && foeActive.includes('friendguard')) field.defenderSide.isFriendGuard = true;
    }
    if (field.attackerSide && opts) {
      if (opts.helpingHand) field.attackerSide.isHelpingHand = true;
    }
    return field;
  }

  function findMySet(b, mon) {
    const pasted = findPastedSet(mon, b);
    const exact = b.myTeam.find((p) => {
      const id = parseIdent(p.ident);
      const visibleName = toId(mon.nick || mon.species);
      if (id && visibleName && toId(id.nick) === visibleName) return true;
      const battleSpecies = parseDetails(p.details).species;
      return sameSpecies(battleSpecies, mon.species) || sameSpecies(battleSpecies, resolvedSpecies(b, b.me, mon));
    });
    if (exact && pasted) return Object.assign({}, exact, pasted, { _sdaiSource: 'paste', name: pasted.name || parseDetails(exact.details).species });
    if (exact) return Object.assign({ _sdaiSource: 'battle' }, exact);
    if (pasted) return Object.assign({ _sdaiSource: 'paste' }, pasted);

    const C = CALC();
    const gctx = getCalcGen(C, b);
    const gen = gctx && gctx.gen;
    const ctx = gctx && gctx.ctx;
    const speciesName = resolvedSpecies(b, b.me, mon);
    const profile = usageDb[toId(speciesName)];
    const spread = profile && profile.spreads[0];
    const species = gen && gen.species.get(toId(speciesName));
    if (!profile || !spread || !species) return null;
    const stats = computeStatBlock(species.baseStats, {
      level: mon.level || (ctx ? ctx.defaultLevel : 50),
      isChampions: ctx ? ctx.isChampions : true,
      nature: spread.nature,
      sp: spread.sp,
      evs: ctx && !ctx.isChampions ? spToEvMap(spread.sp) : undefined,
    });
    return {
      _sdaiEstimate: true,
      ident: b.me + 'a: ' + mon.species,
      details: speciesName + ', L' + (mon.level || (ctx ? ctx.defaultLevel : 50)),
      condition: stats.hp + '/' + stats.hp,
      stats,
      moves: profile.moves.slice(0, 4).map((move) => move.name),
      item: profile.items[0] && profile.items[0].name,
      ability: profile.abilities[0] && profile.abilities[0].name,
    };
  }

  const SPREAD_MOVE_IDS = new Set([
    'heatwave', 'rockslide', 'earthquake', 'muddywater', 'dazzlinggleam', 'hypervoice',
    'makeitrain', 'clangingscales', 'blizzard', 'surf', 'discharge', 'eruption',
    'waterspout', 'expandingforce', 'bleakwindstorm', 'wildboltstorm', 'sandsearstorm',
    'glaciallance', 'astralbarrage', 'snarl', 'icywind', 'electroweb', 'bulldoze',
  ]);

  function checkMoveImmunity(move, targetMon, targetBuilt, b) {
    const abId = toId((targetBuilt && targetBuilt.ability) || (targetMon && targetMon.ability));
    const types = (targetBuilt && targetBuilt.types) || [];
    const flags = move.flags || {};
    const id = toId(move.name);
    if (move.type === 'Ground' && !isGroundedSpecies(types, abId, targetMon && targetMon.item, b)) {
      return 'Target is immune to Ground (Flying/Levitate).';
    }
    if (move.type === 'Electric' && ['lightningrod', 'voltabsorb', 'motordrive'].includes(abId)) {
      return 'Blocked by ' + ((targetBuilt && targetBuilt.ability) || 'Electric immunity') + '.';
    }
    if (move.type === 'Water' && ['waterabsorb', 'stormdrain', 'dryskin'].includes(abId)) {
      return 'Blocked by ' + ((targetBuilt && targetBuilt.ability) || 'Water immunity') + '.';
    }
    if (move.type === 'Fire' && ['flashfire', 'wellbakedbody'].includes(abId)) {
      return 'Blocked by ' + ((targetBuilt && targetBuilt.ability) || 'Fire immunity') + '.';
    }
    if (move.type === 'Grass' && abId === 'sapsipper') return 'Blocked by Sap Sipper.';
    if (abId === 'soundproof' && (flags.sound || ['hypervoice', 'snarl', 'clangingscales', 'boomburst', 'overdrive', 'perishsong', 'torchsong', 'alluringvoice'].includes(id))) {
      return 'Blocked by Soundproof.';
    }
    if (abId === 'bulletproof' && (flags.bullet || ['shadowball', 'sludgebomb', 'focusblast', 'aurasphere', 'energyball', 'weatherball', 'pollenpuff', 'electroball'].includes(id))) {
      return 'Blocked by Bulletproof.';
    }
    if (abId === 'goodasgold' && move.category === 'Status') return 'Blocked by Good as Gold.';
    return '';
  }

  function liveDamageGroups(b) {
    const C = CALC();
    if (!C || !C.Generations || !b.me) return { message: 'Damage calculator is not ready yet.', groups: [], incoming: [], speedOrder: [] };
    const gctx = getCalcGen(C, b);
    const gen = gctx.gen;
    const ctx = Object.assign({}, gctx.ctx, {
      myMegaUsed: !!(b.sides[b.me] && b.sides[b.me].megaUsed),
      simulateTera: !!simState.teraPreview,
    });

    const activeSnapshot = Object.entries(b.active).map(([pos, mon]) => [
      pos, mon.species, mon.cur, mon.max, mon.hp, mon.status, mon.item, mon.itemGone,
      mon.ability, mon.boosts, mon.terastallized, mon.teraType, mon.paradoxBoost, mon.protectedLastTurn,
      mon.protectedThisTurn, mon.actedThisTurn, mon.actedSinceEntry, mon.enteredTurn, mon.firstActiveTurn,
    ]);
    const turnKey = b.room + ':' + b.turn;
    if (simState.turnKey !== turnKey) {
      simState.turnKey = turnKey;
      simState.helpingHand = false;
      simState.crit = false;
      simState.teraPreview = false;
    }

    const cacheKey = JSON.stringify([
      b.room, b.turn, activeSnapshot, b.field, b.sides[b.me],
      b.sides[b.me === 'p1' ? 'p2' : 'p1'], simState, teamPasteText.length,
    ]);
    if (cacheKey === liveCacheKey && liveCacheValue) return liveCacheValue;

    const foeSide = b.me === 'p1' ? 'p2' : 'p1';
    const allies = Object.entries(b.active).filter(([pos]) => sideOfPos(pos) === b.me).map(([pos, mon]) => ({ pos, mon }));
    const foes = Object.entries(b.active).filter(([pos]) => sideOfPos(pos) === foeSide).map(([pos, mon]) => ({ pos, mon }));
    if (!allies.length || !foes.length) return { message: 'Waiting for active Pokémon on both sides.', groups: [], incoming: [], speedOrder: [] };

    const activeAbilities = Object.values(b.active).map((m) => toId(m.ability));
    const neutralizingGas = activeAbilities.includes('neutralizinggas');
    const terrainId = b.field.terrain && b.field.terrain.id;
    const weatherId = b.field.weather && b.field.weather.id;
    const trickRoom = !!(b.field.pseudo && b.field.pseudo.trickroom);

    // Pre-build both sides
    const builtAllies = [];
    for (const { pos, mon } of allies) {
      const set = findMySet(b, mon);
      if (!set) continue;
      try {
        const built = buildMine(C, gen, set, ctx, mon);
        if (!built) continue;
        const speedInfo = computeEffectiveSpeed(built.mon.rawStats.spe, {
          speBoost: mon.boosts && mon.boosts.spe,
          ability: built.ability,
          item: built.item,
          itemGone: mon.itemGone,
          status: mon.status,
          weather: weatherId,
          terrain: terrainId,
          tailwind: !!(b.sides[b.me].conditions && b.sides[b.me].conditions.tailwind),
          paradoxBoost: mon.paradoxBoost,
          slowStart: mon.slowStart,
          neutralizingGas,
        });
        builtAllies.push({ pos, rawMon: mon, built, speedInfo, set });
      } catch (e) {}
    }

    const builtFoes = [];
    for (const { pos, mon } of foes) {
      const foeSpecies = resolvedSpecies(b, foeSide, mon);
      const opp = buildOpp(C, gen, foeSpecies, mon, { b, side: foeSide, ctx });
      if (!opp) continue;
      const spec = gen.species.get(toId(opp.name));
      const speedOpts = {
        speBoost: mon.boosts && mon.boosts.spe,
        ability: opp.ability,
        item: opp.item,
        itemGone: mon.itemGone,
        itemUnknown: !(mon.item || mon.itemGone),
        status: mon.status,
        weather: weatherId,
        terrain: terrainId,
        tailwind: !!(b.sides[foeSide].conditions && b.sides[foeSide].conditions.tailwind),
        paradoxBoost: mon.paradoxBoost,
        slowStart: mon.slowStart,
        neutralizingGas,
      };
      const speedInfo = computeEffectiveSpeed(opp.atk.rawStats.spe, speedOpts);
      const bounds = spec ? speedBoundsForSpecies(spec.baseStats.spe, opp.level, ctx.isChampions, speedOpts) : null;
      const itemUnknown = !(mon.item || mon.itemGone);
      const scarfCommon = !!(opp.profile && opp.profile.items.some((i) => toId(i.name) === 'choicescarf' && i.usage >= 15));
      builtFoes.push({ pos, rawMon: mon, opp, speedInfo, bounds, itemUnknown, scarfCommon });
    }

    // Build Turn Order / Speed Comparison
    const speedParticipants = [
      ...builtAllies.map((a) => ({
        side: 'mine',
        name: a.built.name,
        spe: a.speedInfo.spe,
        baseSpe: a.built.mon.rawStats.spe,
        tags: a.speedInfo.tags,
        mon: a.rawMon,
        types: a.built.mon.types,
        ability: a.built.ability,
        item: a.built.item,
        moves: a.built.allMoveNames || [],
        bounds: null,
      })),
      ...builtFoes.map((f) => ({
        side: 'opp',
        name: f.opp.name,
        spe: f.speedInfo.spe,
        baseSpe: f.opp.atk.rawStats.spe,
        tags: f.speedInfo.tags,
        mon: f.rawMon,
        types: f.opp.atk.types,
        ability: f.opp.ability,
        item: f.opp.item,
        moves: f.opp.allMoveNames || [],
        bounds: f.bounds,
        itemUnknown: f.itemUnknown,
        scarfCommon: f.scarfCommon,
        estimated: true,
      })),
    ];
    speedParticipants.sort((a, b) => trickRoom ? (a.spe - b.spe) : (b.spe - a.spe));

    // Check active priority blockers on each side
    const foeHasPrioBlocker = !neutralizingGas && builtFoes.some((f) => ['armortail', 'queenlymajesty', 'dazzling'].includes(toId(f.opp.ability)));
    const allyHasPrioBlocker = !neutralizingGas && builtAllies.some((a) => ['armortail', 'queenlymajesty', 'dazzling'].includes(toId(a.built.ability)));

    // Incoming damage calculation FIRST so Best Move knows which allies face an OHKO!
    const incoming = [];
    const maxThreatOnAlly = {}; // pos -> { maxHigh, guaranteedKO, fastestThreatOutspeeds, hasSpreadThreat }
    let oppHasSpreadThreat = false;

    for (const f of builtFoes) {
      const guesses = opponentMoveData(b, f.rawMon);
      const candidateMoves = [
        ...guesses.known.map((name) => ({ name, source: 'Revealed' })),
        ...guesses.guesses.map((entry) => ({ name: entry.name, source: entry.usage.toFixed(0) + '% use' })),
      ].filter((entry, idx, arr) => arr.findIndex((c) => toId(c.name) === toId(entry.name)) === idx);

      const entries = [];
      for (const candidate of candidateMoves) {
        let move;
        try { move = new C.Move(gen, candidate.name); } catch (e) { continue; }
        if (move.category === 'Status' || move.bp <= 0) continue;
        if (SPREAD_MOVE_IDS.has(toId(move.name))) oppHasSpreadThreat = true;
        const prioInfo = movePriorityInfo(move, Object.assign({}, f.rawMon, { ability: f.opp.ability }), b);

        for (const a of builtAllies) {
          if (a.rawMon.protectedThisTurn || checkMoveImmunity(move, a.rawMon, a.built.mon, b)) continue;
          const field = makeCalcField(C, b, b.me, ctx, { crit: false });
          const calcDetails = safeCalcDetails(C, gen, f.opp.atk, a.built.mon, move, field);
          const range = calcDetails.range;
          const maxHp = a.built.mon.maxHP() || 1;
          const low = Math.round((range[0] / maxHp) * 1000) / 10;
          const high = Math.round((range[1] / maxHp) * 1000) / 10;
          const remHp = a.rawMon.cur != null && a.rawMon.max ? (a.rawMon.cur / a.rawMon.max) * maxHp : (a.rawMon.hp / 100) * maxHp;
          const koChance = koChanceFromRolls(calcDetails.rolls, remHp);
          const ko = range[0] >= remHp ? 'OHKO' : range[1] >= remHp ? 'Roll KO' : range[1] * 2 >= remHp ? '2HKO' : '';
          entries.push({ move: move.name, source: candidate.source, target: a.built.name, low, high, ko, koChance, prio: prioInfo.prio });

          const foeMinSpeed = f.bounds ? f.bounds.minEff : f.speedInfo.spe;
          const foeMaxSpeed = f.bounds ? (f.itemUnknown && f.scarfCommon ? f.bounds.maxScarfEff : f.bounds.maxEff) : f.speedInfo.spe;
          const foeMovesFirst = prioInfo.prio > 0 || (prioInfo.prio === 0 && (trickRoom ? foeMaxSpeed < a.speedInfo.spe : foeMinSpeed > a.speedInfo.spe));
          const cur = maxThreatOnAlly[a.pos] || { maxHigh: 0, koRisk: false, fasterKO: false, threatName: '', threatMove: '' };
          if (high > cur.maxHigh) cur.maxHigh = high;
          if (range[1] >= remHp) cur.koRisk = true;
          if (range[1] >= remHp && foeMovesFirst) {
            cur.fasterKO = true;
            if (high >= (cur.threatHigh || 0)) {
              cur.threatHigh = high;
              cur.threatName = f.opp.name;
              cur.threatMove = move.name;
            }
          }
          maxThreatOnAlly[a.pos] = cur;
        }
      }
      entries.sort((x, y) => y.high - x.high);
      incoming.push({ name: f.opp.name, spread: f.opp.spread, entries });
    }

    // Evaluate bench switches against the opponent's revealed and likely attacks.
    // A switch is recommended only when it materially reduces the incoming damage profile.
    const switchOptionsByPos = {};
    const benchMons = (b.sides[b.me].roster || []).filter((mon) => !mon.active && !mon.fainted);
    const builtBench = [];
    for (const benchMon of benchMons) {
      const set = findMySet(b, benchMon);
      if (!set) continue;
      try {
        const built = buildMine(C, gen, set, ctx, benchMon);
        if (built) builtBench.push({ rawMon: benchMon, built, set });
      } catch (e) {}
    }
    for (const activeAlly of builtAllies) {
      const currentRisk = (maxThreatOnAlly[activeAlly.pos] && maxThreatOnAlly[activeAlly.pos].maxHigh) || 0;
      if (currentRisk < 30 || !builtBench.length) continue;
      const options = [];
      for (const bench of builtBench) {
        let worstPct = 0;
        let worstMove = '';
        const immuneMoves = [];
        let checked = 0;
        for (const foe of builtFoes) {
          const guesses = opponentMoveData(b, foe.rawMon);
          const candidates = [
            ...guesses.known.map((name) => ({ name, source: 'Revealed' })),
            ...guesses.guesses.map((entry) => ({ name: entry.name, source: 'Usage' })),
          ].filter((entry, idx, arr) => arr.findIndex((x) => toId(x.name) === toId(entry.name)) === idx).slice(0, 5);
          for (const candidate of candidates) {
            let move;
            try { move = new C.Move(gen, candidate.name); } catch (e) { continue; }
            if (move.category === 'Status' || move.bp <= 0) continue;
            const field = makeCalcField(C, b, b.me, ctx, {});
            const range = safeCalcRange(C, gen, foe.opp.atk, bench.built.mon, move, field);
            const maxHp = bench.built.mon.maxHP() || 1;
            const pct = range[1] / maxHp * 100;
            checked++;
            if (range[1] === 0) immuneMoves.push(move.name);
            if (pct > worstPct) { worstPct = pct; worstMove = move.name; }
          }
        }
        if (!checked) continue;
        const improvement = currentRisk - worstPct;
        if (improvement < 12) continue;
        const immune = [...new Set(immuneMoves)];
        const score = Math.max(55, Math.min(98, Math.round(58 + improvement * 0.65 + (immune.length ? 8 : 0))));
        const reason = immune.length
          ? bench.built.name + ' blanks ' + immune.slice(0, 2).join('/') + '; estimated worst incoming hit is ' + worstPct.toFixed(1) + '%.'
          : 'Reduces the estimated worst incoming hit from ' + currentRisk.toFixed(1) + '% to ' + worstPct.toFixed(1) + '% (largest threat: ' + worstMove + ').';
        options.push({ move: 'Switch → ' + bench.built.name, target: 'self', tacticalScore: score, priority: 6, speedTag: 'Switch', reason, low: null, high: null, ko: '' });
      }
      options.sort((x, y) => y.tacticalScore - x.tacticalScore);
      if (options.length) switchOptionsByPos[activeAlly.pos] = options.slice(0, 2);
    }

    // Offensive damage calc + Best Move recommendations for each active ally
    const groups = [];
    for (const a of builtAllies) {
      const entries = [];
      const tactics = [];
      const allyThreat = maxThreatOnAlly[a.pos] || { maxHigh: 0, koRisk: false, fasterKO: false };

      for (const f of builtFoes) {
        const field = makeCalcField(C, b, foeSide, ctx, { helpingHand: simState.helpingHand });
        const foeGrounded = isGroundedSpecies(f.opp.def.types, f.opp.ability, f.rawMon.item, b);

        for (const move of a.built.moves) {
          const prioInfo = movePriorityInfo(move, Object.assign({}, a.rawMon, { ability: a.built.ability }), b);
          const immunityReason = f.rawMon.protectedThisTurn
            ? 'Target is protected this turn.'
            : checkMoveImmunity(move, f.rawMon, f.opp.def, b);
          const blockedByPriority = prioInfo.prio > 0 && (foeHasPrioBlocker || (terrainId === 'psychicterrain' && foeGrounded));
          const moveId = toId(move.name);
          const isSpread = SPREAD_MOVE_IDS.has(moveId) || move.target === 'allAdjacentFoes';

          const calcMove = simState.crit ? new C.Move(gen, move.name, { isCrit: true }) : move;
          const calcDetails = immunityReason
            ? { range: [0, 0], rolls: null }
            : safeCalcDetails(C, gen, a.built.mon, f.opp.def, calcMove, field);
          const range = calcDetails.range;
          const maxHp = f.opp.def.maxHP() || 1;
          const low = Math.round((range[0] / maxHp) * 1000) / 10;
          const high = Math.round((range[1] / maxHp) * 1000) / 10;
          const remHp = f.rawMon.cur != null && f.rawMon.max ? (f.rawMon.cur / f.rawMon.max) * maxHp : (f.rawMon.hp / 100) * maxHp;
          const koChance = immunityReason ? 0 : koChanceFromRolls(calcDetails.rolls, remHp);
          const ko = immunityReason ? 'Immune' : range[0] >= remHp ? 'OHKO' : range[1] >= remHp ? 'Roll KO' : range[1] * 2 >= remHp ? '2HKO' : '';

          const foeMinSpeed = f.itemUnknown && f.bounds ? f.bounds.minEff : (f.bounds ? f.bounds.minEff : f.speedInfo.spe);
          const foeMaxSpeed = f.itemUnknown && f.bounds
            ? (f.scarfCommon ? f.bounds.maxScarfEff : f.bounds.maxEff)
            : (f.bounds ? f.bounds.maxEff : f.speedInfo.spe);
          const myMovesFirst = prioInfo.prio > 0
            ? !blockedByPriority
            : (trickRoom ? a.speedInfo.spe < foeMinSpeed : a.speedInfo.spe > foeMaxSpeed);
          const foeMovesFirstGuaranteed = prioInfo.prio === 0 && (trickRoom
            ? foeMaxSpeed < a.speedInfo.spe
            : foeMinSpeed > a.speedInfo.spe);
          const speedUncertain = prioInfo.prio === 0 && !myMovesFirst && !foeMovesFirstGuaranteed;
          const isTie = prioInfo.prio === 0 && foeMinSpeed === foeMaxSpeed && a.speedInfo.spe === foeMinSpeed;
          const speedTag = prioInfo.prio > 0
            ? (blockedByPriority ? 'Prio Blocked' : 'Prio +' + prioInfo.prio)
            : isTie ? 'Speed Tie' : speedUncertain ? 'Speed uncertain' : myMovesFirst ? 'Moves 1st' : 'Opponent likely 1st';

          // Leads enter before turn 1; a switched-in Pokemon gets its first usable action
          // on the following turn, not on the turn it was switched in.
          const fresh = !a.rawMon.actedSinceEntry && b.turn === (a.rawMon.firstActiveTurn || a.rawMon.enteredTurn);
          const fakeOutWorks = moveId === 'fakeout' && fresh && !f.rawMon.actedThisTurn &&
            !f.opp.def.types.includes('Ghost') && !blockedByPriority && !immunityReason;
          const fakeOutDead = moveId === 'fakeout' && (!fresh || f.opp.def.types.includes('Ghost') || blockedByPriority || !!immunityReason);
          const fakeOutNoFlinch = moveId === 'fakeout' && fresh && f.rawMon.actedThisTurn && !fakeOutDead;

          let damageScore = immunityReason || blockedByPriority ? 0 : Math.min(100, Math.round(high * 0.65 + low * 0.35 + (ko === 'OHKO' ? 25 : ko === 'Roll KO' ? 12 : 0)));
          let tacticalScore = damageScore;
          if (immunityReason || blockedByPriority || fakeOutDead) {
            tacticalScore = 0;
          } else {
            if (fakeOutWorks) tacticalScore = Math.max(tacticalScore, 88);
            if (ko === 'OHKO' && myMovesFirst) tacticalScore = Math.min(100, tacticalScore + 14);
            else if (ko === 'Roll KO' && myMovesFirst) tacticalScore = Math.min(100, tacticalScore + 7);
            if (isSpread && builtFoes.length > 1 && high >= 35) tacticalScore = Math.min(100, tacticalScore + 8);
            if (allyThreat.fasterKO && prioInfo.prio <= 0) {
              const stopsThreat = toId(f.opp.name) === toId(allyThreat.threatName) && myMovesFirst && (ko === 'OHKO' || koChance >= 100);
              if (!stopsThreat) tacticalScore = Math.min(tacticalScore, 48);
            }
          }

          let reason = immunityReason || (blockedByPriority ? 'Priority blocked by Psychic Terrain / Armor Tail!' : '');
          if (!reason) {
            if (fakeOutWorks) reason = 'First action after entering: Fake Out can flinch before the target acts.';
            else if (fakeOutNoFlinch) reason = 'Fake Out can still deal damage, but this target has already acted so it cannot flinch.';
            else if (fakeOutDead) reason = 'Fake Out is unavailable: the user has already acted since entering, or the target is immune / priority-blocked.';
            else if (ko === 'OHKO' && myMovesFirst) reason = 'Clean OHKO before ' + f.opp.name + ' can act.';
            else if (ko === 'OHKO') reason = 'OHKOs ' + f.opp.name + (allyThreat.fasterKO ? ' (watch: opponent moves first & threatens KO!)' : ' (slower).');
            else if (isSpread && builtFoes.length > 1) reason = 'Strong spread pressure hitting both opponents.';
            else reason = 'Best direct damage (' + low + '–' + high + '%) into ' + f.opp.name + '.';
          }

          entries.push({
            move: move.name,
            target: f.opp.name,
            targetPos: f.pos,
            low,
            high,
            ko,
            koChance,
            isSpread,
            priority: prioInfo.prio,
            speedTag,
            blocked: !!(immunityReason || blockedByPriority || fakeOutDead),
            damageScore,
            tacticalScore,
            reason,
          });
        }
      }

      // Evaluate key Status / Utility moves on this Pokémon
      for (const moveName of a.built.allMoveNames || []) {
        const moveId = toId(moveName);
        let move;
        try { move = new C.Move(gen, moveName); } catch (e) { continue; }
        if (move.category !== 'Status') continue;
        const prioInfo = movePriorityInfo(move, Object.assign({}, a.rawMon, { ability: a.built.ability }), b);

        const sideConditions = b.sides[b.me].conditions || {};
        const incomingMoveCategories = incoming.flatMap((foe) => foe.entries.map((entry) => {
          try { return new C.Move(gen, entry.move).category; } catch (e) { return ''; }
        }));
        const physicalIncoming = incomingMoveCategories.filter((category) => category === 'Physical').length;
        const specialIncoming = incomingMoveCategories.filter((category) => category === 'Special').length;

        if (moveId === 'auroraveil' && !sideConditions.auroraveil &&
            (weatherId === 'snow' || weatherId === 'hail' || weatherId === 'snowscape')) {
          const teamThreatened = builtAllies.some((ally) => maxThreatOnAlly[ally.pos] && maxThreatOnAlly[ally.pos].koRisk);
          tactics.push({
            move: move.name, target: 'your side',
            tacticalScore: teamThreatened ? 91 : 82, priority: prioInfo.prio, speedTag: 'Screen',
            reason: 'Snow enables Aurora Veil: reduces physical and special damage to your whole side for several turns. Especially valuable before taking multiple attacks.',
          });
        } else if (moveId === 'reflect' && !sideConditions.reflect) {
          const score = physicalIncoming ? (physicalIncoming >= 2 ? 86 : 77) : 55;
          tactics.push({
            move: move.name, target: 'your side', tacticalScore: score, priority: prioInfo.prio, speedTag: 'Screen',
            reason: physicalIncoming ? 'Reduces physical damage to your side; current opponent move pool includes physical attacks.' : 'Sets physical protection for upcoming turns; little physical pressure is currently identified.',
          });
        } else if (moveId === 'lightscreen' && !sideConditions.lightscreen) {
          const score = specialIncoming ? (specialIncoming >= 2 ? 86 : 77) : 55;
          tactics.push({
            move: move.name, target: 'your side', tacticalScore: score, priority: prioInfo.prio, speedTag: 'Screen',
            reason: specialIncoming ? 'Reduces special damage to your side; current opponent move pool includes special attacks.' : 'Sets special protection for upcoming turns; little special pressure is currently identified.',
          });
        } else if (PROTECT_MOVES.has(moveId) && moveId !== 'endure') {
          const consecFail = a.rawMon.protectedLastTurn;
          const score = consecFail ? 12 : allyThreat.fasterKO ? 99 : allyThreat.koRisk ? 94 : 42;
          tactics.push({
            move: move.name, target: 'self', tacticalScore: score, priority: 4, speedTag: 'Prio +4',
            reason: consecFail ? 'Used Protect last turn — high chance to fail!' : allyThreat.fasterKO ? 'Opponent moves first and threatens OHKO — Protect scouts/stalls safely!' : 'Scout opponent double-ups or preserve HP.',
          });
        } else if (moveId === 'wideguard' && !ctx.isSingles) {
          tactics.push({
            move: move.name, target: 'your side', tacticalScore: oppHasSpreadThreat ? 80 : 35, priority: 3, speedTag: 'Prio +3',
            reason: oppHasSpreadThreat ? 'Blocks opponent spread moves (Heat Wave, Rock Slide, Hyper Voice, etc.).' : 'No major opponent spread threat detected right now.',
          });
        } else if (moveId === 'tailwind' && !(b.sides[b.me].conditions && b.sides[b.me].conditions.tailwind)) {
          const outspedCount = builtAllies.filter((al) => builtFoes.some((fo) => fo.speedInfo.spe >= al.speedInfo.spe)).length;
          const score = trickRoom ? 20 : outspedCount > 0 ? 84 : 62;
          tactics.push({
            move: move.name, target: 'your side', tacticalScore: score, priority: prioInfo.prio, speedTag: prioInfo.prio ? 'Prio +' + prioInfo.prio : 'Status',
            reason: trickRoom ? 'Trick Room is active — Tailwind will make your side move later!' : outspedCount > 0 ? 'Doubles team Speed so your attackers outspeed active threats.' : 'Secures speed advantage for upcoming switch-ins.',
          });
        } else if (moveId === 'trickroom') {
          const slowerCount = builtAllies.filter((al) => builtFoes.some((fo) => al.speedInfo.spe < fo.speedInfo.spe)).length;
          const score = trickRoom ? (slowerCount === 0 ? 78 : 15) : (slowerCount >= 1 ? 82 : 30);
          tactics.push({
            move: move.name, target: 'field', tacticalScore: score, priority: -7, speedTag: 'Prio -7',
            reason: trickRoom ? 'Reverses active Trick Room back to normal speed.' : 'Reverses speed order so slower partners move first.',
          });
        } else if ((moveId === 'followme' || moveId === 'ragepowder') && builtAllies.length > 1) {
          const partnerThreatened = builtAllies.some((other) => other.pos !== a.pos && maxThreatOnAlly[other.pos] && maxThreatOnAlly[other.pos].koRisk);
          tactics.push({
            move: move.name, target: 'your side', tacticalScore: partnerThreatened ? 82 : 60, priority: 2, speedTag: 'Prio +2',
            reason: partnerThreatened ? 'Redirects single-target attacks away from a threatened partner.' : 'Protects partner setup or fragile attacker.',
          });
        } else if (moveId === 'helpinghand' && builtAllies.length > 1) {
          tactics.push({
            move: move.name, target: 'partner', tacticalScore: 68, priority: 5, speedTag: 'Prio +5',
            reason: 'Boosts partner’s attack power by 1.5× (toggle Helping Hand below to preview exact KO rolls!).',
          });
        } else if (moveId === 'partingshot') {
          tactics.push({
            move: move.name, target: builtFoes[0].opp.name, tacticalScore: 70, priority: prioInfo.prio, speedTag: prioInfo.prio ? 'Prio +' + prioInfo.prio : 'Pivot',
            reason: 'Drops opponent offenses and pivots safely.',
          });
        } else if (['swordsdance', 'nastyplot', 'calmmind', 'dragondance', 'quiverdance', 'shellsmash'].includes(moveId)) {
          const score = allyThreat.fasterKO ? 28 : allyThreat.koRisk ? 45 : 70;
          tactics.push({
            move: move.name, target: 'self', tacticalScore: score, priority: 0, speedTag: 'Setup',
            reason: allyThreat.fasterKO ? 'Risky to set up while facing a faster OHKO.' : 'Boosts stats to break bulky targets.',
          });
        } else if (['spore', 'sleeppowder', 'willowisp', 'thunderwave', 'encore', 'taunt'].includes(moveId)) {
          tactics.push({
            move: move.name, target: builtFoes[0].opp.name, tacticalScore: 66, priority: prioInfo.prio, speedTag: prioInfo.prio ? 'Prio +' + prioInfo.prio : 'Disrupt',
            reason: 'Disrupts key threat or shuts down support/Trick Room.',
          });
        }
      }

      for (const option of (switchOptionsByPos[a.pos] || [])) tactics.push(option);

      entries.sort((x, y) => y.tacticalScore - x.tacticalScore || y.high - x.high);
      groups.push({ name: a.built.name, pos: a.pos, entries, tactics, threat: allyThreat });
    }

    const allySpeedByPos = Object.fromEntries(builtAllies.map((a) => [a.pos, a.speedInfo.spe]));
    groups.sort((a, b) => trickRoom
      ? (allySpeedByPos[a.pos] || 0) - (allySpeedByPos[b.pos] || 0)
      : (allySpeedByPos[b.pos] || 0) - (allySpeedByPos[a.pos] || 0));

    const actions = groups.flatMap((g) => g.entries.map((e) => Object.assign({ attacker: g.name, score: e.damageScore }, e)))
      .sort((a, b) => b.score - a.score || b.high - a.high);

    const optionsByGroup = groups.map((group) => {
      const options = group.entries.map((e) => Object.assign({ attacker: group.name }, e))
        .concat(group.tactics.map((t) => Object.assign({ attacker: group.name, low: null, high: null, ko: '' }, t)));
      options.sort((a, b) => (b.tacticalScore || 0) - (a.tacticalScore || 0) || (b.damageScore || 0) - (a.damageScore || 0));
      return options;
    });

    // Choose the two actions as a pair instead of blindly combining independent best moves.
    // The pair bonus rewards useful support + pressure and coordinated focus-fire KOs.
    let chosenPair = null;
    let chosenPairScore = -Infinity;
    if (optionsByGroup.length >= 2) {
      for (const first of optionsByGroup[0]) {
        for (const second of optionsByGroup[1]) {
          let pairScore = (first.tacticalScore || 0) + (second.tacticalScore || 0);
          const firstId = toId(first.move);
          const secondId = toId(second.move);
          const firstSupport = ['auroraveil', 'reflect', 'lightscreen', 'helpinghand', 'followme', 'ragepowder'].includes(firstId);
          const secondSupport = ['auroraveil', 'reflect', 'lightscreen', 'helpinghand', 'followme', 'ragepowder'].includes(secondId);
          const firstAttack = first.low != null && !first.blocked;
          const secondAttack = second.low != null && !second.blocked;

          if (firstSupport && secondAttack) pairScore += firstId === 'helpinghand' ? 16 : 13;
          if (secondSupport && firstAttack) pairScore += secondId === 'helpinghand' ? 16 : 13;

          // If both attacks hit the same target, reward combinations that reach a KO threshold.
          if (firstAttack && secondAttack && first.target && first.target === second.target) {
            const target = builtFoes.find((foe) => toId(foe.opp.name) === toId(first.target));
            if (target) {
              const remainingPct = target.rawMon.cur != null && target.rawMon.max
                ? (target.rawMon.cur / target.rawMon.max) * 100
                : target.rawMon.hp;
              const combinedHigh = (first.high || 0) + (second.high || 0);
              if (combinedHigh >= remainingPct) pairScore += 15;
              else pairScore += 4;
            }
          }

          // Avoid recommending two setup/support actions when the board needs immediate pressure.
          if (!firstAttack && !secondAttack && !firstSupport && !secondSupport) pairScore -= 8;
          if (pairScore > chosenPairScore) {
            chosenPairScore = pairScore;
            chosenPair = [first, second];
          }
        }
      }
    }

    const recommendations = groups.map((group, index) => {
      const options = optionsByGroup[index] || [];
      const best = chosenPair && chosenPair[index] ? chosenPair[index] : (options[0] || null);
      const alt = options.find((option) => best && (
        toId(option.move) !== toId(best.move) || toId(option.target || '') !== toId(best.target || '')
      )) || null;
      return {
        attacker: group.name,
        best,
        alt,
        threat: group.threat,
      };
    }).filter((recommendation) => recommendation.best);

    // Build the combined pair summary from the jointly selected actions.
    let turnPlan = '';
    if (recommendations.length >= 2) {
      const r1 = recommendations[0].best;
      const r2 = recommendations[1].best;
      turnPlan = r1.attacker + ': ' + r1.move + (r1.target && r1.target !== 'self' ? ' → ' + r1.target : '') +
        '  +  ' + r2.attacker + ': ' + r2.move + (r2.target && r2.target !== 'self' ? ' → ' + r2.target : '');
    } else if (recommendations.length === 1) {
      const r1 = recommendations[0].best;
      turnPlan = r1.attacker + ': ' + r1.move + (r1.target && r1.target !== 'self' ? ' → ' + r1.target : '');
    }

    let warning = '';
    if (!builtAllies.length) warning = 'Active Pokémon did not match your saved or battle sets. Paste your team in My Team.';

    liveCacheKey = cacheKey;
    liveCacheValue = {
      groups,
      incoming,
      actions,
      recommendations,
      turnPlan,
      speedOrder: speedParticipants,
      trickRoom,
      terrainId,
      weatherId,
      foeHasPrioBlocker,
      allyHasPrioBlocker,
      warning,
      ctx,
    };
    return liveCacheValue;
  }

  // ---------- type chart & helpers ----------
  const TYPE_WEAK_TO = {
    Normal: ['Fighting'], Fire: ['Water', 'Ground', 'Rock'], Water: ['Electric', 'Grass'], Electric: ['Ground'],
    Grass: ['Fire', 'Ice', 'Poison', 'Flying', 'Bug'], Ice: ['Fire', 'Fighting', 'Rock', 'Steel'],
    Fighting: ['Flying', 'Psychic', 'Fairy'], Poison: ['Ground', 'Psychic'], Ground: ['Water', 'Grass', 'Ice'],
    Flying: ['Electric', 'Ice', 'Rock'], Psychic: ['Bug', 'Ghost', 'Dark'], Bug: ['Fire', 'Flying', 'Rock'],
    Rock: ['Water', 'Grass', 'Fighting', 'Ground', 'Steel'], Ghost: ['Ghost', 'Dark'],
    Dragon: ['Ice', 'Dragon', 'Fairy'], Dark: ['Fighting', 'Bug', 'Fairy'], Steel: ['Fire', 'Fighting', 'Ground'],
    Fairy: ['Poison', 'Steel'],
  };
  const TYPE_RESISTS = {
    Normal: [], Fire: ['Fire', 'Grass', 'Ice', 'Bug', 'Steel', 'Fairy'],
    Water: ['Fire', 'Water', 'Ice', 'Steel'], Electric: ['Electric', 'Flying', 'Steel'],
    Grass: ['Water', 'Electric', 'Grass', 'Ground'], Ice: ['Ice'], Fighting: ['Bug', 'Rock', 'Dark'],
    Poison: ['Grass', 'Fighting', 'Poison', 'Bug', 'Fairy'], Ground: ['Poison', 'Rock'],
    Flying: ['Fighting', 'Bug', 'Grass'], Psychic: ['Fighting', 'Psychic'], Bug: ['Grass', 'Fighting', 'Ground'],
    Rock: ['Normal', 'Fire', 'Poison', 'Flying'], Ghost: ['Poison', 'Bug'],
    Dragon: ['Fire', 'Water', 'Electric', 'Grass'], Dark: ['Ghost', 'Dark', 'Psychic'],
    Steel: ['Normal', 'Flying', 'Rock', 'Bug', 'Steel', 'Grass', 'Psychic', 'Ice', 'Dragon', 'Fairy'],
    Fairy: ['Fighting', 'Bug', 'Dark'],
  };
  const TYPE_IMMUNE_TO = {
    Normal: ['Ghost'], Ground: ['Electric'], Flying: ['Ground'], Dark: ['Psychic'],
    Ghost: ['Normal', 'Fighting'], Fairy: ['Dragon'], Steel: ['Poison'],
  };

  function weaknessList(types) {
    const rows = [];
    for (const attack of Object.keys(TYPE_WEAK_TO)) {
      let multiplier = 1;
      for (const defend of types || []) {
        if ((TYPE_IMMUNE_TO[defend] || []).includes(attack)) { multiplier = 0; break; }
        if ((TYPE_WEAK_TO[defend] || []).includes(attack)) multiplier *= 2;
        else if ((TYPE_RESISTS[defend] || []).includes(attack)) multiplier *= 0.5;
      }
      if (multiplier > 1) rows.push({ type: attack, multiplier });
    }
    return rows.sort((a, b) => b.multiplier - a.multiplier || a.type.localeCompare(b.type));
  }

  function typeInfoFor(b, side, mon) {
    const C = CALC();
    const gctx = getCalcGen(C, b);
    const gen = gctx && gctx.gen;
    const speciesName = resolvedSpecies(b, side, mon);
    let spec = gen && gen.species.get(toId(speciesName));
    if (!spec) return null;
    if (mon && mon.terastallized && mon.teraType) {
      return { name: spec.name, types: [mon.teraType], weaknesses: weaknessList([mon.teraType]) };
    }
    const ownSet = side === (b && b.me) ? findMySet(b, mon) : null;
    const itemName = (mon && mon.item && !mon.itemGone ? mon.item : ownSet && ownSet.item) || '';
    const item = itemName && gen.items.get(toId(itemName));
    const mega = item && item.megaStone && item.megaStone[spec.name];
    if (mega) spec = gen.species.get(toId(mega)) || spec;
    return { name: spec.name, types: spec.types, weaknesses: weaknessList(spec.types) };
  }

  function formatSpreadPoints(sp, isEv) {
    const labels = { hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe' };
    const entries = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'].filter((stat) => sp && sp[stat]).map((stat) => sp[stat] + ' ' + labels[stat]);
    return entries.length ? entries.join(' / ') : (isEv ? '0 EVs' : '0 SP');
  }

  function contextSet(b, side, mon) {
    if (side === b.me) {
      const own = findMySet(b, mon);
      if (own && !own._sdaiEstimate) {
        return {
          moves: own.moves || mon.moves || [],
          ability: own.ability || mon.ability || '',
          source: own._sdaiSource === 'paste' ? 'saved paste' : 'battle set',
        };
      }
      return { moves: mon.moves || [], ability: mon.ability || '', source: 'revealed info' };
    }
    const profile = usageDb[toId(resolvedSpecies(b, side, mon))];
    return {
      moves: mon.moves && mon.moves.length ? mon.moves : profile ? profile.moves.map((move) => move.name) : [],
      ability: mon.ability || (profile && profile.abilities[0] ? profile.abilities[0].name : ''),
      source: mon.moves && mon.moves.length ? 'revealed + usage' : 'usage estimates',
    };
  }

  function moveContextFit(b, mon, moveName) {
    const foeSide = b.me === 'p1' ? 'p2' : 'p1';
    const allies = b.sides[foeSide].roster.filter((entry) => entry !== mon);
    const id = toId(moveName);
    const getAbility = (entry) => {
      const profile = usageDb[toId(resolvedSpecies(b, foeSide, entry))];
      return toId(entry.ability || (profile && profile.abilities[0] && profile.abilities[0].name));
    };
    const allyMoves = allies.flatMap((entry) => {
      const profile = usageDb[toId(resolvedSpecies(b, foeSide, entry))];
      return (entry.moves && entry.moves.length ? entry.moves : profile ? profile.moves.map((move) => move.name) : []).map(toId);
    });
    const abilities = allies.map(getAbility);
    const fit = { bonus: 0, note: '' };
    const C = CALC();
    const gctx = getCalcGen(C, b);
    const gen = gctx && gctx.gen;
    let moveType = '';
    try { if (gen) moveType = new C.Move(gen, moveName).type; } catch (e) {}
    const speedOf = (entry) => {
      const spec = gen && gen.species.get(toId(entry.species));
      return spec ? spec.baseStats.spe : 50;
    };
    if (moveType === 'Water' && abilities.includes('drizzle')) { fit.bonus = 4; fit.note = 'rain boosts Water'; }
    else if (id === 'tailwind' && allies.filter((entry) => speedOf(entry) >= 90).length >= 2) { fit.bonus = 4; fit.note = 'fast Tailwind partners'; }
    else if (id === 'trickroom' && allies.filter((entry) => speedOf(entry) <= 60).length >= 2) { fit.bonus = 4; fit.note = 'slow Trick Room partners'; }
    else if ((id === 'followme' || id === 'ragepowder') && allyMoves.some((move) => ['trickroom', 'swordsdance', 'nastyplot', 'calmmind', 'dragondance'].includes(move))) { fit.bonus = 4; fit.note = 'protects setup/TR'; }
    else if (id === 'fakeout') { fit.bonus = 2; fit.note = 'turn-1 tempo'; }
    else if (id === 'weatherball' && abilities.some((ability) => ['drizzle', 'drought', 'sandstream', 'snowwarning'].includes(ability))) { fit.bonus = 4; fit.note = 'weather synergy'; }
    else if ((id === 'blizzard' && abilities.includes('snowwarning')) || (id === 'hurricane' && abilities.includes('drizzle')) || (id === 'solarbeam' && abilities.includes('drought'))) { fit.bonus = 4; fit.note = 'matches weather'; }
    return fit;
  }

  function opponentMoveData(b, mon) {
    const foeSide = b.me === 'p1' ? 'p2' : 'p1';
    const profile = usageDb[toId(resolvedSpecies(b, foeSide, mon))];
    const known = [...new Set((mon.moves || []).filter(Boolean))];
    if (!profile) return { known, guesses: [], available: false };
    const knownIds = new Set(known.map(toId));
    const guesses = profile.moves.filter((move) => !knownIds.has(toId(move.name))).map((move) => {
      const fit = moveContextFit(b, mon, move.name);
      return { name: move.name, usage: move.usage, fit: fit.note, rank: move.usage + fit.bonus };
    }).sort((a, b) => b.rank - a.rank).slice(0, 3);
    return { known, guesses, available: true };
  }

  function opponentSpreadGuesses(b, mon) {
    if (!usageStatus || usageStatus === 'idle') return [];
    const foeSide = b.me === 'p1' ? 'p2' : 'p1';
    const speciesName = resolvedSpecies(b, foeSide, mon);
    const profile = usageDb[toId(speciesName)];
    if (!profile || !profile.spreads || !profile.spreads.length) return [];
    const team = b.sides[foeSide].roster;
    const allyMoves = team.filter((entry) => entry !== mon).flatMap((entry) => {
      const context = contextSet(b, foeSide, entry);
      return moveLabels(context.moves).map(toId);
    });
    const hasTailwind = allyMoves.includes('tailwind');
    const hasTrickRoom = allyMoves.includes('trickroom');
    const hasSupport = ['fakeout', 'followme', 'ragepowder', 'helpinghand'].some((id) => allyMoves.includes(id));
    const moveNames = profile.moves.map((entry) => toId(entry.name));
    const specialMoves = ['heatwave', 'weatherball', 'dragonpulse', 'dracometeor', 'hurricane', 'hydropump', 'muddywater', 'icebeam', 'moonblast', 'dazzlinggleam', 'shadowball', 'makeitrain'];
    const physicalMoves = ['earthquake', 'rockslide', 'closecombat', 'flareblitz', 'wavecrash', 'lastrespects', 'dragonclaw', 'knockoff', 'suckerpunch', 'stompingtantrum'];
    const specialLean = moveNames.filter((id) => specialMoves.includes(id)).length > moveNames.filter((id) => physicalMoves.includes(id)).length;
    return profile.spreads.map((spread) => {
      const sp = spread.sp || {};
      const notes = [];
      let rank = spread.usage || 0;
      if (hasTailwind && (sp.spe || 0) >= 24) { rank += 4; notes.push('Tailwind fit'); }
      if (hasTrickRoom && (sp.spe || 0) <= 8) { rank += 5; notes.push('Trick Room fit'); }
      if (hasSupport && (sp.hp || 0) + (sp.def || 0) + (sp.spd || 0) >= 32) { rank += 2; notes.push('bulky support'); }
      if (specialLean && (sp.spa || 0) >= (sp.atk || 0)) { rank += 2; notes.push('special offense'); }
      if (!specialLean && (sp.atk || 0) >= (sp.spa || 0)) { rank += 2; notes.push('physical offense'); }
      return { nature: spread.nature || 'Serious', sp, usage: spread.usage || 0, notes, rank };
    }).sort((a, b) => b.rank - a.rank).slice(0, 3);
  }

  // ---------- UI styling & renderer ----------
  let appHost = null;
  let appShadow = null;
  let activeTab = 'team'; // 'team' | 'lead' | 'moves' | 'guide'
  let appCollapsed = false;
  let renderTimer = null;
  let dragState = null;

  const UI_CSS = `
    :host { all: initial; display:block; color-scheme: dark; }
    * { box-sizing: border-box; }
    .shell { width: 392px; max-width: calc(100vw - 18px); max-height: min(82vh, 780px); display:flex; flex-direction:column;
      overflow:hidden; border:1px solid #303d52; border-radius:14px; background:#0f1724; color:#eaf0fa;
      box-shadow:0 16px 52px #000b; font:12.5px/1.42 system-ui,-apple-system,Segoe UI,sans-serif; }
    .top { padding:10px 13px 9px; background:linear-gradient(130deg,#182c45,#131c2b); border-bottom:1px solid #28364b; cursor:grab; user-select:none; }
    .top:active { cursor:grabbing; }
    .brand { display:flex; align-items:center; gap:9px; }
    .logo { width:28px;height:28px;border-radius:9px;display:grid;place-items:center;background:#244162;color:#8ad4ff;font-weight:800;font-size:14px;flex-shrink:0; }
    .title { font-size:13.5px;font-weight:750;letter-spacing:.1px;flex:1;min-width:0; }
    .sub { color:#94a7be;font-size:10.5px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
    .iconbtn,.tab { font:inherit;border:0;cursor:pointer;color:inherit; }
    .iconbtn { width:26px;height:26px;border-radius:8px;background:#ffffff12;color:#c0cde0;flex-shrink:0; }
    .iconbtn:hover,.tab:hover { background:#ffffff1c; }
    .status { display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border-radius:20px;background:#ffffff0e;color:#b2c0d6;font-size:10px;white-space:nowrap; }
    .dot { width:7px;height:7px;border-radius:100%;background:#8390a3; }
    .dot.good { background:#44d59a;box-shadow:0 0 8px #44d59a80; }
    .dot.wait { background:#f1bd4b; }
    .tabs { display:flex;gap:4px;padding:6px 8px;background:#111927;border-bottom:1px solid #233146; }
    .tab { flex:1;padding:7px 4px;border-radius:8px;background:transparent;color:#99a8bd;font-size:11px;font-weight:700;white-space:nowrap; }
    .tab.active { color:#eef6ff;background:#233b56;box-shadow:inset 0 0 0 1px #36597f; }
    .body { overflow:auto;padding:11px;min-height:0; }
    .section { margin-bottom:12px; }
    .sectitle { font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:#8ea4be;font-weight:800;margin:0 0 6px; }
    .card { border:1px solid #263549;border-radius:10px;background:#162131;padding:9px 10px;margin-bottom:8px; }
    .hero { background:linear-gradient(135deg,#18364c,#19283a);border-color:#2d5977; }
    .dangerCard { background:linear-gradient(135deg,#351b24,#201723);border-color:#693040; }
    .privateBanner { background:linear-gradient(135deg,#2e2516,#1b1922);border:1px solid #6b5328;border-radius:10px;padding:9px 10px;margin-bottom:8px; }
    .heroLabel { color:#86cfff;font-size:10px;text-transform:uppercase;letter-spacing:.09em;font-weight:800;margin-bottom:3px; }
    .dangerLabel { color:#ff9ca9;font-size:10px;text-transform:uppercase;letter-spacing:.09em;font-weight:800;margin-bottom:3px; }
    .heroText { font-size:14.5px;font-weight:750; }
    .muted { color:#98a9be;font-size:11px; }
    .tiny { color:#8496ad;font-size:10px;line-height:1.38; }
    .row { display:flex;align-items:center;gap:7px;flex-wrap:wrap; }
    .between { display:flex;align-items:center;justify-content:space-between;gap:8px; }
    .pill { display:inline-flex;align-items:center;padding:2px 7px;border-radius:20px;background:#223249;color:#bfd0e3;font-size:10px;margin:2px 3px 2px 0;font-weight:600; }
    .pill.green { background:#143b2f;color:#80e5bf; }
    .pill.gold { background:#3c321b;color:#f4d37a; }
    .pill.red { background:#45212a;color:#ff9ba7; }
    .pill.blue { background:#1a3656;color:#93d2ff; }
    .typechip { display:inline-flex;align-items:center;padding:1.5px 6px;border-radius:99px;margin:2px 3px 2px 0;font-size:9px;font-weight:800;letter-spacing:.02em;color:#10131a;text-shadow:0 1px #ffffff55; }
    .type-normal { background:#a8a878; }.type-fire { background:#f08030; }.type-water { background:#6890f0; }
    .type-electric { background:#f8d030; }.type-grass { background:#78c850; }.type-ice { background:#98d8d8; }
    .type-fighting { background:#c03028;color:#fff; }.type-poison { background:#a040a0;color:#fff; }
    .type-ground { background:#e0c068; }.type-flying { background:#a890f0; }.type-psychic { background:#f85888;color:#fff; }
    .type-bug { background:#a8b820; }.type-rock { background:#b8a038; }.type-ghost { background:#705898;color:#fff; }
    .type-dragon { background:#7038f8;color:#fff; }.type-dark { background:#705848;color:#fff; }
    .type-steel { background:#b8b8d0; }.type-fairy { background:#ee99ac; }
    .bar { height:6px;border-radius:99px;background:#263448;overflow:hidden;flex:1;min-width:45px; }
    .fill { height:100%;border-radius:99px;background:#43c797; }
    .fill.mid { background:#e2b34f; }
    .fill.low { background:#e26a76; }
    .monname { font-weight:750; }
    .grid2 { display:grid;grid-template-columns:1fr 1fr;gap:7px; }
    .activeMon { min-width:0;border:1px solid #293a50;background:#162231;border-radius:9px;padding:8px; }
    .hp { font-size:10px;color:#b8c6d8;white-space:nowrap; }
    .table { width:100%;border-collapse:collapse;font-size:11px; }
    .table th { text-align:left;color:#8fa3bb;font-size:10px;font-weight:700;padding:4px 3px;border-bottom:1px solid #28374b; }
    .table td { padding:5px 3px;border-bottom:1px solid #223044;vertical-align:top; }
    .badge { display:inline-flex;padding:2px 6px;border-radius:5px;background:#352f1c;color:#eed07c;font-size:9.5px;font-weight:700;white-space:nowrap; }
    .badge.ko { background:#184434;color:#7ef0c2; }
    .badge.danger { background:#4c202a;color:#ff9ba8; }
    .badge.fast { background:#1b3b55;color:#8dd4ff; }
    .empty { border:1px dashed #334358;border-radius:10px;padding:13px;text-align:center;color:#9eb0c4;font-size:11.5px; }
    .team-paste { width:100%;min-height:145px;resize:vertical;border:1px solid #33465e;border-radius:8px;background:#0c1420;color:#eaf0fa;padding:8px;font:11px/1.42 ui-monospace,SFMono-Regular,Consolas,monospace; }
    .actionbtn { border:1px solid #325470;border-radius:8px;background:#1d3c56;color:#eaf4ff;padding:6px 9px;font:650 11px system-ui;cursor:pointer; }
    .actionbtn:hover { background:#275273; }
    .actionbtn.ghost { background:#172231;border-color:#2e3f56;color:#b6c6da; }
    .actionbtn.ghost:hover { background:#223146; }
    .togglebtn { border:1px solid #2d3f57;border-radius:99px;background:#162232;color:#a8b8cd;padding:3px 9px;font:650 10px system-ui;cursor:pointer; }
    .togglebtn.on { background:#1e4766;border-color:#4481ad;color:#e8f5ff; }
    .modegroup { display:inline-flex;border:1px solid #2d3e54;border-radius:8px;overflow:hidden;background:#101927; }
    .modebtn { border:0;background:transparent;color:#95a7be;padding:4px 8px;font:650 10px system-ui;cursor:pointer; }
    .modebtn.active { background:#24415e;color:#ebf5ff; }
    details.collapse > summary { cursor:pointer;list-style:none;font-weight:750;font-size:11px;color:#b8c8dc;display:flex;align-items:center;justify-content:space-between; }
    details.collapse > summary::-webkit-details-marker { display:none; }
    .foot { border-top:1px solid #233146;padding:7px 12px;color:#7c8ea4;font-size:10px;background:#111927;display:flex;justify-content:space-between;gap:8px; }
    .collapsed { border:1px solid #354962;border-radius:99px;background:#132134;color:#e7f2ff;padding:8px 13px;font:650 12px system-ui;cursor:pointer;box-shadow:0 8px 24px #0009; }
    .speedRow { display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 0;border-bottom:1px solid #223044;font-size:11px; }
    .speedRow:last-child { border-bottom:0; }
    @media(max-width:520px) { .shell { width:calc(100vw - 14px);max-width:calc(100vw - 14px);max-height:76vh; } }
  `;

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderApp();
    }, 90);
  }

  function getVisibleRoomId() {
    const m = /^\/(battle-[a-z0-9-]+)/i.exec(window.location.pathname || '');
    return m ? m[1] : '';
  }

  function currentBattle() {
    const routeRoom = getVisibleRoomId();
    if (routeRoom && battles[routeRoom]) return battles[routeRoom];
    return lastRoom && battles[lastRoom] ? battles[lastRoom] : null;
  }

  function saveTeamPaste() {
    const input = appShadow && appShadow.querySelector('.team-paste');
    if (input) teamPasteText = input.value;
    const parsed = parseShowdownTeam(teamPasteText, teamMode);
    if (parsed.errors.length) {
      teamPasteSets = [];
      teamPasteError = parsed.errors.join(' ');
      teamPasteStatus = 'Team paste not saved.';
      renderApp(true);
      return;
    }
    teamPasteSets = parsed.sets;
    teamPasteInferredMode = parsed.inferredMode;
    teamPasteError = parsed.warnings.join(' ');
    teamPasteStatus = 'Saved ' + teamPasteSets.length + ' set' + (teamPasteSets.length === 1 ? '' : 's') +
      ' (' + (parsed.inferredMode === 'champions' ? 'Champions SPs' : 'Standard EVs') + ').';
    try {
      localStorage.setItem(TEAM_PASTE_KEY, teamPasteText);
      localStorage.setItem(TEAM_MODE_KEY, teamMode);
    } catch (e) {
      teamPasteError = 'Browser storage unavailable; kept for this session only. ' + teamPasteError;
    }
    liveCacheKey = '';
    liveCacheValue = null;
    Object.values(battles).forEach((battle) => {
      if (battle.phase === 'preview' || battle.phase === 'battle') {
        battle.scored = false;
        battle.preview = null;
        maybeScore(battle);
      }
    });
    renderApp(true);
  }

  function clearTeamPaste() {
    teamPasteText = '';
    teamPasteSets = [];
    teamPasteError = '';
    teamPasteStatus = 'Cleared saved team.';
    try { localStorage.removeItem(TEAM_PASTE_KEY); } catch (e) {}
    liveCacheKey = '';
    liveCacheValue = null;
    renderApp(true);
  }

  function renderMonCard(b, mon, side, active) {
    const hp = mon.hp == null ? 100 : Math.max(0, Math.min(100, Number(mon.hp)));
    const typeSide = side === 'mine' ? b.me : (b.me === 'p1' ? 'p2' : 'p1');
    const typeInfo = typeInfoFor(b, typeSide, mon);
    const typeChips = typeInfo ? typeInfo.types.map((t) => '<span class="typechip type-' + toId(t) + '">' + esc(t) + '</span>').join('') : '';
    const known = [mon.item && !mon.itemGone ? mon.item : '', mon.ability || '', mon.terastallized ? 'Tera ' + mon.teraType : '']
      .filter(Boolean).map((x) => '<span class="pill">' + esc(x) + '</span>').join('');
    const moves = (mon.moves || []).map((x) => '<span class="pill">' + esc(x) + '</span>').join('');
    return '<div class="activeMon"><div class="between"><span class="monname">' + esc(mon.species) + '</span>' +
      (active ? '<span class="pill green">Active</span>' : mon.fainted ? '<span class="pill red">Fainted</span>' : '') + '</div>' +
      (typeChips ? '<div style="margin-top:2px">' + typeChips + '</div>' : '') +
      '<div class="row" style="margin:5px 0"><div class="bar"><div class="fill ' + hpTone(hp) + '" style="width:' + hp + '%"></div></div>' +
      '<span class="hp">' + (mon.cur != null && mon.max ? mon.cur + '/' + mon.max : Math.round(hp) + '%') + '</span></div>' +
      (mon.status ? '<span class="pill gold">' + esc(mon.status) + '</span>' : '') + known +
      (moves ? '<div style="margin-top:3px">' + moves + '</div>' : '') + '</div>';
  }

  function hpTone(pct) { return pct <= 25 ? 'low' : pct <= 55 ? 'mid' : ''; }

  // ---------- Tab 1: My Team ----------
  function renderMyTeamTab(b) {
    const C = CALC();
    const gctx = getCalcGen(C, b);
    const gen = gctx && gctx.gen;
    const ctx = gctx && gctx.ctx;
    const activeMode = teamMode;

    let html = '<div class="section"><div class="between" style="margin-bottom:6px"><div class="sectitle" style="margin:0">Paste your team</div>' +
      '<div class="modegroup">' +
      [['auto', 'Auto'], ['champions', 'SPs'], ['standard', 'EVs']].map(([id, label]) =>
        '<button class="modebtn ' + (activeMode === id ? 'active' : '') + '" data-mode="' + id + '">' + label + '</button>'
      ).join('') + '</div></div>' +
      '<div class="tiny" style="margin-bottom:6px">Paste your 6 Showdown sets below so the assistant knows exact Speed, bulk, and KO rolls. Supports Champions Stat Points (0–32, max 66) & Standard Gen 9 EVs (0–252, max 510 + IVs + Tera).</div>' +
      '<textarea class="team-paste" spellcheck="false" placeholder="Charizard @ Charizardite Y&#10;Ability: Drought&#10;Quiet Nature&#10;SPs: 32 HP / 2 Def / 32 SpA&#10;- Heat Wave&#10;- Weather Ball&#10;- Ancient Power&#10;- Protect">' + esc(teamPasteText) + '</textarea>' +
      '<div class="between" style="margin-top:6px"><div class="row"><button class="actionbtn" data-action="save-team-paste">Save Team</button><button class="actionbtn ghost" data-action="clear-team-paste">Clear</button></div><span class="tiny">' + esc(teamPasteStatus) + '</span></div>' +
      (teamPasteError ? '<div class="tiny" style="margin-top:5px;color:#ff9da7">' + esc(teamPasteError) + '</div>' : '') + '</div>';

    // Determine sets to analyze for Archetype + Stats (prefer live battle sets/paste merge, else pasted sets)
    const archEntries = [];
    const statRows = [];

    if (b && b.me && b.sides[b.me].roster.length) {
      for (const mon of b.sides[b.me].roster) {
        const own = findMySet(b, mon);
        const speciesName = resolvedSpecies(b, b.me, mon);
        const spec = gen && gen.species.get(toId(speciesName));
        let built = null;
        try { if (own && gen) built = buildMine(C, gen, own, ctx, mon); } catch (e) {}
        const stats = (built && built.mon.rawStats) || (own && own.stats) || null;
        const types = (built && built.mon.types) || (spec && spec.types) || [];
        const moves = (built && built.allMoveNames) || (own && own.moves) || mon.moves || [];
        const ability = (built && built.ability) || (own && own.ability) || mon.ability || '';
        const item = (built && built.item) || (own && own.item) || mon.item || '';
        archEntries.push({
          species: (built && built.species) || speciesName,
          ability, item, moves, types,
          spe: stats ? stats.spe : 0,
          baseSpe: spec ? spec.baseStats.spe : 70,
        });
        statRows.push({
          name: (built && built.name) || speciesName,
          nick: (built && built.nick) || (mon.nick && toId(mon.nick) !== toId(speciesName) ? mon.nick : ''),
          item, ability, teraType: (own && own.teraType) || mon.teraType || '',
          moves: moveLabels(moves), stats, types,
          source: own && !own._sdaiEstimate ? (own._sdaiSource === 'paste' ? 'Paste' : 'Battle') : 'Est.',
        });
      }
    } else if (teamPasteSets.length) {
      for (const p of teamPasteSets) {
        const spec = gen && gen.species.get(toId(p.species));
        let built = null;
        try { if (gen) built = buildMine(C, gen, p, ctx, null); } catch (e) {}
        const stats = (built && built.mon.rawStats) || (spec ? computeStatBlock(spec.baseStats, {
          level: p.level || (ctx ? ctx.defaultLevel : 50),
          isChampions: ctx ? ctx.isChampions : teamPasteInferredMode === 'champions',
          nature: p.nature, sp: p.sp, evs: p.evs, ivs: p.ivs,
        }) : null);
        const types = (built && built.mon.types) || (spec && spec.types) || [];
        archEntries.push({
          species: (built && built.species) || p.species,
          ability: (built && built.ability) || p.ability,
          item: p.item, moves: p.moves, types,
          spe: stats ? stats.spe : 0,
          baseSpe: spec ? spec.baseStats.spe : 70,
        });
        statRows.push({
          name: (built && built.name) || p.species,
          nick: (built && built.nick) || (p.name && toId(p.name) !== toId(p.species) ? p.name : ''),
          item: p.item, ability: (built && built.ability) || p.ability,
          teraType: p.teraType || '',
          moves: p.moves, stats, types, source: 'Paste',
        });
      }
    }

    const arch = analyzeTeamArchetype(archEntries, b, b && b.me);
    html += '<div class="card hero"><div class="between"><div><div class="heroLabel">Detected Team Archetype</div><div class="heroText">' + esc(arch.primary) + '</div></div>' +
      '<span class="pill blue">' + arch.speedProfile.fast + 'F · ' + arch.speedProfile.mid + 'M · ' + arch.speedProfile.slow + 'S</span></div>' +
      '<div class="muted" style="margin-top:4px">' + esc(arch.summary) + '</div>' +
      (arch.tags.length ? '<div style="margin-top:5px">' + arch.tags.map((t) => '<span class="pill">' + esc(t) + '</span>').join('') + '</div>' : '') +
      (arch.weaknesses.length ? '<div class="tiny" style="margin-top:6px"><b>Shared team weaknesses:</b> ' +
        arch.weaknesses.map((w) => w.count + '× weak to ' + w.type + (w.resists ? ' (' + w.resists + ' resist)' : ' (0 resists!)')).join(' · ') + '</div>' : '') +
      '</div>';

    if (statRows.length) {
      html += '<div class="section"><div class="sectitle">Your team breakdown · ' + statRows.length + ' sets</div>';
      for (const r of statRows) {
        html += '<div class="card"><div class="between"><span><b>' + esc(r.name) + '</b>' + (r.nick ? ' <span class="tiny">(' + esc(r.nick) + ')</span>' : '') + '</span><span class="pill ' + (r.source === 'Paste' ? 'green' : '') + '">' + esc(r.source) + '</span></div>' +
          (r.types.length ? '<div style="margin-top:2px">' + r.types.map((t) => '<span class="typechip type-' + toId(t) + '">' + esc(t) + '</span>').join('') + '</div>' : '') +
          '<div style="margin-top:4px">' +
          (r.item ? '<span class="pill">@ ' + esc(r.item) + '</span>' : '') +
          (r.ability ? '<span class="pill">' + esc(r.ability) + '</span>' : '') +
          (r.teraType ? '<span class="pill gold">Tera ' + esc(r.teraType) + '</span>' : '') +
          '</div>' +
          (r.stats ? '<div class="tiny" style="margin-top:4px">Stats: <b>' + r.stats.hp + '</b> HP · ' + r.stats.atk + ' Atk · ' + r.stats.def + ' Def · ' + r.stats.spa + ' SpA · ' + r.stats.spd + ' SpD · <b style="color:#8dd4ff">' + r.stats.spe + ' Spe</b></div>' : '') +
          (r.moves.length ? '<div style="margin-top:4px">' + r.moves.map((m) => '<span class="pill">' + esc(m) + '</span>').join('') + '</div>' : '') +
          '</div>';
      }
      html += '</div>';
    }

    return html;
  }

  // ---------- Tab 2: Lead (Bring, Opponent's Lead, Key OHKO) ----------
  function renderLeadTab(b) {
    if (!b) {
      const teams = domFeed.teams.length ? '<div class="section"><div class="sectitle">Teams visible on the page</div>' + domFeed.teams.map((team) =>
        '<div class="card"><b>' + esc(team.player) + '</b><div class="muted" style="margin-top:4px">' + team.species.map(esc).join(' · ') + '</div></div>').join('') + '</div>' : '';
      return '<div class="empty">' + (battleRouteOpen()
        ? 'Visible-log reader active. Waiting to identify both preview teams…'
        : 'Enter a Showdown battle (Team Preview) to get Bring 4, Lead, Opponent Lead, and Key OHKOs.') + '</div>' + teams;
    }
    const r = b.preview;
    if (!r) {
      const foeSide = b.me === 'p1' ? 'p2' : 'p1';
      const teamCounts = b.me ? b.sides[b.me].roster.length + ' yours · ' + b.sides[foeSide].roster.length + ' opp' : 'both teams';
      return '<div class="empty">Reading Team Preview (' + esc(teamCounts) + ')… Recommendations calculate once both rosters appear.</div>';
    }
    if (r.error) return '<div class="empty">Preview score unavailable: ' + esc(r.error) + '</div>';

    const name = (i) => esc(r.mine[i].name) + (r.mine[i].mega ? ' <span class="pill gold">Mega</span>' : '');
    const opponentName = (j) => r.opponentStats[j] ? esc(r.opponentStats[j].name) : 'Unknown';
    const quality = (score) => score >= 75 ? 'strong' : score >= 60 ? 'favorable' : score >= 45 ? 'even' : 'rough';

    // 1. Your Lead + Bring 4
    let html = '<div class="card hero"><div class="between"><div><div class="heroLabel">Your Lead &amp; Bring</div><div class="heroText">' +
      r.leads.map(name).join(' <span class="muted">+</span> ') + '</div></div><span class="badge">' + r.leadScore + '/100</span></div>' +
      '<div class="muted" style="margin-top:6px"><b>Bring:</b> ' + r.bring.map((i) => esc(r.mine[i].name)).join(' · ') + '</div>' +
      '<div class="tiny" style="margin-top:4px"><b>Back 2:</b> ' + (r.back.length ? r.back.map((i) => esc(r.mine[i].name)).join(' · ') : 'none') +
      ' &nbsp;|&nbsp; <b>Leave out:</b> ' + (r.doNotBring.length ? r.doNotBring.map((i) => esc(r.mine[i].name)).join(' · ') : 'none') + '</div>' +
      (r.leadReasons || []).map((reason) => '<div class="tiny" style="margin-top:3px">• ' + esc(reason) + '</div>').join('') +
      (r.leadRunnerUp ? '<div class="tiny" style="margin-top:4px;color:#8fa6c2">Alt lead: ' + esc(r.leadRunnerUp.names.join(' + ')) + ' (' + r.leadRunnerUp.score + '/100)</div>' : '') +
      '</div>';

    // 2. Opponent's Lead & Archetype
    html += '<div class="card"><div class="between"><div><div class="sectitle" style="margin:0">Opponent’s Likely Lead</div><div class="heroText">' +
      r.opponentLeads.map(opponentName).join(' <span class="muted">+</span> ') + '</div></div><span class="badge">' + r.opponentLeadScore + '/100</span></div>' +
      (r.opponentArchetype ? '<div style="margin-top:4px"><span class="pill blue">Archetype: ' + esc(r.opponentArchetype.primary) + '</span>' +
        r.opponentArchetype.tags.slice(0, 3).map((t) => '<span class="pill">' + esc(t) + '</span>').join('') + '</div>' : '') +
      '<div class="muted" style="margin-top:5px"><b>Likely Bring:</b> ' + r.opponentBring.map((j) => opponentName(j)).join(' · ') + '</div>' +
      '<div class="tiny" style="margin-top:3px">Head-to-head lead matchup (yours vs theirs): <b>' + r.headToHeadScore + '/100</b></div>' +
      (r.opponentLeadReasons || []).map((reason) => '<div class="tiny" style="margin-top:3px">• ' + esc(reason) + '</div>').join('') +
      '</div>';

    // 3. Key OHKO Section
    html += '<div class="section"><div class="sectitle">Key OHKOs</div>';
    html += '<details class="card collapse" data-dkey="ohko-yours" ' + (openDetails.has('ohko-yours') ? 'open' : '') + '>' +
      '<summary><span>Your Key OHKOs (' + (r.keyOHKOsYours || []).length + ')</span><span class="badge ko">Offensive</span></summary>' +
      '<div style="margin-top:6px">';
    if (!r.keyOHKOsYours || !r.keyOHKOsYours.length) {
      html += '<div class="tiny">No clean 95%+ single-hit OHKOs found against standard opponent bulk (look for 2HKOs or Helping Hand / spread combos).</div>';
    } else {
      for (const k of r.keyOHKOsYours) {
        html += '<div style="padding:4px 0;border-bottom:1px solid #223044">' +
          '<div class="between"><span><b>' + esc(k.attacker) + '</b> ' + esc(k.move) + ' → <b>' + esc(k.defender) + '</b></span>' +
          '<span class="badge ' + (k.guaranteed ? 'ko' : '') + '">' + k.low + '–' + k.high + '% ' + (k.guaranteed ? 'OHKO' : 'Roll') + '</span></div>' +
          '<div class="tiny">' + esc(k.role) + ' vs ' + esc(k.oppRole) + ' · <b style="color:' + (k.speedTag === 'Slower' ? '#f2c86b' : '#80e5bf') + '">' + esc(k.speedTag) + '</b>' +
          (k.caveat ? ' · ' + esc(k.caveat) : '') + '</div></div>';
      }
    }
    html += '</div></details>';

    html += '<details class="card dangerCard collapse" data-dkey="ohko-danger" ' + (openDetails.has('ohko-danger') ? 'open' : '') + '>' +
      '<summary><span style="color:#ffabb6">Threats That OHKO You (' + (r.keyOHKOsDanger || []).length + ')</span><span class="badge danger">Danger</span></summary>' +
      '<div style="margin-top:6px">';
    if (!r.keyOHKOsDanger || !r.keyOHKOsDanger.length) {
      html += '<div class="tiny">No single-hit opponent OHKOs found against your bring four (watch setup / weather boosts).</div>';
    } else {
      for (const k of r.keyOHKOsDanger) {
        html += '<div style="padding:4px 0;border-bottom:1px solid #482430">' +
          '<div class="between"><span><b>' + esc(k.attacker) + '</b> ' + esc(k.move) + ' → <b>' + esc(k.defender) + '</b></span>' +
          '<span class="badge danger">' + k.low + '–' + k.high + '% ' + (k.guaranteed ? 'OHKO' : 'Roll') + '</span></div>' +
          '<div class="tiny">' + esc(k.oppRole) + ' vs ' + esc(k.role) + ' · <b style="color:' + (k.speedTag.includes('Moves First') || k.speedTag.includes('Priority') ? '#ff9ba8' : '#80e5bf') + '">' + esc(k.speedTag) + '</b>' +
          (k.caveat ? ' · ' + esc(k.caveat) : '') + '</div></div>';
      }
    }
    html += '</div></details></div>';

    // 4. Matchup Breakdown & Threats (collapsible)
    html += '<details class="card collapse" data-dkey="lead-cov" ' + (openDetails.has('lead-cov') ? 'open' : '') + '>' +
      '<summary><span>Lead coverage &amp; team matchup bars</span><span class="tiny">Expand</span></summary><div style="margin-top:7px">';
    (r.leadCoverage || []).forEach((e) => {
      html += '<div class="between" style="padding:3px 0;border-bottom:1px solid #223044"><span>' + esc(e.name) + '</span><span class="tiny">' + esc(e.answer) + ' · ' + quality(e.score) + ' ' + e.score + '/100</span></div>';
    });
    html += '<div class="sectitle" style="margin-top:9px">Your 6-mon matchup averages</div>';
    r.mine.forEach((m, i) => {
      const brought = r.bring.includes(i);
      html += '<div class="row" style="margin:5px 0"><span style="width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:' + (brought ? '1' : '.55') + '">' + name(i) + '</span>' +
        '<div class="bar"><div class="fill ' + hpTone(100 - m.avg) + '" style="width:' + Math.max(0, Math.min(100, m.avg)) + '%"></div></div><b style="width:24px;text-align:right">' + m.avg + '</b></div>';
    });
    html += '</div></details>';

    return html;
  }

  // ---------- Tab 3: Move By Move (Speed/Who Moves First, Best Move, Damage Calc) ----------
  function renderMoveByMoveTab(b) {
    if (!b) return '<div class="empty">' + (battleRouteOpen()
      ? 'Visible-log reader running. Waiting for the battle to begin.'
      : 'Open a Showdown battle for turn-by-turn Speed Order, Best Move, and Damage Calcs.') + '</div>';
    if (b.phase === 'ended') {
      return '<div class="card hero"><div class="heroLabel">Battle complete</div><div class="heroText">' + esc(b.winner || 'Tie') + '</div><div class="muted" style="margin-top:4px">Switch to My Team or Lead to review rosters.</div></div>';
    }
    if (b.phase !== 'battle') {
      return '<div class="empty">Live Move-by-Move activates as soon as leads hit the field. Check the <b>Lead</b> tab for Team Preview picks!</div>';
    }

    const foeSide = b.me === 'p1' ? 'p2' : 'p1';
    const data = liveDamageGroups(b);

    // Header + Field Badges
    const effects = [];
    if (b.field.weather) {
      const weatherLabels = { sunnyday: 'Sun', desolateland: 'Harsh Sun', raindance: 'Rain', primordialsea: 'Heavy Rain', sandstorm: 'Sand', hail: 'Hail', snowscape: 'Snow', deltastream: 'Strong Winds' };
      effects.push(weatherLabels[b.field.weather.id] || pretty(b.field.weather.id));
    }
    if (b.field.terrain) effects.push(pretty(b.field.terrain.id));
    Object.keys(b.field.pseudo).forEach((id) => effects.push(pretty(id)));
    ['p1', 'p2'].forEach((s) => Object.keys(b.sides[s].conditions).forEach((id) => effects.push(pretty(id) + ' (' + (s === b.me ? 'You' : 'Opp') + ')')));

    let html = '<div class="between" style="margin-bottom:6px"><div><span class="sectitle" style="margin:0">Turn ' + b.turn + ' · ' + esc(b.format || 'Battle') + '</span></div>' +
      '<span class="pill green">Live</span></div>';
    if (effects.length) {
      html += '<div style="margin-bottom:7px">' + effects.map((x) => '<span class="pill gold">' + esc(x) + '</span>').join('') + '</div>';
    }

    // Active field cards compact
    const allActive = Object.entries(b.active).map(([pos, mon]) => ({ pos, mon, side: sideOfPos(pos) }));
    const mineActive = allActive.filter((x) => x.side === b.me);
    const foeActive = allActive.filter((x) => x.side && x.side !== b.me);
    html += '<div class="grid2" style="margin-bottom:9px">';
    html += mineActive.length ? mineActive.map((x) => renderMonCard(b, x.mon, 'mine', true)).join('') : '<div class="activeMon muted">Your side empty</div>';
    html += foeActive.length ? foeActive.map((x) => renderMonCard(b, x.mon, 'opponent', true)).join('') : '<div class="activeMon muted">Opp side empty</div>';
    html += '</div>';

    if (data.message) return html + '<div class="empty">' + esc(data.message) + '</div>';
    if (data.warning) html += '<div class="card muted">' + esc(data.warning) + '</div>';

    // 1. SPEED / WHO MOVES FIRST
    html += '<div class="section"><div class="between"><div class="sectitle">Speed · Who moves first</div>' +
      (data.trickRoom ? '<span class="badge danger">Trick Room (Slowest 1st)</span>' : '<span class="badge fast">Normal Order (Fastest 1st)</span>') +
      '</div><div class="card">';
    if (data.speedOrder && data.speedOrder.length) {
      data.speedOrder.forEach((p, idx) => {
        const isMine = p.side === 'mine';
        const rangeHint = !isMine && p.bounds
          ? 'Range ' + p.bounds.minEff + '–' + p.bounds.maxEff + (p.itemUnknown && p.scarfCommon ? ' (Scarf ' + p.bounds.maxScarfEff + ')' : '')
          : 'Exact';
        html += '<div class="speedRow">' +
          '<div style="min-width:0;flex:1"><span class="pill ' + (isMine ? 'green' : 'red') + '" style="margin-right:4px">#' + (idx + 1) + '</span>' +
          '<b>' + esc(p.name) + '</b>' +
          (p.tags.length ? ' <span class="tiny">' + esc(p.tags.join(', ')) + '</span>' : '') +
          '<div class="tiny" style="margin-top:1px">' + esc(rangeHint) + '</div></div>' +
          '<b style="font-size:12.5px;color:' + (isMine ? '#80e5bf' : '#ffabb6') + '">' + (p.estimated ? '~' : '') + p.spe + ' Spe</b></div>';
      });
      // Priority alerts
      const prioNotes = [];
      if (data.terrainId === 'psychicterrain') prioNotes.push('Psychic Terrain blocks +1/+2/+3 priority vs grounded targets.');
      if (data.foeHasPrioBlocker) prioNotes.push('Opponent has Armor Tail / Queenly Majesty / Dazzling (your priority blocked!).');
      if (data.allyHasPrioBlocker) prioNotes.push('Your side blocks opponent priority moves.');
      for (const p of data.speedOrder) {
        const fastMoves = (p.moves || []).filter((mv) => ['fakeout', 'extremespeed', 'suckerpunch', 'aquajet', 'iceshard', 'bulletpunch', 'grassyglide', 'machpunch', 'quickattack', 'shadowsneak', 'feint', 'accelerock', 'jetpunch'].includes(toId(mv)));
        if (fastMoves.length) prioNotes.push((p.side === 'mine' ? 'Your ' : 'Opp ') + p.name + ': ' + fastMoves.join(', '));
      }
      if (prioNotes.length) {
        html += '<div class="tiny" style="margin-top:6px;padding-top:5px;border-top:1px solid #233146">' + prioNotes.map(esc).join('<br>') + '</div>';
      }
    } else {
      html += '<div class="muted">Waiting for active Speed comparison.</div>';
    }
    html += '</div></div>';

    // 2. BEST MOVE
    html += '<div class="section"><div class="sectitle">Best Move</div>';
    if (data.recommendations && data.recommendations.length) {
      html += '<div class="card hero">' +
        (data.turnPlan ? '<div class="heroLabel">Suggested Turn Plan</div><div style="font-weight:750;font-size:12px;margin-bottom:6px">' + esc(data.turnPlan) + '</div>' : '');
      for (const rec of data.recommendations) {
        const bMove = rec.best;
        html += '<div style="padding:5px 0;border-top:1px solid #ffffff1a">' +
          '<div class="between"><span><b>' + esc(rec.attacker) + '</b> → <b style="color:#8dd4ff">' + esc(bMove.move) + '</b>' +
          (bMove.target && bMove.target !== 'self' ? ' into ' + esc(bMove.target) : '') + '</span>' +
          '<span class="badge ko">' + (bMove.tacticalScore || 0) + '/100</span></div>' +
          '<div class="tiny">' +
          (bMove.low != null ? bMove.low.toFixed(1) + '–' + bMove.high.toFixed(1) + '% ' + (bMove.koChance != null && bMove.koChance > 0 ? '(' + bMove.koChance.toFixed(1) + '% OHKO) · ' : bMove.ko ? '(' + esc(bMove.ko) + ') · ' : '· ') : '') +
          (bMove.speedTag ? '<b>' + esc(bMove.speedTag) + '</b> · ' : '') + esc(bMove.reason) + '</div>' +
          (rec.alt ? '<div class="tiny" style="color:#94acc7">Alt: ' + esc(rec.alt.move) + (rec.alt.target && rec.alt.target !== 'self' ? ' → ' + esc(rec.alt.target) : '') + ' (' + (rec.alt.low != null ? rec.alt.low + '–' + rec.alt.high + '%' : rec.alt.speedTag) + ')</div>' : '') +
          '</div>';
      }
      html += '</div>';
    } else {
      html += '<div class="muted">No tactical move recommendations yet.</div>';
    }
    html += '</div>';

    // 3. DAMAGE CALC + WHAT-IF TOGGLES
    html += '<div class="section"><div class="between" style="margin-bottom:6px"><div class="sectitle" style="margin:0">Damage Calc</div>' +
      '<div class="row">' +
      '<button class="togglebtn ' + (simState.helpingHand ? 'on' : '') + '" data-sim="helpingHand">Helping Hand</button>' +
      '<button class="togglebtn ' + (simState.crit ? 'on' : '') + '" data-sim="crit">Crit</button>' +
      (!data.ctx.isChampions ? '<button class="togglebtn ' + (simState.teraPreview ? 'on' : '') + '" data-sim="teraPreview">Sim Tera</button>' : '') +
      '</div></div>';

    html += '<details class="card collapse" data-dkey="dmg-off" ' + (openDetails.has('dmg-off') ? 'open' : '') + '>' +
      '<summary><span>Your Attacks → Opponent</span><span class="badge ko">Offense</span></summary><div style="margin-top:6px">';
    for (const group of data.groups) {
      html += '<div style="margin-bottom:7px"><div class="monname" style="margin-bottom:3px">' + esc(group.name) + '</div>';
      if (!group.entries.length) {
        html += '<div class="tiny">No damaging moves loaded.</div>';
      } else {
        html += '<table class="table"><thead><tr><th>Move</th><th>Target</th><th>Order</th><th>Dmg</th><th></th></tr></thead><tbody>';
        for (const x of group.entries) {
          html += '<tr><td>' + esc(x.move) + (x.isSpread ? ' <span class="tiny">(spr)</span>' : '') + '</td>' +
            '<td>' + esc(x.target) + '</td><td class="tiny">' + esc(x.speedTag) + '</td>' +
            '<td><b>' + x.low.toFixed(1) + '–' + x.high.toFixed(1) + '%</b>' + (x.koChance != null && x.koChance > 0 ? '<div class="tiny">' + x.koChance.toFixed(1) + '% OHKO</div>' : '') + '</td>' +
            '<td>' + (x.ko ? '<span class="badge ' + (x.ko === 'OHKO' ? 'ko' : x.ko === 'Immune' ? 'danger' : '') + '">' + esc(x.ko) + '</span>' : '') + '</td></tr>';
        }
        html += '</tbody></table>';
      }
      html += '</div>';
    }
    html += '</div></details>';

    const incGroups = (data.incoming || []).filter((g) => g.entries.length);
    html += '<details class="card collapse" data-dkey="dmg-inc" ' + (openDetails.has('dmg-inc') ? 'open' : '') + '>' +
      '<summary><span>Opponent Likely Attacks → You</span><span class="badge danger">Defense</span></summary><div style="margin-top:6px">';
    if (!incGroups.length) {
      html += '<div class="tiny">No opponent attack profiles matched yet.</div>';
    } else {
      for (const group of incGroups) {
        html += '<div style="margin-bottom:7px"><div class="monname">' + esc(group.name) + '</div>' +
          (group.spread ? '<div class="tiny" style="margin-bottom:3px">Assumed spread: ' + esc(group.spread.nature) + ' · ' + esc(formatSpreadPoints(group.spread.sp, !data.ctx.isChampions)) + '</div>' : '') +
          '<table class="table"><thead><tr><th>Move</th><th>Info</th><th>Into</th><th>Dmg</th><th></th></tr></thead><tbody>';
        for (const x of group.entries.slice(0, 6)) {
          html += '<tr><td>' + esc(x.move) + '</td><td class="tiny">' + esc(x.source) + '</td><td>' + esc(x.target) + '</td>' +
            '<td><b>' + x.low.toFixed(1) + '–' + x.high.toFixed(1) + '%</b>' + (x.koChance != null && x.koChance > 0 ? '<div class="tiny">' + x.koChance.toFixed(1) + '% OHKO</div>' : '') + '</td>' +
            '<td>' + (x.ko ? '<span class="badge ' + (x.ko === 'OHKO' || x.ko === 'Roll KO' ? 'danger' : '') + '">' + esc(x.ko) + '</span>' : '') + '</td></tr>';
        }
        html += '</tbody></table></div>';
      }
    }
    html += '</div></details></div>';

    // 4. Opponent Roster & Recent Log (collapsed by default to keep Move By Move ultra fast)
    const enemyRoster = b.sides[foeSide].roster || [];
    html += '<details class="card collapse" data-dkey="opp-roster" ' + (openDetails.has('opp-roster') ? 'open' : '') + '>' +
      '<summary><span>Opponent Roster &amp; Revealed Info (' + enemyRoster.length + ')</span><span class="tiny">Expand</span></summary><div style="margin-top:7px">';
    for (const mon of enemyRoster) {
      const mData = opponentMoveData(b, mon);
      const profile = usageDb[toId(resolvedSpecies(b, foeSide, mon))];
      html += '<div style="padding:5px 0;border-bottom:1px solid #223044">' +
        '<div class="between"><b>' + esc(mon.species) + '</b>' +
        (mon.fainted ? '<span class="pill red">Fainted</span>' : mon.active ? '<span class="pill green">Active</span>' : mon.brought ? '<span class="pill">Brought</span>' : '<span class="pill">Preview</span>') + '</div>' +
        '<div class="tiny">Known: ' + (mData.known.length ? esc(mData.known.join(', ')) : 'none') +
        (mon.item ? ' · Item: ' + esc(mon.item) + (mon.itemGone ? ' (gone)' : '') : profile && profile.items[0] ? ' · Likely: ' + esc(profile.items[0].name) : '') +
        (mon.ability ? ' · Ability: ' + esc(mon.ability) : '') + '</div>' +
        (mData.guesses.length ? '<div style="margin-top:2px">' + mData.guesses.map((g) => '<span class="pill">' + esc(g.name) + ' ' + g.usage.toFixed(0) + '%</span>').join('') + '</div>' : '') +
        '</div>';
    }
    html += '</div></details>';

    const recent = b.recentMoves || [];
    if (recent.length) {
      html += '<details class="card collapse" data-dkey="recent-log" ' + (openDetails.has('recent-log') ? 'open' : '') + '>' +
        '<summary><span>Recent Moves (' + recent.length + ')</span><span class="tiny">Expand</span></summary><div style="margin-top:6px">';
      for (const x of recent.slice(0, 6)) {
        html += '<div class="between tiny" style="padding:3px 0;border-bottom:1px solid #223044"><span><b>' + esc(x.mon) + '</b> used <b>' + esc(x.move) + '</b></span><span>T' + x.turn + '</span></div>';
      }
      html += '</div></details>';
    }

    return html;
  }

  // ---------- Tab 4: Guide (How to Use, Credits, Not available for public) ----------
  function renderGuideTab() {
    return '<div class="privateBanner">' +
      '<div class="between"><div><div class="heroLabel" style="color:#f4d37a">Distribution Notice</div>' +
      '<div class="heroText" style="font-size:13.5px">Private Build — Not Available for Public</div></div>' +
      '<span class="pill gold">PRIVATE</span></div>' +
      '<div class="tiny" style="margin-top:4px">This assistant is restricted for private personal use only. Do not redistribute, publish, or upload publicly.</div></div>' +

      '<div class="card"><div class="sectitle">How to Use it</div>' +
      '<div class="muted" style="margin-top:4px"><b>1. My Team:</b> Export your team from Pokémon Showdown and paste all 6 sets into the box, then click <b>Save Team</b>. Choose <b>Auto</b>, <b>SPs</b> (Champions 0–32, max 66), or <b>EVs</b> (Standard Gen 9 0–252, max 510 + IVs + Tera). Your detected <b>Archetype</b>, exact stats, and shared weaknesses appear automatically.</div>' +
      '<div class="muted" style="margin-top:6px"><b>2. Lead:</b> During Team Preview, the assistant automatically scores every Bring-4 and Lead-2 combination against the opponent’s 6 Pokémon, predicts the <b>Opponent’s Lead</b> &amp; Archetype, and lists <b>Key OHKOs</b> in both directions.</div>' +
      '<div class="muted" style="margin-top:6px"><b>3. Move By Move:</b> Once battle starts, check <b>Speed / Who moves first</b> (accounts for Trick Room, Tailwind, Paralysis, Choice Scarf, Swift Swim/Chlorophyll/Unburden, and priority blockers), read the <b>Best Move</b> per slot, and inspect exact <b>Damage Calcs</b> (with optional Helping Hand, Crit, and Tera toggles).</div>' +
      '<div class="muted" style="margin-top:6px"><b>4. Live Accuracy:</b> All calculations happen locally in your browser via WebSocket protocol + visible battle log fallback. It never clicks or sends moves automatically.</div></div>' +

      '<div class="card"><div class="sectitle">Credits</div>' +
      '<div class="muted" style="margin-top:4px">• <b>Damage Engine:</b> @smogon/calc (v0.12.0, Gen 0 Champions &amp; Gen 1–9)</div>' +
      '<div class="muted" style="margin-top:3px">• <b>Usage Data:</b> Smogon 1760+ Monthly Usage Snapshot (' + esc(BUNDLED_USAGE_MONTH) + ')</div>' +
      '<div class="muted" style="margin-top:3px">• <b>Battle Integration:</b> Pokémon Showdown SockJS / WebSocket + Visible Log Reader</div>' +
      '<div class="muted" style="margin-top:3px">• <b>Author:</b> Made by Nhatiscool</div>' +
      '<div class="muted" style="margin-top:3px">• <b>Status:</b> Private Edition v1.1.2 — Not available for public</div></div>';
  }

  function renderApp(forceFull) {
    if (!appShadow) return;
    // Do not wipe the textarea while the user is actively typing/pasting their team
    const activeEl = appShadow.activeElement;
    if (!forceFull && activeEl && activeEl.classList && activeEl.classList.contains('team-paste')) {
      return;
    }

    const previousBody = appShadow.querySelector('.body');
    const previousScroll = previousBody ? previousBody.scrollTop : 0;
    const b = currentBattle();
    if (b && b.formatId && usageFormatId !== b.formatId) ensureUsageLoaded(b);

    if (appCollapsed) {
      appShadow.innerHTML = '<style>' + UI_CSS + '</style><button class="collapsed" data-action="expand">◉ VGC Assistant</button>';
      return;
    }

    const connected = (stats.sockets > 0 && stats.frames > 0) || stats.domLines > 0 || domFeed.teams.length > 0;
    const stateLabel = !b
      ? (battleRouteOpen() ? (domFeed.roots ? 'Battle page · visible log found' : 'Battle page · scanning') : 'Ready · open a battle')
      : b.phase === 'preview' ? 'Team Preview'
      : b.phase === 'battle' ? 'Battle · Turn ' + b.turn
      : b.phase === 'ended' ? 'Battle Ended' : 'Battle Connected';

    const dot = connected ? 'good' : (stats.sockets || battleRouteOpen() ? 'wait' : '');
    const connectionLabel = connected ? (stats.frames ? 'Socket + Log' : 'Log Reader') : (stats.sockets ? 'Listening' : 'Standby');
    const tabs = [['team', 'My Team'], ['lead', 'Lead'], ['moves', 'Move By Move'], ['guide', 'Guide']];
    const content = activeTab === 'team' ? renderMyTeamTab(b)
      : activeTab === 'lead' ? renderLeadTab(b)
      : activeTab === 'moves' ? renderMoveByMoveTab(b)
      : renderGuideTab();

    appShadow.innerHTML = '<style>' + UI_CSS + '</style><section class="shell">' +
      '<header class="top dragbar"><div class="brand"><div class="logo">V</div>' +
      '<div class="title">Showdown VGC Assistant<div class="sub">' + esc(stateLabel) + '</div></div>' +
      '<span class="status"><i class="dot ' + dot + '"></i>' + esc(connectionLabel) + '</span>' +
      '<button class="iconbtn" title="Minimize" data-action="collapse">−</button></div></header>' +
      '<nav class="tabs">' + tabs.map(([id, label]) => '<button class="tab ' + (activeTab === id ? 'active' : '') + '" data-tab="' + id + '">' + label + '</button>').join('') + '</nav>' +
      '<main class="body">' + content + '</main>' +
      '<footer class="foot"><span>Private · Not for public</span><span>Calc ' + esc(calcStatus) + ' · ' + stats.domLines + ' log lines</span></footer></section>';

    const body = appShadow.querySelector('.body');
    if (body) body.scrollTop = previousScroll;
  }

  function ensureApp() {
    if (appHost) return;
    appHost = document.createElement('div');
    appHost.id = 'sdai-assistant-root';
    appHost.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483000;max-width:calc(100vw - 12px);';
    appShadow = appHost.attachShadow({ mode: 'open' });

    appShadow.addEventListener('input', (event) => {
      if (event.target && event.target.classList && event.target.classList.contains('team-paste')) {
        teamPasteText = event.target.value;
      }
    });

    appShadow.addEventListener('toggle', (event) => {
      const det = event.target;
      if (det && det.dataset && det.dataset.dkey) {
        if (det.open) openDetails.add(det.dataset.dkey);
        else openDetails.delete(det.dataset.dkey);
      }
    }, true);

    appShadow.addEventListener('click', (event) => {
      const tab = event.target.closest && event.target.closest('[data-tab]');
      if (tab) { activeTab = tab.getAttribute('data-tab'); renderApp(true); return; }

      const modeBtn = event.target.closest && event.target.closest('[data-mode]');
      if (modeBtn) {
        teamMode = modeBtn.getAttribute('data-mode');
        try { localStorage.setItem(TEAM_MODE_KEY, teamMode); } catch (e) {}
        if (teamPasteText.trim()) saveTeamPaste();
        else renderApp(true);
        return;
      }

      const simBtn = event.target.closest && event.target.closest('[data-sim]');
      if (simBtn) {
        const key = simBtn.getAttribute('data-sim');
        simState[key] = !simState[key];
        liveCacheKey = '';
        renderApp(true);
        return;
      }

      const action = event.target.closest && event.target.closest('[data-action]');
      if (action) {
        const actionName = action.getAttribute('data-action');
        if (actionName === 'save-team-paste') { saveTeamPaste(); return; }
        if (actionName === 'clear-team-paste') { clearTeamPaste(); return; }
        if (actionName === 'collapse') appCollapsed = true;
        else if (actionName === 'expand') appCollapsed = false;
        renderApp(true);
      }
    });

    appShadow.addEventListener('pointerdown', (event) => {
      const bar = event.target.closest && event.target.closest('.dragbar');
      if (!bar || event.target.closest('button')) return;
      const rect = appHost.getBoundingClientRect();
      dragState = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      appHost.style.right = 'auto';
      appHost.style.bottom = 'auto';
      appHost.style.left = rect.left + 'px';
      appHost.style.top = rect.top + 'px';
      event.preventDefault();
    });

    window.addEventListener('pointermove', (event) => {
      if (!dragState) return;
      const left = Math.max(4, Math.min(window.innerWidth - 60, dragState.left + event.clientX - dragState.x));
      const top = Math.max(4, Math.min(window.innerHeight - 60, dragState.top + event.clientY - dragState.y));
      appHost.style.left = left + 'px';
      appHost.style.top = top + 'px';
    });

    window.addEventListener('pointerup', () => { dragState = null; });
    (document.body || document.documentElement).appendChild(appHost);
    renderApp(true);
  }

  function maybeScore(b) {
    if (b.scored || !['preview', 'battle'].includes(b.phase) || !b.me || !b.sides[b.me].roster.length) return;
    const oppSide = b.me === 'p1' ? 'p2' : 'p1';
    const expectedMy = Math.min(6, (b.teamSize && b.teamSize[b.me]) || 6);
    const expectedOpp = Math.min(6, (b.teamSize && b.teamSize[oppSide]) || 6);
    if (b.phase === 'preview' && (b.sides[b.me].roster.length < expectedMy || b.sides[oppSide].roster.length < expectedOpp)) return;
    ensureUsageLoaded(b);
    b.scored = true;
    b.preview = scorePreview(b);
    if (b.phase === 'preview' && activeTab === 'team') activeTab = 'lead';
    scheduleRender();
    window.dispatchEvent(new CustomEvent('sdai', { detail: { type: 'scored', state: b, result: b.preview } }));
  }

  // ---------- Visible Battle Page Fallback ----------
  function readVisibleTeamRows() {
    const text = document.body ? document.body.innerText : '';
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const rows = [];
    for (let i = 0; i < lines.length; i++) {
      const match = /^(.+?)['’]s team:\s*(.*)$/i.exec(lines[i]);
      if (!match) continue;
      let members = match[2];
      if (!members) {
        for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
          if (/['’]s team:/i.test(lines[j])) break;
          if (lines[j].includes('/')) { members = lines[j]; break; }
        }
      }
      const species = String(members || '').split(/\s*\/\s*/).map((name) => name.trim()).filter(Boolean);
      if (species.length >= 1 && species.length <= 6) rows.push({ player: match[1].trim(), species });
    }
    return rows.slice(-2);
  }

  function pageUserName() {
    const headerUser = document.querySelector('#header-userbar .username, .userbar .username, #header-userbar button[name="login"]');
    const candidates = [
      myName,
      window.app && window.app.user && typeof window.app.user.get === 'function' ? window.app.user.get('userid') : '',
      window.app && window.app.user && typeof window.app.user.get === 'function' ? window.app.user.get('name') : '',
      window.PS && window.PS.user && (window.PS.user.userid || window.PS.user.name),
      headerUser && headerUser.textContent,
    ];
    return candidates.map((name) => String(name || '').replace(/^[ +%@*#&~]/, '').trim()).find(Boolean) || '';
  }

  function visiblePlayerSide(name, b) {
    const id = toId(name);
    for (const side of ['p1', 'p2']) {
      const player = toId(b.players[side]);
      if (player && (id === player || id.includes(player) || player.includes(id))) return side;
    }
    return '';
  }

  function syncVisiblePreview(rows) {
    if (!battleRouteOpen() || rows.length < 2) return;
    const user = toId(pageUserName());
    const mineRow = rows.find((row) => user && (toId(row.player) === user || user.includes(toId(row.player)) || toId(row.player).includes(user)));
    if (!mineRow) return;
    const room = getVisibleRoomId() || location.pathname.slice(1).split('/')[0];
    const b = battles[room] || (battles[room] = newBattle(room));
    if (b.phase === 'ended') return;
    lastRoom = room;
    b.players.p1 = rows[0].player;
    b.players.p2 = rows[1].player;
    b.me = mineRow === rows[0] ? 'p1' : 'p2';
    if (b.phase === 'init') b.phase = 'preview';
    let changedRoster = false;
    for (let index = 0; index < 2; index++) {
      const side = index === 0 ? 'p1' : 'p2';
      const row = rows[index];
      const old = b.sides[side].roster;
      const parsedTeam = row.species.map(parseVisiblePokemonName);
      if (old.length !== parsedTeam.length || old.some((mon, i) => toId(mon.species) !== toId(parsedTeam[i].species) || toId(mon.nick) !== toId(parsedTeam[i].nick))) {
        b.sides[side].roster = parsedTeam.map((entry) => {
          const mon = newMon(entry.species);
          mon.nick = entry.nick || null;
          return mon;
        });
        changedRoster = true;
      }
    }
    if (changedRoster) { b.scored = false; b.preview = null; }
    maybeScore(b);
  }

  function findVisibleMon(b, side, name) {
    const parsed = parseVisiblePokemonName(name);
    return b.sides[side].roster.find((entry) => (parsed.nick && toId(entry.nick) === toId(parsed.nick)) || sameSpecies(entry.species, parsed.species) || toId(entry.nick) === toId(parsed.species));
  }

  function activateVisibleMon(b, side, name, recordEvent) {
    const parsed = parseVisiblePokemonName(name);
    const species = parsed.species;
    let mon = findVisibleMon(b, side, name);
    if (!mon) {
      mon = newMon(species);
      b.sides[side].roster.push(mon);
    }
    if (parsed.nick) mon.nick = parsed.nick;
    const current = Object.entries(b.active).find(([pos, entry]) => sideOfPos(pos) === side && entry === mon);
    if (current) return mon;
    const activeForSide = Object.keys(b.active).filter((pos) => sideOfPos(pos) === side);
    const pos = activeForSide.length < 2 ? side + (activeForSide.includes(side + 'a') ? 'b' : 'a') : side + 'a';
    const previous = b.active[pos];
    if (previous) { previous.active = false; previous.boosts = {}; }
    mon.active = true;
    mon.brought = true;
    mon.enteredTurn = b.turn || 1;
    b.active[pos] = mon;
    if (recordEvent !== false) pushBattleEvent(b, (side === b.me ? 'You sent out ' : 'Opponent sent out ') + (mon.nick || mon.species) + '.', 'switch');
    return mon;
  }

  function deactivateVisibleMon(b, side, name, fainted) {
    const mon = findVisibleMon(b, side, name);
    if (!mon) return;
    mon.active = false;
    if (fainted) { mon.fainted = true; mon.hp = 0; }
    pushBattleEvent(b, fainted ? (mon.nick || mon.species) + ' fainted.' : (side === b.me ? 'You withdrew ' : 'Opponent withdrew ') + (mon.nick || mon.species) + '.', fainted ? 'faint' : 'switch');
    for (const [pos, active] of Object.entries(b.active)) {
      if (sideOfPos(pos) === side && active === mon) delete b.active[pos];
    }
  }

  function syncVisibleLogEvents() {
    const b = currentBattle();
    if (!b || b.phase === 'ended' || !b.me) return;
    const foeSide = b.me === 'p1' ? 'p2' : 'p1';
    let turn = b.turn || 0;
    let changed = false;
    const seenInScan = {};

    for (let index = 0; index < domFeed.lines.length; index++) {
      const line = domFeed.lines[index];
      seenInScan[line] = (seenInScan[line] || 0) + 1;
      const occ = seenInScan[line];

      const turnMatch = /\bturn\s+(\d+)\b/i.exec(line);
      if (turnMatch) {
        turn = Number(turnMatch[1]);
        if (turn > 0 && (b.phase !== 'battle' || b.turn !== turn)) {
          b.phase = 'battle';
          b.turn = turn;
          b.turnMoves = [];
          for (const m of Object.values(b.active)) {
            m.protectedLastTurn = !!m.protectedThisTurn;
            m.protectedThisTurn = false;
          }
          if (activeTab === 'lead') activeTab = 'moves';
          changed = true;
        }
        continue;
      }

      // Weather & Field visible log detection
      const fieldKey = [b.room, turn, 'fld', occ, toId(line.slice(0, 48))].join('|');
      if (!domEventKeys.has(fieldKey)) {
        if (/sunlight turned harsh/i.test(line)) { b.field.weather = { id: 'sunnyday', since: turn }; domEventKeys.add(fieldKey); changed = true; }
        else if (/started to rain/i.test(line)) { b.field.weather = { id: 'raindance', since: turn }; domEventKeys.add(fieldKey); changed = true; }
        else if (/sandstorm kicked up|sandstorm raged/i.test(line)) { b.field.weather = { id: 'sandstorm', since: turn }; domEventKeys.add(fieldKey); changed = true; }
        else if (/started to snow/i.test(line)) { b.field.weather = { id: 'snow', since: turn }; domEventKeys.add(fieldKey); changed = true; }
        else if (/sunlight faded|rain stopped|sandstorm subsided|snow stopped/i.test(line)) { b.field.weather = null; domEventKeys.add(fieldKey); changed = true; }
        else if (/twisted the dimensions/i.test(line)) { b.field.pseudo.trickroom = { since: turn }; domEventKeys.add(fieldKey); changed = true; }
        else if (/dimensions returned to normal/i.test(line)) { delete b.field.pseudo.trickroom; domEventKeys.add(fieldKey); changed = true; }
        else if (/psychic terrain/i.test(line) && /weirdness|battlefield/i.test(line)) {
          b.field.terrain = /disappeared/i.test(line) ? null : { id: 'psychicterrain', since: turn };
          domEventKeys.add(fieldKey); changed = true;
        } else if (/grassy terrain|grass grew/i.test(line)) {
          b.field.terrain = /disappeared/i.test(line) ? null : { id: 'grassyterrain', since: turn };
          domEventKeys.add(fieldKey); changed = true;
        } else if (/electric terrain|electric current/i.test(line)) {
          b.field.terrain = /disappeared/i.test(line) ? null : { id: 'electricterrain', since: turn };
          domEventKeys.add(fieldKey); changed = true;
        } else if (/misty terrain|mist swirled/i.test(line)) {
          b.field.terrain = /disappeared/i.test(line) ? null : { id: 'mistyterrain', since: turn };
          domEventKeys.add(fieldKey); changed = true;
        } else if (/tailwind blew from behind your team/i.test(line)) {
          b.sides[b.me].conditions.tailwind = { since: turn }; domEventKeys.add(fieldKey); changed = true;
        } else if (/tailwind blew from behind the opposing team/i.test(line)) {
          b.sides[foeSide].conditions.tailwind = { since: turn }; domEventKeys.add(fieldKey); changed = true;
        } else if (/your team['’]s tailwind petered out/i.test(line)) {
          delete b.sides[b.me].conditions.tailwind; domEventKeys.add(fieldKey); changed = true;
        } else if (/opposing team['’]s tailwind petered out/i.test(line)) {
          delete b.sides[foeSide].conditions.tailwind; domEventKeys.add(fieldKey); changed = true;
        }
      }

      // Terastallize & Mega visible log
      const teraMatch = /^(The opposing )?(.+?) terastallized into the ([A-Za-z]+)-type/i.exec(line);
      if (teraMatch) {
        const side = teraMatch[1] ? foeSide : b.me;
        const tKey = [b.room, turn, 'tera', side, toId(teraMatch[2])].join('|');
        if (!domEventKeys.has(tKey)) {
          domEventKeys.add(tKey);
          const mon = findVisibleMon(b, side, teraMatch[2].trim());
          if (mon) { mon.teraType = teraMatch[3]; mon.terastallized = true; b.sides[side].teraUsed = true; changed = true; }
        }
        continue;
      }

      const withdraw = /^(The opposing )?(.+?)(?:, come back!| went back to its trainer!)$/i.exec(line);
      const faint = /^(The opposing )?(.+?) fainted!$/i.exec(line);
      if (withdraw || faint) {
        const event = withdraw || faint;
        const side = event[1] ? foeSide : b.me;
        const name = event[2].trim();
        const key = [b.room, turn, faint ? 'faint' : 'withdraw', side, toId(name), occ].join('|');
        if (!domEventKeys.has(key)) {
          domEventKeys.add(key);
          deactivateVisibleMon(b, side, name, !!faint);
          changed = true;
        }
        continue;
      }

      const sendOut = /^(The opposing )?(.+?) (?:was sent out|came out|was dragged out)!$/i.exec(line);
      const go = /^Go! (.+?)[.!]?$/.exec(line);
      const namedSendOut = /^(.+?) sent out (.+?)[.!]?$/.exec(line);
      if (sendOut || go || namedSendOut) {
        let side;
        if (sendOut && sendOut[1]) side = foeSide;
        else if (go) side = b.me;
        else if (namedSendOut && /^The opposing\b/i.test(namedSendOut[1])) side = foeSide;
        else if (namedSendOut) side = visiblePlayerSide(namedSendOut[1], b);
        else side = b.me;
        if (!side) continue;
        const names = (sendOut ? sendOut[2] : go ? go[1] : namedSendOut[2]).split(/\s+and\s+/i).map((name) => name.trim()).filter(Boolean);
        const key = [b.room, turn, 'out', side, names.map(toId).join(','), occ].join('|');
        if (!domEventKeys.has(key)) {
          domEventKeys.add(key);
          for (const name of names) activateVisibleMon(b, side, name);
          b.phase = 'battle';
          changed = true;
        }
        continue;
      }

      const hpLoss = /^\(?(The opposing )?(.+?) lost (\d+(?:\.\d+)?)% of its (?:health|HP)[.!]?\)?$/i.exec(line);
      const hpHeal = /^\(?(The opposing )?(.+?) (?:restored|recovered) (\d+(?:\.\d+)?)% (?:of its )?(?:health|HP)[.!]?\)?$/i.exec(line);
      const hpEvent = hpLoss || hpHeal;
      if (hpEvent) {
        const side = hpEvent[1] ? foeSide : b.me;
        const key = [b.room, turn, hpLoss ? 'loss' : 'heal', side, toId(hpEvent[2]), hpEvent[3], occ].join('|');
        if (!domEventKeys.has(key)) {
          domEventKeys.add(key);
          const mon = findVisibleMon(b, side, hpEvent[2].trim());
          if (mon) {
            const before = Number(mon.hp == null ? 100 : mon.hp);
            const amount = Number(hpEvent[3]);
            mon.hp = Math.max(0, Math.min(100, before + (hpLoss ? -amount : amount)));
            mon.cur = null;
            mon.max = null;
            pushBattleEvent(b, (mon.nick || mon.species) + ' HP ' + Math.round(before) + '% → ' + Math.round(mon.hp) + '%.', hpLoss ? 'damage' : 'heal');
            changed = true;
          }
        }
        continue;
      }

      const moveMatch = /^(The opposing )?(.+?) used (.+?)[.!]?$/.exec(line);
      if (moveMatch && b.me) {
        const side = moveMatch[1] ? foeSide : b.me;
        const name = moveMatch[2].trim();
        const move = moveMatch[3].trim();
        const key = [b.room, turn, 'mv', side, toId(name), toId(move), occ].join('|');
        if (!domEventKeys.has(key)) {
          domEventKeys.add(key);
          const mon = activateVisibleMon(b, side, name, false);
          addMove(mon, move);
          if (PROTECT_MOVES.has(toId(move))) mon.protectedThisTurn = true;
          const action = { pos: '', side, mon: mon.species, move, target: null, turn };
          b.turnMoves.push(action);
          b.recentMoves.unshift(action);
          if (b.recentMoves.length > 10) b.recentMoves.length = 10;
          changed = true;
        }
      }
    }

    if (changed) {
      liveCacheKey = '';
      scheduleRender();
    }
  }

  function scanVisibleBattlePage() {
    if (!document.body) return;
    const roots = Array.from(document.querySelectorAll('.battle-log .inner.message-log, .battle-log .inner'));
    const root = roots.find((el) => !el.closest('#sdai-assistant-root')) || null;
    const lines = root ? Array.from(root.children).map((el) => el.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-80) : [];
    const teams = readVisibleTeamRows();
    const signature = [roots.length, lines.join('\n'), teams.map((team) => team.player + ':' + team.species.join('/')).join('|')].join('\n---\n');
    stats.domRoots = roots.length;
    stats.domLines = lines.length;
    if (signature === domFeed.signature) return;
    domFeed.signature = signature;
    domFeed.roots = roots.length;
    domFeed.lines = lines;
    domFeed.teams = teams;
    syncVisiblePreview(teams);
    syncVisibleLogEvents();
    scheduleRender();
  }

  let domScanTimer = null;
  function queueVisibleScan() {
    if (domScanTimer) return;
    domScanTimer = window.setTimeout(() => {
      domScanTimer = null;
      try { scanVisibleBattlePage(); } catch (e) {}
    }, 80);
  }

  try {
    const domObserver = new MutationObserver(queueVisibleScan);
    domObserver.observe(document.documentElement || document, { childList: true, subtree: true, characterData: true });
  } catch (e) {}
  window.setInterval(scanVisibleBattlePage, 900);

  function updateHud() { scheduleRender(); }

  function makeHud() {
    try { ensureApp(); } catch (e) { console.warn('[SDAI] could not mount assistant UI', e); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', makeHud);
  else makeHud();

  // ---------- Showdown connection hooks ----------
  let sockJsInstances = 0;
  const wrappedSockJSConstructors = new WeakMap();
  const sockJSWrappers = new WeakSet();

  function wrapSockJS(Ctor) {
    if (typeof Ctor !== 'function') return Ctor;
    if (wrappedSockJSConstructors.has(Ctor)) return wrappedSockJSConstructors.get(Ctor);
    const Wrapped = new Proxy(Ctor, {
      construct(target, args, newTarget) {
        sockJsInstances++;
        let sock;
        try {
          sock = Reflect.construct(target, args, newTarget);
        } catch (e) {
          sockJsInstances--;
          throw e;
        }
        stats.sockets++;
        try {
          sock.addEventListener('message', (event) => onFrame(event.data));
        } catch (e) {
          try {
            const prior = sock.onmessage;
            sock.onmessage = function (event) {
              if (typeof prior === 'function') prior.call(this, event);
              onFrame(event.data);
            };
          } catch (ignored) {}
        }
        return sock;
      },
    });
    wrappedSockJSConstructors.set(Ctor, Wrapped);
    sockJSWrappers.add(Wrapped);
    return Wrapped;
  }

  try {
    const priorDescriptor = Object.getOwnPropertyDescriptor(window, 'SockJS');
    let currentSockJS = priorDescriptor && priorDescriptor.get
      ? priorDescriptor.get.call(window)
      : window.SockJS;
    let wrappedSockJS = wrapSockJS(currentSockJS);
    Object.defineProperty(window, 'SockJS', {
      configurable: true,
      enumerable: priorDescriptor ? priorDescriptor.enumerable : true,
      get() { return wrappedSockJS || currentSockJS; },
      set(value) {
        currentSockJS = value;
        wrappedSockJS = wrapSockJS(value);
      },
    });
  } catch (e) {
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts++;
      const ctor = window.SockJS;
      if (typeof ctor === 'function' && !sockJSWrappers.has(ctor)) {
        try { window.SockJS = wrapSockJS(ctor); } catch (ignored) {}
      }
      if (attempts >= 80 || sockJsInstances) window.clearInterval(timer);
    }, 50);
  }

  const NativeWS = window.WebSocket;
  function HookedWS(...args) {
    const ws = new NativeWS(...args);
    try {
      if (!sockJsInstances && /psim\.us|pokemonshowdown|\/showdown\//i.test(String(args[0]))) {
        stats.sockets++;
        ws.addEventListener('message', (ev) => onFrame(ev.data));
      }
    } catch (e) {}
    return ws;
  }
  HookedWS.prototype = NativeWS.prototype;
  for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) HookedWS[k] = NativeWS[k];
  window.WebSocket = HookedWS;

  // ---------- public API (local diagnostics) ----------
  window.SDAI = {
    stats,
    battles,
    current: () => currentBattle(),
    rescore: () => {
      const b = currentBattle();
      if (b) {
        b.scored = false;
        maybeScore(b);
      }
      return b && b.preview;
    },
    dump: () => {
      const b = currentBattle();
      if (b) console.table(summarize(b));
      return b;
    },
  };

  // ---------- load @smogon/calc with CDN fallback ----------
  function loadCalc() {
    const cdns = [
      'https://cdn.jsdelivr.net/npm/@smogon/calc@0.12.0/dist/',
      'https://unpkg.com/@smogon/calc@0.12.0/dist/',
    ];
    const parent = document.head || document.documentElement;
    const loadScript = (url, onload, onerror) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = onload;
      script.onerror = onerror;
      parent.appendChild(script);
    };

    const tryCdn = (idx) => {
      if (idx >= cdns.length) {
        calcStatus = 'failed';
        updateHud();
        console.error('[SDAI] calc bundle failed to load from all CDNs');
        return;
      }
      const base = cdns[idx];
      loadScript(base + 'data/production.min.js', () => {
        loadScript(base + 'production.min.js', () => {
          const C = CALC();
          if (!C || !C.Generations) {
            tryCdn(idx + 1);
            return;
          }
          calcStatus = 'ready';
          for (const b of Object.values(battles)) {
            if (b.phase === 'preview' || b.phase === 'battle') {
              b.scored = false;
              maybeScore(b);
            }
          }
          updateHud();
        }, () => tryCdn(idx + 1));
      }, () => tryCdn(idx + 1));
    };

    if (CALC() && CALC().Generations) {
      calcStatus = 'ready';
      updateHud();
      return;
    }
    tryCdn(0);
  }

  loadCalc();
})();
