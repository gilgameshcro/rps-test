const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};

function genCode() { return crypto.randomBytes(3).toString('hex'); }
function rand(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ── RPS ─────────────────────────────────────────────────────────────
function rpsWinner(c1, c2) {
  if (c1 === c2) return 'draw';
  return { rock: 'scissors', paper: 'rock', scissors: 'paper' }[c1] === c2 ? 'p1' : 'p2';
}
function pts(choice, ability) { return (ability && ability === choice) ? 2 : 1; }

// ── Stats helper ────────────────────────────────────────────────────
function initStats(playerId, name) {
  return {
    name, id: playerId,
    roundsPlayed: 0, roundsWon: 0, roundsLost: 0, roundsDrawn: 0,
    rockPicked: 0, paperPicked: 0, scissorsPicked: 0,
    rockWins: 0, paperWins: 0, scissorsWins: 0,
    matchesWon: 0, matchesLost: 0,
    totalPoints: 0, bestStreak: 0, currentStreak: 0,
    doublePointsEarned: 0,
  };
}

function updateRoundStats(stats, choice, won, drew, ptsEarned) {
  stats.roundsPlayed++;
  if (choice === 'rock') stats.rockPicked++;
  else if (choice === 'paper') stats.paperPicked++;
  else stats.scissorsPicked++;

  if (won) {
    stats.roundsWon++;
    stats.totalPoints += ptsEarned;
    if (ptsEarned > 1) stats.doublePointsEarned += ptsEarned;
    if (choice === 'rock') stats.rockWins++;
    else if (choice === 'paper') stats.paperWins++;
    else stats.scissorsWins++;
    stats.currentStreak++;
    if (stats.currentStreak > stats.bestStreak) stats.bestStreak = stats.currentStreak;
  } else if (drew) {
    stats.roundsDrawn++;
  } else {
    stats.roundsLost++;
    stats.currentStreak = 0;
  }
}

// ── Bracket generators ──────────────────────────────────────────────
function genSingleElim(playerIds) {
  const s = shuffle(playerIds);
  const rounds = [];
  let cur = [...s];
  while (cur.length > 1) {
    const round = [], next = [];
    for (let i = 0; i < cur.length; i += 2) {
      if (i + 1 < cur.length) {
        round.push({ p1: cur[i], p2: cur[i + 1], winner: null, score: null });
        next.push(null);
      } else {
        round.push({ p1: cur[i], p2: null, winner: cur[i], score: 'bye' });
        next.push(cur[i]);
      }
    }
    rounds.push(round);
    cur = next;
  }
  return rounds;
}

function genRoundRobin(playerIds, cycles) {
  let matches = [];
  for (let c = 0; c < cycles; c++) {
    for (let i = 0; i < playerIds.length; i++) {
      for (let j = i + 1; j < playerIds.length; j++) {
        // Alternate home/away on second cycle
        if (c % 2 === 0) matches.push({ p1: playerIds[i], p2: playerIds[j], winner: null, score: null });
        else matches.push({ p1: playerIds[j], p2: playerIds[i], winner: null, score: null });
      }
    }
  }
  return shuffle(matches);
}

// ── Room helpers ────────────────────────────────────────────────────
function nameOf(room, id) { return room.players.find(p => p.id === id)?.name || '?'; }

function getStandings(room) {
  const st = {};
  room.players.forEach(p => { st[p.id] = { name: p.name, wins: 0, losses: 0, played: 0, pts: 0 }; });
  (room.tournament.completedMatches || []).forEach(m => {
    if (m.winner && m.p2 && st[m.p1] && st[m.p2]) {
      st[m.winner].wins++;
      st[m.winner].pts += 3;
      const loser = m.winner === m.p1 ? m.p2 : m.p1;
      st[loser].losses++;
      st[m.p1].played++;
      st[m.p2].played++;
    }
  });
  return st;
}

function getBracketView(rounds, room) {
  if (!rounds) return null;
  return rounds.map(round => round.map(m => ({
    p1Name: m.p1 ? nameOf(room, m.p1) : 'TBD',
    p2Name: m.p2 ? nameOf(room, m.p2) : 'BYE',
    winnerName: m.winner ? nameOf(room, m.winner) : null,
    score: m.score,
  })));
}

function getUpcoming(room) {
  const t = room.tournament;
  const up = [];
  const curP1 = room.match?.p1, curP2 = room.match?.p2;

  if (room.settings.format === 'round-robin' || room.tournament.phase === 'round-robin') {
    const src = t.rrMatches || t.matches || [];
    src.filter(m => m.winner === null).forEach(m => {
      if (!(m.p1 === curP1 && m.p2 === curP2)) up.push({ p1Name: nameOf(room, m.p1), p2Name: nameOf(room, m.p2) });
    });
  }

  // Also check bracket upcoming
  const brackets = [t.winnersBracket, t.losersBracket, t.bracketRounds];
  brackets.forEach(br => {
    if (!br) return;
    br.forEach(round => round.forEach(m => {
      if (!m.winner && m.p1 && m.p2 && !(m.p1 === curP1 && m.p2 === curP2)) {
        up.push({ p1Name: nameOf(room, m.p1), p2Name: nameOf(room, m.p2) });
      }
    }));
  });

  if (t.grandFinal && !t.grandFinal.winner && t.grandFinal.p1 && t.grandFinal.p2) {
    if (!(t.grandFinal.p1 === curP1 && t.grandFinal.p2 === curP2)) {
      up.push({ p1Name: nameOf(room, t.grandFinal.p1), p2Name: nameOf(room, t.grandFinal.p2), isGrandFinal: true });
    }
  }

  return up.slice(0, 5);
}

function broadcastRoom(room) {
  io.to(room.code).emit('room-state', {
    players: room.players.map(p => ({ id: p.id, name: p.name })),
    settings: room.settings, host: room.host, state: room.state,
  });
}

function broadcastTournament(room) {
  const t = room.tournament;
  const standings = getStandings(room);
  const completed = (t.completedMatches || []).map(m => ({
    p1Name: nameOf(room, m.p1), p2Name: m.p2 ? nameOf(room, m.p2) : 'BYE',
    winnerName: m.winner ? nameOf(room, m.winner) : null, score: m.score,
    bracket: m.bracket || null,
  }));
  const upcoming = getUpcoming(room);

  let liveMatch = null;
  if (room.match) {
    const m = room.match;
    liveMatch = {
      p1Name: nameOf(room, m.p1), p2Name: nameOf(room, m.p2),
      p1Score: m.scores[m.p1], p2Score: m.scores[m.p2],
      round: m.round, log: m.log,
      targetScore: room.settings.targetScore,
      p1Locked: !!m.choices[m.p1], p2Locked: !!m.choices[m.p2],
      bracket: m.bracket || null,
    };
  }

  const payload = {
    standings, completedMatches: completed, upcoming, liveMatch,
    format: room.settings.format,
    totalMatches: t.totalMatches || 0,
    matchesPlayed: (t.completedMatches || []).length,
    phase: t.phase || null,
    // Bracket views
    winnersBracket: getBracketView(t.winnersBracket, room),
    losersBracket: getBracketView(t.losersBracket, room),
    grandFinal: t.grandFinal ? {
      p1Name: t.grandFinal.p1 ? nameOf(room, t.grandFinal.p1) : 'TBD',
      p2Name: t.grandFinal.p2 ? nameOf(room, t.grandFinal.p2) : 'TBD',
      winnerName: t.grandFinal.winner ? nameOf(room, t.grandFinal.winner) : null,
      score: t.grandFinal.score,
    } : null,
    bracket: getBracketView(t.bracketRounds, room), // single elim or playoff bracket
    stats: room.stats || {},
    eliminatedPlayers: t.eliminated ? t.eliminated.map(id => nameOf(room, id)) : [],
  };

  io.to(room.code).emit('tournament-info', payload);
}

// ── Match Flow ──────────────────────────────────────────────────────
function beginMatch(room, p1Id, p2Id, bracketLabel) {
  room.state = room.settings.abilitiesEnabled ? 'ability-select' : 'playing';
  room.match = {
    p1: p1Id, p2: p2Id,
    abilities: {}, abilitiesLocked: [],
    scores: { [p1Id]: 0, [p2Id]: 0 },
    choices: {}, log: [], round: 0,
    streaks: { [p1Id]: 0, [p2Id]: 0 },
    bracket: bracketLabel || null,
  };

  // H2H
  let h2h = { p1Wins: 0, p2Wins: 0 };
  (room.tournament.completedMatches || []).forEach(m => {
    if ((m.p1 === p1Id && m.p2 === p2Id) || (m.p1 === p2Id && m.p2 === p1Id)) {
      if (m.winner === p1Id) h2h.p1Wins++;
      else if (m.winner === p2Id) h2h.p2Wins++;
    }
  });

  io.to(room.code).emit('match-start', {
    p1: { id: p1Id, name: nameOf(room, p1Id) },
    p2: { id: p2Id, name: nameOf(room, p2Id) },
    targetScore: room.settings.targetScore,
    abilitiesEnabled: room.settings.abilitiesEnabled,
    state: room.state, h2h, bracket: bracketLabel || null,
  });
  broadcastTournament(room);

  if (room.state === 'playing') startTimer(room);
}

function startTimer(room) {
  if (room.roundTimer) clearTimeout(room.roundTimer);
  const secs = room.settings.timerSeconds;
  if (!secs) return; // timer disabled

  io.to(room.code).emit('timer-start', { seconds: secs });
  room.roundTimer = setTimeout(() => {
    if (!room.match || room.state !== 'playing') return;
    const m = room.match;
    if (!m.choices[m.p1]) m.choices[m.p1] = rand(['rock', 'paper', 'scissors']);
    if (!m.choices[m.p2]) m.choices[m.p2] = rand(['rock', 'paper', 'scissors']);
    io.to(room.code).emit('timer-expired');
    resolveRound(room);
  }, secs * 1000);
}

function resolveRound(room) {
  if (room.roundTimer) { clearTimeout(room.roundTimer); room.roundTimer = null; }
  const m = room.match;
  const result = rpsWinner(m.choices[m.p1], m.choices[m.p2]);

  let winner = null, p1Pts = 0, p2Pts = 0;
  if (result === 'p1') {
    p1Pts = pts(m.choices[m.p1], m.abilities[m.p1]);
    m.scores[m.p1] += p1Pts; winner = m.p1;
    m.streaks[m.p1]++; m.streaks[m.p2] = 0;
  } else if (result === 'p2') {
    p2Pts = pts(m.choices[m.p2], m.abilities[m.p2]);
    m.scores[m.p2] += p2Pts; winner = m.p2;
    m.streaks[m.p2]++; m.streaks[m.p1] = 0;
  }

  m.round++;
  const entry = {
    round: m.round, p1Choice: m.choices[m.p1], p2Choice: m.choices[m.p2],
    winner: winner ? nameOf(room, winner) : 'Draw',
    p1Score: m.scores[m.p1], p2Score: m.scores[m.p2],
    pointsAwarded: result === 'p1' ? p1Pts : result === 'p2' ? p2Pts : 0,
  };
  m.log.push(entry);

  // Update stats
  if (room.stats) {
    const s1 = room.stats[m.p1], s2 = room.stats[m.p2];
    if (s1) updateRoundStats(s1, m.choices[m.p1], result === 'p1', result === 'draw', p1Pts);
    if (s2) updateRoundStats(s2, m.choices[m.p2], result === 'p2', result === 'draw', p2Pts);
  }

  m.choices = {};

  const matchOver = m.scores[m.p1] >= room.settings.targetScore || m.scores[m.p2] >= room.settings.targetScore;
  let matchWinner = null;
  if (matchOver) matchWinner = m.scores[m.p1] >= room.settings.targetScore ? m.p1 : m.p2;

  io.to(room.code).emit('round-result', {
    p1: { name: nameOf(room, m.p1), choice: entry.p1Choice, score: m.scores[m.p1] },
    p2: { name: nameOf(room, m.p2), choice: entry.p2Choice, score: m.scores[m.p2] },
    winner: winner ? nameOf(room, winner) : 'Draw',
    pointsAwarded: entry.pointsAwarded, log: m.log, matchOver,
    matchWinner: matchWinner ? nameOf(room, matchWinner) : null,
    streaks: { [nameOf(room, m.p1)]: m.streaks[m.p1], [nameOf(room, m.p2)]: m.streaks[m.p2] },
  });

  if (matchOver) {
    // Update match stats
    if (room.stats) {
      const sw = room.stats[matchWinner];
      const loserId = matchWinner === m.p1 ? m.p2 : m.p1;
      const sl = room.stats[loserId];
      if (sw) sw.matchesWon++;
      if (sl) sl.matchesLost++;
    }
    recordMatchResult(room, matchWinner);
  }

  broadcastTournament(room);
}

function recordMatchResult(room, matchWinner) {
  if (room.roundTimer) { clearTimeout(room.roundTimer); room.roundTimer = null; }
  if (room.settings.mode !== 'tournament') return;

  const m = room.match;
  const t = room.tournament;
  const scoreStr = `${m.scores[m.p1]}-${m.scores[m.p2]}`;
  const loserId = matchWinner === m.p1 ? m.p2 : m.p1;

  // Record in appropriate place
  if (t.phase === 'round-robin') {
    const tm = (t.rrMatches || []).find(x => x.p1 === m.p1 && x.p2 === m.p2 && x.winner === null);
    if (tm) { tm.winner = matchWinner; tm.score = scoreStr; }
  } else if (t.phase === 'playoff') {
    const br = t.bracketRounds;
    if (br) {
      for (const round of br) {
        const tm = round.find(x => x.p1 === m.p1 && x.p2 === m.p2 && x.winner === null);
        if (tm) { tm.winner = matchWinner; tm.score = scoreStr; break; }
      }
    }
  } else if (room.settings.format === 'bracket') {
    if (room.settings.bracketType === 'double') {
      // Check grand final first
      if (t.grandFinal && t.grandFinal.p1 === m.p1 && t.grandFinal.p2 === m.p2 && !t.grandFinal.winner) {
        t.grandFinal.winner = matchWinner;
        t.grandFinal.score = scoreStr;
      } else {
        // Check winners bracket
        let found = false;
        if (t.winnersBracket) {
          for (const round of t.winnersBracket) {
            const tm = round.find(x => x.p1 === m.p1 && x.p2 === m.p2 && !x.winner);
            if (tm) { tm.winner = matchWinner; tm.score = scoreStr; found = true; break; }
          }
        }
        // Check losers bracket
        if (!found && t.losersBracket) {
          for (const round of t.losersBracket) {
            const tm = round.find(x => x.p1 === m.p1 && x.p2 === m.p2 && !x.winner);
            if (tm) { tm.winner = matchWinner; tm.score = scoreStr; break; }
          }
        }
        // Track eliminations (loser in losers bracket is out)
        if (!found) {
          // Lost in losers bracket
          if (!t.eliminated) t.eliminated = [];
          if (!t.eliminated.includes(loserId)) t.eliminated.push(loserId);
        } else {
          // Lost in winners bracket - they drop to losers, not eliminated yet
        }
      }
    } else {
      // Single elim
      if (t.bracketRounds) {
        for (const round of t.bracketRounds) {
          const tm = round.find(x => x.p1 === m.p1 && x.p2 === m.p2 && !x.winner);
          if (tm) { tm.winner = matchWinner; tm.score = scoreStr; break; }
        }
      }
    }
  }

  t.completedMatches.push({ p1: m.p1, p2: m.p2, winner: matchWinner, score: scoreStr, bracket: m.bracket });
  broadcastTournament(room);
}

// ── Tournament progression ──────────────────────────────────────────
function nextMatch(room) {
  const t = room.tournament;
  const s = room.settings;

  // Round Robin phase
  if (t.phase === 'round-robin') {
    const next = (t.rrMatches || []).find(m => m.winner === null);
    if (next) { beginMatch(room, next.p1, next.p2, 'Round Robin'); return; }

    // Round robin complete - check if playoff
    if (s.playoffSize > 0) {
      startPlayoff(room);
      return;
    }
    // No playoff - tournament over
    finishTournament(room);
    return;
  }

  // Playoff phase
  if (t.phase === 'playoff') {
    advanceBracket(t.bracketRounds, room, 'Playoff');
    return;
  }

  // Bracket format
  if (s.format === 'bracket') {
    if (s.bracketType === 'double') {
      advanceDoubleElim(room);
    } else {
      advanceBracket(t.bracketRounds, room, 'Bracket');
    }
    return;
  }
}

function advanceBracket(rounds, room, label) {
  if (!rounds) { finishTournament(room); return; }
  const t = room.tournament;

  for (let ri = 0; ri < rounds.length; ri++) {
    const round = rounds[ri];
    const unplayed = round.find(m => !m.winner && m.p1 && m.p2);
    if (unplayed) {
      beginMatch(room, unplayed.p1, unplayed.p2, label);
      return;
    }

    // Check if round complete - advance winners
    if (round.every(m => m.winner)) {
      if (ri + 1 < rounds.length) {
        const nextRound = rounds[ri + 1];
        const winners = round.map(m => m.winner);
        let wi = 0;
        for (const nm of nextRound) {
          if (!nm.p1 && wi < winners.length) nm.p1 = winners[wi++];
          if (!nm.p2 && wi < winners.length) nm.p2 = winners[wi++];
          if (nm.p1 && !nm.p2) { nm.winner = nm.p1; nm.score = 'bye'; t.completedMatches.push({ ...nm, bracket: label }); }
        }
        broadcastTournament(room);
        continue; // check next round
      }
    }
  }

  // All rounds done
  if (t.phase === 'playoff') finishTournament(room);
  else if (room.settings.format === 'bracket' && room.settings.bracketType === 'single') finishTournament(room);
}

function advanceDoubleElim(room) {
  const t = room.tournament;
  const wb = t.winnersBracket;
  const lb = t.losersBracket;

  // Process winners bracket round by round
  for (let ri = 0; ri < wb.length; ri++) {
    const round = wb[ri];
    const unplayed = round.find(m => !m.winner && m.p1 && m.p2);
    if (unplayed) { beginMatch(room, unplayed.p1, unplayed.p2, 'Winners'); return; }

    if (round.every(m => m.winner)) {
      // Send losers to losers bracket
      const losers = round.filter(m => m.p2).map(m => m.winner === m.p1 ? m.p2 : m.p1);

      // Populate losers bracket round
      if (lb[ri]) {
        let li = 0;
        for (const lm of lb[ri]) {
          if (!lm.p1 && li < losers.length) lm.p1 = losers[li++];
          else if (!lm.p2 && li < losers.length) lm.p2 = losers[li++];
          // If only 1 player, auto-advance
          if (lm.p1 && !lm.p2) { lm.winner = lm.p1; lm.score = 'bye'; }
        }
      }

      // Advance winners bracket
      if (ri + 1 < wb.length) {
        const winners = round.map(m => m.winner);
        let wi = 0;
        for (const nm of wb[ri + 1]) {
          if (!nm.p1 && wi < winners.length) nm.p1 = winners[wi++];
          if (!nm.p2 && wi < winners.length) nm.p2 = winners[wi++];
          if (nm.p1 && !nm.p2) { nm.winner = nm.p1; nm.score = 'bye'; }
        }
      }
      broadcastTournament(room);
      continue;
    }
  }

  // Process losers bracket
  for (let ri = 0; ri < lb.length; ri++) {
    const round = lb[ri];
    const unplayed = round.find(m => !m.winner && m.p1 && m.p2);
    if (unplayed) { beginMatch(room, unplayed.p1, unplayed.p2, 'Losers'); return; }

    if (round.every(m => m.winner)) {
      if (ri + 1 < lb.length) {
        const winners = round.map(m => m.winner).filter(Boolean);
        let wi = 0;
        for (const nm of lb[ri + 1]) {
          if (!nm.p1 && wi < winners.length) nm.p1 = winners[wi++];
          if (!nm.p2 && wi < winners.length) nm.p2 = winners[wi++];
          if (nm.p1 && !nm.p2) { nm.winner = nm.p1; nm.score = 'bye'; }
        }
      }
      // Track eliminated (losers in LB)
      if (!t.eliminated) t.eliminated = [];
      round.filter(m => m.p2).forEach(m => {
        const loser = m.winner === m.p1 ? m.p2 : m.p1;
        if (loser && !t.eliminated.includes(loser)) t.eliminated.push(loser);
      });
      broadcastTournament(room);
      continue;
    }
  }

  // Grand final
  if (t.grandFinal) {
    // Populate grand final if needed
    if (!t.grandFinal.p1 && wb.length > 0) {
      const lastWB = wb[wb.length - 1];
      if (lastWB.length === 1 && lastWB[0].winner) t.grandFinal.p1 = lastWB[0].winner;
    }
    if (!t.grandFinal.p2 && lb.length > 0) {
      const lastLB = lb[lb.length - 1];
      if (lastLB.length === 1 && lastLB[0].winner) t.grandFinal.p2 = lastLB[0].winner;
    }

    if (t.grandFinal.p1 && t.grandFinal.p2 && !t.grandFinal.winner) {
      beginMatch(room, t.grandFinal.p1, t.grandFinal.p2, 'Grand Final');
      return;
    }

    if (t.grandFinal.winner) {
      finishTournament(room);
      return;
    }
  }

  broadcastTournament(room);
}

function startPlayoff(room) {
  const t = room.tournament;
  t.phase = 'playoff';
  const standings = getStandings(room);
  const sorted = Object.entries(standings).sort((a, b) => b[1].pts - a[1].pts || b[1].wins - a[1].wins);
  const qualifiedIds = sorted.slice(0, room.settings.playoffSize).map(([id]) => id);
  const qualifiedNames = qualifiedIds.map(id => nameOf(room, id));

  t.bracketRounds = genSingleElim(qualifiedIds);
  // Auto-resolve byes
  t.bracketRounds[0].forEach(m => {
    if (m.winner && !m.p2) t.completedMatches.push({ ...m, bracket: 'Playoff' });
  });

  io.to(room.code).emit('playoff-started', { qualified: qualifiedNames });
  broadcastTournament(room);
  nextMatch(room);
}

function finishTournament(room) {
  const t = room.tournament;
  room.state = 'tournament-end';

  let winnerName = '?';

  if (room.settings.format === 'bracket') {
    if (room.settings.bracketType === 'double' && t.grandFinal?.winner) {
      winnerName = nameOf(room, t.grandFinal.winner);
    } else if (t.bracketRounds) {
      const lastRound = t.bracketRounds[t.bracketRounds.length - 1];
      if (lastRound?.[0]?.winner) winnerName = nameOf(room, lastRound[0].winner);
    }
  } else if (t.phase === 'playoff' && t.bracketRounds) {
    const lastRound = t.bracketRounds[t.bracketRounds.length - 1];
    if (lastRound?.[0]?.winner) winnerName = nameOf(room, lastRound[0].winner);
  } else {
    const standings = getStandings(room);
    const sorted = Object.entries(standings).sort((a, b) => b[1].pts - a[1].pts || b[1].wins - a[1].wins);
    if (sorted.length > 0) winnerName = sorted[0][1].name;
  }

  broadcastTournament(room);
  io.to(room.code).emit('tournament-over', { standings: getStandings(room), winner: winnerName, stats: room.stats });
}

// ── Socket handlers ─────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  socket.on('create-room', ({ name, settings }) => {
    const code = genCode();
    const room = {
      code, host: socket.id,
      settings: {
        mode: settings.mode || 'single',
        format: settings.format || 'round-robin',
        targetScore: settings.targetScore || 5,
        abilitiesEnabled: settings.abilitiesEnabled || false,
        timerSeconds: settings.timerSeconds ?? 15,
        rrCycles: settings.rrCycles || 1,
        playoffSize: settings.playoffSize || 0,
        bracketType: settings.bracketType || 'single',
      },
      players: [{ id: socket.id, name }],
      state: 'lobby',
      match: null,
      tournament: { matches: [], rrMatches: [], bracketRounds: null, winnersBracket: null, losersBracket: null, grandFinal: null, completedMatches: [], totalMatches: 0, phase: null, eliminated: [] },
      stats: { [socket.id]: initStats(socket.id, name) },
      roundTimer: null,
    };
    rooms[code] = room;
    socket.join(code);
    socket.roomCode = code;
    socket.emit('room-created', { roomCode: code });
    broadcastRoom(room);
    console.log(`Room ${code} by ${name} [${settings.mode}/${settings.format}]`);
  });

  socket.on('join-room', ({ roomCode, name }) => {
    const room = rooms[roomCode];
    if (!room) return socket.emit('error-msg', 'Room not found.');
    if (room.state !== 'lobby') return socket.emit('error-msg', 'Game already in progress.');
    if (room.settings.mode === 'single' && room.players.length >= 2) return socket.emit('error-msg', 'Room is full.');
    if (room.players.length >= 8) return socket.emit('error-msg', 'Max 8 players.');
    if (room.players.find(p => p.name === name)) return socket.emit('error-msg', 'Name taken.');

    room.players.push({ id: socket.id, name });
    room.stats[socket.id] = initStats(socket.id, name);
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.emit('joined-room', { roomCode });
    broadcastRoom(room);

    if (room.settings.mode === 'single' && room.players.length === 2) {
      beginMatch(room, room.players[0].id, room.players[1].id);
    }
    console.log(`${name} joined ${roomCode}`);
  });

  socket.on('start-tournament', () => {
    const room = rooms[socket.roomCode];
    if (!room || socket.id !== room.host || room.players.length < 2) return;

    const pids = room.players.map(p => p.id);
    const t = room.tournament;
    const s = room.settings;
    t.completedMatches = [];
    t.eliminated = [];

    if (s.format === 'round-robin') {
      t.phase = 'round-robin';
      t.rrMatches = genRoundRobin(pids, s.rrCycles);
      t.totalMatches = t.rrMatches.length + (s.playoffSize > 0 ? s.playoffSize - 1 : 0);
    } else if (s.format === 'bracket') {
      if (s.bracketType === 'double') {
        // Generate double elimination structure
        const wb = genSingleElim(pids);
        // Losers bracket: roughly same number of rounds, but with slots for losers
        const lbRounds = [];
        for (let i = 0; i < wb.length; i++) {
          const numMatches = Math.max(1, Math.ceil(wb[i].length / 2));
          const round = [];
          for (let j = 0; j < numMatches; j++) {
            round.push({ p1: null, p2: null, winner: null, score: null });
          }
          lbRounds.push(round);
        }
        t.winnersBracket = wb;
        t.losersBracket = lbRounds;
        t.grandFinal = { p1: null, p2: null, winner: null, score: null };
        t.phase = 'bracket';
        // Auto-resolve byes in WB
        wb[0].forEach(m => {
          if (m.winner && !m.p2) t.completedMatches.push({ ...m, bracket: 'Winners' });
        });
        t.totalMatches = wb.reduce((s, r) => s + r.length, 0) + lbRounds.reduce((s, r) => s + r.length, 0) + 1;
      } else {
        t.bracketRounds = genSingleElim(pids);
        t.phase = 'bracket';
        t.bracketRounds[0].forEach(m => {
          if (m.winner && !m.p2) t.completedMatches.push({ ...m, bracket: 'Bracket' });
        });
        t.totalMatches = t.bracketRounds.reduce((s, r) => s + r.length, 0);
      }
    }

    io.to(room.code).emit('tournament-started');
    broadcastTournament(room);
    nextMatch(room);
  });

  socket.on('select-ability', ({ ability }) => {
    const room = rooms[socket.roomCode];
    if (!room?.match || room.state !== 'ability-select') return;
    const m = room.match;
    if (socket.id !== m.p1 && socket.id !== m.p2) return;

    m.abilities[socket.id] = ability;
    if (!m.abilitiesLocked.includes(socket.id)) m.abilitiesLocked.push(socket.id);
    const opp = socket.id === m.p1 ? m.p2 : m.p1;
    io.to(opp).emit('opponent-ability-locked');

    if (m.abilitiesLocked.length === 2) {
      room.state = 'playing';
      io.to(m.p1).emit('your-ability', { ability: m.abilities[m.p1] });
      io.to(m.p2).emit('your-ability', { ability: m.abilities[m.p2] });
      io.to(room.code).emit('match-playing');
      startTimer(room);
    }
  });

  socket.on('submit-choice', ({ choice }) => {
    const room = rooms[socket.roomCode];
    if (!room?.match || room.state !== 'playing') return;
    const m = room.match;
    if (socket.id !== m.p1 && socket.id !== m.p2) return;
    if (m.choices[socket.id]) return;

    m.choices[socket.id] = choice;
    socket.to(room.code).emit('opponent-locked', { who: nameOf(room, socket.id) });

    if (Object.keys(m.choices).length === 2) resolveRound(room);
  });

  socket.on('next-match', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.settings.mode !== 'tournament') return;
    nextMatch(room);
  });

  socket.on('rematch', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.settings.mode !== 'single') return;
    beginMatch(room, room.players[0].id, room.players[1].id);
  });

  socket.on('reaction', ({ emoji }) => {
    const room = rooms[socket.roomCode];
    if (!room) return;
    socket.to(room.code).emit('reaction', { name: nameOf(room, socket.id), emoji });
  });

  socket.on('disconnect', () => {
    const rc = socket.roomCode;
    if (!rc || !rooms[rc]) return;
    const room = rooms[rc];
    room.players = room.players.filter(p => p.id !== socket.id);
    if (room.players.length === 0) {
      if (room.roundTimer) clearTimeout(room.roundTimer);
      delete rooms[rc];
    } else {
      if (room.host === socket.id) room.host = room.players[0].id;
      io.to(rc).emit('player-left', { name: nameOf(room, socket.id) || 'A player' });
      broadcastRoom(room);
      if (room.match && (room.match.p1 === socket.id || room.match.p2 === socket.id)) {
        if (room.roundTimer) clearTimeout(room.roundTimer);
        io.to(rc).emit('match-aborted', { reason: 'Opponent disconnected' });
        room.match = null;
        room.state = 'lobby';
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
