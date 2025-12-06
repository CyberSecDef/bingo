const boardEl = document.getElementById("board");
const calledEl = document.getElementById("calledNumbers");
const feedEl = document.getElementById("feed");
const feedRoundIdEl = document.getElementById("feedRoundId");
const feedRoundStatusEl = document.getElementById("feedRoundStatus");
const latestNumberEl = document.getElementById("latestNumber");

const nameInput = document.getElementById("nameInput");
const setNameBtn = document.getElementById("setNameBtn");
const nameStatus = document.getElementById("nameStatus");
const newCardBtn = document.getElementById("newCardBtn");

const winnerModalEl = document.getElementById("winnerModal");
const winnerListEl = document.getElementById("winnerList");
const closeModalBtn = document.getElementById("closeModalBtn");
const leaderboardEl = document.getElementById("leaderboard");
const fxCanvas = document.getElementById("fxCanvas");

let playerCount = 0;
let winnersThisRound = []; // array of names
let fxCtx = null;
let fxRunning = false;
let fxParticles = [];
let fxRAF = null;
let fxStopTimer = null;

let ws;
let playerId = null;
let card = null;
let marks = null;
let called = [];
let roundActive = false;

// ---- Cookie helpers ----
function setCookie(name, value, maxAgeSeconds = 60 * 60 * 24 * 90) { // 90 days
    document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}; Max-Age=${maxAgeSeconds}; Path=/; SameSite=Lax`;
}
function getCookie(name) {
    const prefix = encodeURIComponent(name) + "=";
    return document.cookie.split("; ").reduce((acc, cur) => {
        if (cur.startsWith(prefix)) acc = decodeURIComponent(cur.slice(prefix.length));
        return acc;
    }, null);
}
function delCookie(name) { document.cookie = `${encodeURIComponent(name)}=; Max-Age=0; Path=/`; }

// ---- Game-state persistence ----
function saveState() {
    try {
        const state = {
            name: (nameInput.value || "").trim().slice(0, 32),
            roundId: typeof feedRoundIdEl ?.textContent === "string" ? Number(feedRoundIdEl.textContent) || null : null,
            card,
            marks,
            ts: Date.now()
        };
        setCookie("bingo_state", JSON.stringify(state));
    } catch (e) { /* ignore */ }
}
function loadState() {
    try {
        const raw = getCookie("bingo_state");
        return raw ? JSON.parse(raw) : null;
    } catch { return null; }
}
function clearState() { delCookie("bingo_state"); }



// Connect
let reloadTimer = null;
function connect() {
    const url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
    ws = new WebSocket(url);

    ws.addEventListener("open", () => {
        if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }

        log("Connected.");
        const saved = loadState();

        // Always (re)send name
        const nameToSet = (saved ?.name || nameInput.value || "").trim();
        if (nameToSet) setName(nameToSet);

        // Try restoring if we have state; we must wait for "hello" to know server round
        // But we can optimistically send restore here; server will accept or reject based on round
        if (saved && saved.card && saved.marks && Number.isInteger(saved.roundId)) {
            ws.send(JSON.stringify({
                type: "restore",
                roundId: saved.roundId,
                card: saved.card,
                marks: saved.marks
            }));
        }
    });

    ws.addEventListener("message", (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        handle(msg);
    });

    ws.addEventListener("close", () => {
        log("Disconnected. Trying to reconnect…", "warn");
        // Try a quick reconnect loop, but enforce hard refresh after 10s
        if (!reloadTimer) {
            reloadTimer = setTimeout(() => {
                location.reload();
            }, 10000); // 10s -> hard refresh
        }
        // soft retry after 2s
        setTimeout(() => {
            if (ws ?.readyState !== 1) connect();
        }, 2000);
    });
}



function handle(msg) {
    switch (msg.type) {
        case "hello": {
            playerId = msg.playerId;
            card = msg.card;
            marks = msg.marks;
            called = msg.called || [];
            roundActive = !!msg.roundActive;
            playerCount = msg.playerCount ?? playerCount;

            // Feed status
            feedRoundIdEl.textContent = msg.roundId ?? "-";
            setRoundStatus(statusLine());

            // Latest number (if any)
            updateLatestFromCalled();

            renderBoard();
            renderCalled();
            const saved = loadState();
            if (saved && saved.roundId !== msg.roundId) clearState();
            break;
        }
        case "name_ok": {
            nameStatus.textContent = `Name set: ${msg.name}`;
            saveState();
            break;
        }
        case "card": {
            card = msg.card;
            marks = msg.marks;
            renderBoard();
            saveState();
            break;
        }
        case "round_start": {
            roundActive = true;
            called = [];
            winnersThisRound = [];
            hideWinnersModal();
            stopFireworks();
            
            feedRoundIdEl.textContent = msg.roundId;
            renderCalled();
            updateLatestFromCalled();
            setRoundStatus(`New round started. Next number in ~${msg.nextNumberInSeconds}s. Players: ${playerCount}`);
            clearState();            // new round invalidates prior saved card
            break;
        }
        case "number_called": {
            called = msg.called || [];
            if (typeof msg.playerCount === "number") playerCount = msg.playerCount;
            renderCalled();
            updateLatestFromCalled();
            setRoundStatus(statusLine());
            refreshCellStates(); // keeps clickability valid; no highlighting
            break;
        }
        case "marks_update": {
            marks = msg.marks;
            renderBoard();
            saveState();
            break;
        }
        case "toggle_rejected": {
            log(`Cannot mark ${msg.value}: number not called.`, "warn");
            break;
        }
        case "bingo": {
            const who = msg.name || "A player";
            winnersThisRound.push(who);
            log(`BINGO! ${who} just won!`, "announce");
            showWinnersModal(winnersThisRound); // existing

            if (msg.playerId && msg.playerId === playerId) {
              startFireworks(5000); // 5s show; tweak if you like
            }
            break;        
        }
        case "bingo_window": {
            setRoundStatus(`Winner announced. Next round in ~${msg.nextRoundInSeconds}s. Players: ${playerCount}`);
            break;
        }
        case "round_end": {
            roundActive = false;
            setRoundStatus(`Round ended (${msg.reason}). Next round in ~${msg.nextRoundInSeconds}s. Players: ${playerCount}`);
            // Show winners (if any) when the round finishes
            if (winnersThisRound.length > 0) {
                // showWinnersModal(winnersThisRound);
            } else {
                // optional: show a "No winner" modal; comment out if not desired
                // showWinnersModal(["No winner this round"]);
            }
            break;
        }
        case "draws_paused": {
            setRoundStatus(`Winner found. Number drops paused. Players: ${playerCount}`);
            break;
        }
        case "restore_ok": {
            // Server accepted our state; no action needed here.
            break;
        }
        case "restore_rejected": {
            // Either round changed or bad data; discard local state and wait for server to send a fresh card
            clearState();
            break;
        }
        case "hello": {
            // Server’s canonical state on connect
            playerId = msg.playerId;
            card = msg.card;
            marks = msg.marks;
            called = msg.called || [];
            roundActive = !!msg.roundActive;
            playerCount = msg.playerCount ?? playerCount;

            feedRoundIdEl.textContent = msg.roundId ?? "-";
            setRoundStatus(statusLine());
            updateLatestFromCalled();
            renderBoard();
            renderCalled();

            // If our cookie exists but the round changed, nuke it
            const saved = loadState();
            if (saved && saved.roundId !== msg.roundId) clearState();

            break;
        }
        case "player_count": {
          playerCount = msg.playerCount ?? playerCount;
          setRoundStatus(statusLine());
          break;
        }
        case "player_join": {
          const who = msg.name || "A player";
          log(`${who} joined the game.`, "");
          break;
        }
        case "player_leave": {
          const who = msg.name || "A player";
          log(`${who} left the game.`, "");
          break;
        }
        case "leaderboard": {
          renderLeaderboard(msg.items || []);
          break;
        }

    }
}

function setRoundStatus(txt) {
    feedRoundStatusEl.textContent = txt || (roundActive ? "Round in progress." : "Waiting for next round...");
}

function updateLatestFromCalled() {
    const last = called.length ? called[called.length - 1] : null;
    latestNumberEl.textContent = last ? String(last) : "—";
}

function log(text, cls) {
    const line = document.createElement("div");
    line.className = "line " + (cls || "");
    line.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
    feedEl.prepend(line);
}

function fxResizeCanvas() {
  if (!fxCanvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = window.innerWidth;
  const h = window.innerHeight;
  fxCanvas.width = Math.floor(w * dpr);
  fxCanvas.height = Math.floor(h * dpr);
  fxCanvas.style.width = w + "px";
  fxCanvas.style.height = h + "px";
  fxCtx && fxCtx.scale(dpr, dpr);
}

function startFireworks(durationMs = 4000) {
  if (!fxCanvas) return;
  if (!fxCtx) fxCtx = fxCanvas.getContext("2d");
  fxResizeCanvas();
  fxCanvas.classList.remove("hidden");
  fxRunning = true;
  fxParticles = [];
  // do initial bursts
  for (let i = 0; i < 5; i++) spawnBurst();

  // animate
  const tick = () => {
    if (!fxRunning) return;
    stepFireworks();
    fxRAF = requestAnimationFrame(tick);
  };
  tick();

  // keep spawning smaller bursts during show
  let spawnCount = 0;
  const spawner = setInterval(() => {
    if (!fxRunning || spawnCount++ > 6) return clearInterval(spawner);
    spawnBurst();
  }, 400);

  clearTimeout(fxStopTimer);
  fxStopTimer = setTimeout(stopFireworks, durationMs);
}

function stopFireworks() {
  fxRunning = false;
  if (fxRAF) cancelAnimationFrame(fxRAF);
  fxRAF = null;
  if (fxCtx) {
    fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
  }
  fxCanvas.classList.add("hidden");
  fxParticles = [];
}

function spawnBurst() {
  const w = window.innerWidth, h = window.innerHeight;
  const cx = (Math.random() * 0.6 + 0.2) * w;
  const cy = (Math.random() * 0.4 + 0.15) * h;
  const colors = ["#ffd166", "#ef476f", "#06d6a0", "#118ab2", "#f6bd60", "#cdb4db", "#90caf9", "#a7f3d0"];
  const count = 80;
  for (let i = 0; i < count; i++) {
    const ang = (i / count) * Math.PI * 2 + (Math.random() * 0.2);
    const speed = 2 + Math.random() * 3.5;
    fxParticles.push({
      x: cx, y: cy,
      vx: Math.cos(ang) * speed,
      vy: Math.sin(ang) * speed - 1.5, // a little upward kick
      life: 60 + Math.random() * 30,
      maxLife: 60 + Math.random() * 30,
      color: colors[(Math.random() * colors.length) | 0],
      size: 2 + Math.random() * 1.5
    });
  }
}

function stepFireworks() {
  const ctx = fxCtx; if (!ctx) return;
  const w = window.innerWidth, h = window.innerHeight;
  // trails
  ctx.fillStyle = "rgba(0,0,0,0.2)";
  ctx.fillRect(0, 0, w, h);

  // update
  for (let i = fxParticles.length - 1; i >= 0; i--) {
    const p = fxParticles[i];
    p.vy += 0.04;          // gravity
    p.vx *= 0.992;         // drag
    p.vy *= 0.992;
    p.x += p.vx;
    p.y += p.vy;
    p.life -= 1;

    // fade
    const alpha = Math.max(p.life / p.maxLife, 0);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
    ctx.fill();

    if (p.life <= 0 || p.y > h + 20) fxParticles.splice(i, 1);
  }

  ctx.globalAlpha = 1;
}

window.addEventListener("resize", () => {
  if (!fxRunning) return;
  // re-init the context scaling
  fxCtx = fxCanvas.getContext("2d");
  fxResizeCanvas();
});



function showWinnersModal(names) {
    if (!names || names.length === 0) return;
    winnerListEl.innerHTML = "";
    const unique = Array.from(new Set(names)); // de-dup if same user hits multiple bingos
    unique.forEach(n => {
        const div = document.createElement("span");
        div.className = "winner-name";
        div.textContent = n;
        winnerListEl.appendChild(div);
    });
    winnerModalEl.classList.remove("hidden");
    winnerModalEl.setAttribute("aria-hidden", "false");
}

function hideWinnersModal() {
    winnerModalEl.classList.add("hidden");
    winnerModalEl.setAttribute("aria-hidden", "true");
    winnerListEl.innerHTML = "";
}

function statusLine() {
  const calledCount = called?.length || 0;
  return roundActive
    ? `Numbers dropping every 10s. Called: ${calledCount} | Players: ${playerCount}`
    : `Waiting for next round... Called: ${calledCount} | Players: ${playerCount}`;
}

function renderLeaderboard(items) {
  leaderboardEl.innerHTML = "";
  items.forEach(({ name, wins }) => {
    const li = document.createElement("li");
    const left = document.createElement("span");
    left.className = "name";
    left.textContent = name;
    const right = document.createElement("span");
    right.className = "wins";
    right.textContent = `${wins} win${wins === 1 ? "" : "s"}`;
    li.appendChild(left);
    li.appendChild(right);
    leaderboardEl.appendChild(li);
  });
}

closeModalBtn.addEventListener("click", hideWinnersModal);
// allow tap outside to close (optional)
winnerModalEl.addEventListener("click", (e) => {
    if (e.target === winnerModalEl || e.target.classList.contains("modal-backdrop")) {
        hideWinnersModal();
    }
});


// UI Renders
function renderBoard() {
    boardEl.innerHTML = "";
    if (!card) return;

    for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 5; c++) {
            const v = card[r][c];
            const cell = document.createElement("div");
            cell.className = "cell";
            if (v === 0) {
                cell.textContent = "FREE";
                cell.classList.add("free", "marked");
            } else {
                cell.textContent = String(v);
            }

            // No highlighting for called numbers
            if (marks ?.[r] ?.[c]) cell.classList.add("marked");

            // Click logic: only when number is called and round is active
            if (v !== 0) {
                if (called.includes(v) && roundActive) {
                    cell.addEventListener("click", () => sendToggle(r, c));
                } else {
                    cell.classList.add("disabled");
                }
            }

            boardEl.appendChild(cell);
        }
    }
}

function refreshCellStates() {
    const cells = boardEl.querySelectorAll(".cell");
    let i = 0;
    for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 5; c++) {
            const el = cells[i++];
            const v = card[r][c];
            el.classList.remove("disabled");
            if (v !== 0) {
                if (called.includes(v) && roundActive) {
                    el.onclick = () => sendToggle(r, c);
                } else {
                    el.classList.add("disabled");
                    el.onclick = null;
                }
            }
        }
    }
}

function renderCalled() {
    calledEl.innerHTML = "";
    for (const n of called) {
        const b = document.createElement("div");
        b.className = "badge";
        b.textContent = String(n);
        calledEl.appendChild(b);
    }
}

// Actions
function setName(name) {
    if (ws ?.readyState === 1) {
        ws.send(JSON.stringify({ type: "set_name", name: name.trim().slice(0, 32) }));
    }
}

function sendToggle(r, c) {
    if (ws ?.readyState !== 1) return;
    ws.send(JSON.stringify({ type: "toggle", r, c }));
}

// Buttons
setNameBtn.addEventListener("click", () => {
    setName(nameInput.value || "");
    saveState();

});
newCardBtn.addEventListener("click", () => {
    if (ws ?.readyState === 1) ws.send(JSON.stringify({ type: "new_card" }));
});

// Go
connect();
