import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "http";
import { v4 as uuidv4 } from "uuid";

// ---------------- CONFIG ----------------
const PORT = process.env.PORT || 8000;
const DROP_MS = 10_000;        // 10s between numbers
const NEXT_ROUND_MS = 15_000;  // 15s after a win
const ROUND_WRAP = 10;         // roundId cycles 1..10
const BOT_NAME = "echo";
const BOT_MAX_MISS = 0.90; // echo won't miss more than 90% of calls


// ---------------- HTTP + STATIC ----------------
const app = express();
app.use(express.static("public"));
const server = createServer(app);

// ---------------- WS + STATE ----------------
const wss = new WebSocketServer({ server });

let roundId = 0;
let calledNumbers = new Set();
let callOrder = [];
let availableNumbers = [];
let callInterval = null;
let nextRoundTimeout = null;
let roundActive = false;
let winnersAnnounced = false;
let winnerIdsThisRound = new Set();

const PLAYERS = new Map(); // id -> { id, name, ws|null, card, marks, wins, isBot?: true }

// ---------------- HELPERS ----------------
function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const p of PLAYERS.values()) {
    // Only send to real sockets (bots have ws = null)
    if (p.ws && p.ws.readyState === 1) p.ws.send(data);
  }
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function generateCard() {
  const ranges = [
    [1, 15], [16, 30], [31, 45], [46, 60], [61, 75]
  ];
  const card = Array.from({ length: 5 }, () => Array(5).fill(null));
  for (let c = 0; c < 5; c++) {
    const [min, max] = ranges[c];
    const nums = shuffle(Array.from({ length: max - min + 1 }, (_, i) => i + min)).slice(0, 5);
    for (let r = 0; r < 5; r++) card[r][c] = nums[r];
  }
  card[2][2] = 0; // FREE
  return card;
}

function initialMarks() {
  const m = Array.from({ length: 5 }, () => Array(5).fill(false));
  m[2][2] = true;
  return m;
}

function hasBingo(marks) {
  for (let r = 0; r < 5; r++) if (marks[r].every(Boolean)) return true;
  for (let c = 0; c < 5; c++) {
    let ok = true;
    for (let r = 0; r < 5; r++) if (!marks[r][c]) { ok = false; break; }
    if (ok) return true;
  }
  if ([0,1,2,3,4].every(i => marks[i][i])) return true;
  if ([0,1,2,3,4].every(i => marks[i][4-i])) return true;
  return false;
}

function sanitizeName(nameRaw) {
  if (typeof nameRaw !== "string") return "Anonymous";
  const trimmed = nameRaw.trim().slice(0, 32);
  return trimmed.length ? trimmed : "Anonymous";
}

// ---- Stats helpers ----
function broadcastPlayerCount() {
  broadcast({ type: "player_count", playerCount: PLAYERS.size });
}

function emitLeaderboard() {
  const byName = new Map();
  for (const p of PLAYERS.values()) {
    const n = p.name || "Anonymous";
    byName.set(n, (byName.get(n) || 0) + (p.wins || 0));
  }
  const items = Array.from(byName.entries())
    .map(([name, wins]) => ({ name, wins }))
    .sort((a, b) => b.wins - a.wins || a.name.localeCompare(b.name))
    .slice(0, 10);
  broadcast({ type: "leaderboard", items });
}

// ---------------- BOT ----------------
function ensureEchoBot() {
  // Already exists?
  for (const p of PLAYERS.values()) {
    if (p.isBot) return p;
  }
  // Create bot
  const bot = {
    id: "bot-echo",
    name: BOT_NAME,
    ws: null,            // no socket
    isBot: true,
    wins: 0,
    card: generateCard(),
    marks: initialMarks(),
    missChance: 0.0
  };
  PLAYERS.set(bot.id, bot);
  // Announce bot join and player count
  broadcast({ type: "player_join", playerId: bot.id, name: bot.name });
  broadcastPlayerCount();
  emitLeaderboard();
  return bot;
}

// Bot auto-marks the called number and can win
function botReactToNumber(n) {
  for (const p of PLAYERS.values()) {
    if (!p.isBot) continue;
    // Find matching cell(s) (there will be at most 1 for standard card)
    let markedAny = false;
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {

        if (p.card[r][c] === n && !p.marks[r][c]) {
          const miss = Math.random() < (p.missChance || 0);
          if (!miss) {  
            p.marks[r][c] = true;
            markedAny = true;
          }
        }
      }
    }
    if (markedAny && hasBingo(p.marks)) {
      handleWinner(p);
    }
  }
}

function handleWinner(player) {
  const firstWinner = !winnersAnnounced;
  winnersAnnounced = true;

  // Increment wins once per round per player
  if (!winnerIdsThisRound.has(player.id)) {
    winnerIdsThisRound.add(player.id);
    player.wins = (player.wins || 0) + 1;
    emitLeaderboard();
  }

  broadcast({ type: "bingo", roundId, playerId: player.id, name: player.name });

  // Stop further number drops immediately on first win
  if (firstWinner && callInterval) {
    clearInterval(callInterval);
    callInterval = null;
    broadcast({ type: "draws_paused", roundId });
  }

  // Keep window open, then end round
  if (!nextRoundTimeout) {
    nextRoundTimeout = setTimeout(() => endRound("winner"), NEXT_ROUND_MS);
    broadcast({ type: "bingo_window", roundId, nextRoundInSeconds: NEXT_ROUND_MS / 1000 });
  }
}

// ---------------- ROUND CONTROL ----------------
function startNewRound() {
  // Detect wrap (about to go from 10 -> 1)
  const didWrap = (roundId >= ROUND_WRAP);  // ROUND_WRAP is 10

  // Ensure bot exists
  const bot = ensureEchoBot();
  bot.missChance = Math.min((bot.wins || 0) * 0.10, BOT_MAX_MISS);

  // Increment and wrap 1..ROUND_WRAP
  roundId = (roundId % ROUND_WRAP) + 1;

  // If we wrapped, reset all players' wins to 0 and refresh leaderboard
  if (didWrap) {
    for (const p of PLAYERS.values()) p.wins = 0;
    emitLeaderboard(); // re-broadcast top 10 (now all zeros)
    // Optional: let clients know explicitly
    broadcast({ type: "wins_reset", reason: "round_wrap", roundId });
  }

  calledNumbers = new Set();
  callOrder = [];
  availableNumbers = shuffle(Array.from({ length: 75 }, (_, i) => i + 1));
  winnersAnnounced = false;
  winnerIdsThisRound = new Set();
  roundActive = true;

  if (callInterval) clearInterval(callInterval);
  if (nextRoundTimeout) clearTimeout(nextRoundTimeout);
  callInterval = null;
  nextRoundTimeout = null;

  broadcast({
    type: "round_start",
    roundId,
    called: [],
    nextNumberInSeconds: DROP_MS / 1000
  });

  // Deal new cards to everyone
  for (const p of PLAYERS.values()) {
    p.card = generateCard();
    p.marks = initialMarks();
    if (p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify({ type: "card", card: p.card, marks: p.marks }));
    }
  }

  callInterval = setInterval(callNextNumber, DROP_MS);
  callNextNumber();
}


function endRound(reason = "complete") {
  roundActive = false;
  if (callInterval) clearInterval(callInterval);
  callInterval = null;

  broadcast({
    type: "round_end",
    roundId,
    reason,
    called: callOrder,
    nextRoundInSeconds: NEXT_ROUND_MS / 1000
  });

  nextRoundTimeout = setTimeout(() => {
    startNewRound();
  }, NEXT_ROUND_MS);
}

function callNextNumber() {
  if (!roundActive) return;
  if (availableNumbers.length === 0) {
    if (!winnersAnnounced) endRound("exhausted");
    else endRound("complete");
    return;
  }
  const n = availableNumbers.pop();
  calledNumbers.add(n);
  callOrder.push(n);

  broadcast({
    type: "number_called",
    roundId,
    number: n,
    called: callOrder,
    playerCount: PLAYERS.size
  });

  // Let the bot react immediately to the new number
  botReactToNumber(n);
}

// ---------------- WEBSOCKET HANDLING ----------------
wss.on("connection", (ws) => {
  const id = uuidv4();
  const player = {
    id,
    name: "Anonymous",
    ws,
    card: generateCard(),
    marks: initialMarks(),
    wins: 0
  };
  PLAYERS.set(id, player);

  // Make sure the bot is present when first human arrives
  ensureEchoBot();

  // Send hello packet
  ws.send(JSON.stringify({
    type: "hello",
    playerId: id,
    roundId,
    card: player.card,
    marks: player.marks,
    called: callOrder,
    roundActive,
    playerCount: PLAYERS.size,
    message: "Welcome to Bingo!"
  }));

  // Announce join + update count
  broadcast({ type: "player_join", playerId: id, name: player.name });
  broadcastPlayerCount();

  ws.on("message", (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { return; }

    // ---- Set name ----
    if (msg.type === "set_name") {
      player.name = sanitizeName(msg.name);
      ws.send(JSON.stringify({ type: "name_ok", name: player.name }));
      broadcast({ type: "player_join", playerId: player.id, name: player.name }); // log as (re)join/rename
      emitLeaderboard();
      return;
    }

    // ---- New card ----
    if (msg.type === "new_card") {
      player.card = generateCard();
      player.marks = initialMarks();
      ws.send(JSON.stringify({ type: "card", card: player.card, marks: player.marks }));
      return;
    }

    // ---- Restore card (cookie-based reconnect) ----
    if (msg.type === "restore") {
      const { roundId: clientRound, card: clientCard, marks: clientMarks } = msg || {};
      if (!roundActive || clientRound !== roundId) {
        ws.send(JSON.stringify({ type: "restore_rejected", reason: "round_mismatch" }));
        return;
      }
      const validGrid = (g) => Array.isArray(g) && g.length === 5 && g.every(row => Array.isArray(row) && row.length === 5);
      if (!validGrid(clientCard) || !validGrid(clientMarks)) {
        ws.send(JSON.stringify({ type: "restore_rejected", reason: "bad_shape" }));
        return;
      }
      const colRanges = [[1,15],[16,30],[31,45],[46,60],[61,75]];
      let ok = true;
      for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 5; c++) {
          const v = clientCard[r][c];
          if (r === 2 && c === 2) { if (v !== 0) ok = false; continue; }
          const [min, max] = colRanges[c];
          if (!Number.isInteger(v) || v < min || v > max) { ok = false; break; }
        }
        if (!ok) break;
      }
      if (!ok) {
        ws.send(JSON.stringify({ type: "restore_rejected", reason: "bad_card_values" }));
        return;
      }

      const newMarks = Array.from({ length: 5 }, () => Array(5).fill(false));
      newMarks[2][2] = true;
      for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) {
        if (r === 2 && c === 2) continue;
        const v = clientCard[r][c];
        if (clientMarks[r][c] && calledNumbers.has(v)) newMarks[r][c] = true;
      }

      player.card = clientCard;
      player.marks = newMarks;
      ws.send(JSON.stringify({ type: "restore_ok" }));
      ws.send(JSON.stringify({ type: "card", card: player.card, marks: player.marks }));
      return;
    }

    // ---- Handle toggle ----
    if (msg.type === "toggle" && roundActive) {
      const { r, c } = msg;
      if (![r, c].every(Number.isInteger) || r < 0 || r > 4 || c < 0 || c > 4) return;

      const val = player.card[r][c];
      if (val === 0) return;

      if (!calledNumbers.has(val)) {
        ws.send(JSON.stringify({ type: "toggle_rejected", reason: "number_not_called", value: val }));
        return;
      }

      player.marks[r][c] = !player.marks[r][c];
      ws.send(JSON.stringify({ type: "marks_update", marks: player.marks }));

      if (player.marks[r][c] && hasBingo(player.marks)) {
        handleWinner(player);
      }
      return;
    }
  });

  ws.on("close", () => {
    const p = PLAYERS.get(id);
    PLAYERS.delete(id);
    broadcast({ type: "player_leave", playerId: id, name: p?.name || "Anonymous" });
    broadcastPlayerCount();
    // Keep the bot alive regardless of human presence
    ensureEchoBot();
  });
});

// ---------------- START SERVER ----------------
server.listen(PORT, () => {
  console.log(`? Bingo server running at http://localhost:${PORT}`);
  // Make sure the bot exists from the start
  ensureEchoBot();
  startNewRound();
});
