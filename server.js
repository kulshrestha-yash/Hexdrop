/* =========================================================================
   HexDrop — authoritative real-time multiplayer server
   -------------------------------------------------------------------------
   - Node.js + Express + Socket.io
   - Single fixed 20 Hz tick loop (all physics / tile drops live here)
   - Rooms identified by a 4-letter code; Quick Play joins live public rooms
   - 2-8 players on a shared hex grid; tiles flash then drop 0.6s after stepped on
   - Last player standing wins; instant 3s countdown between rounds
   ========================================================================= */

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
app.get('/healthz', (req, res) => res.status(200).send('ok'));
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

/* ----------------------------- Configuration ---------------------------- */
const CONFIG = {
  PORT: process.env.PORT || 3000,
  TICK_MS: 50,                 // 20 Hz authoritative tick
  INTERP_DELAY: 90,            // client-side interpolation delay (ms)

  TILE_SIZE: 34,               // hex radius in world px
  ARENA_RADIUS: 6,             // hex rings (=> 127 tiles)
  TILE_DROP_DELAY: 600,        // ms a tile flashes before it drops

  WALK_SPEED: 172,             // px / s
  DASH_SPEED: 560,             // px / s
  DASH_TIME: 380,              // ms airborne dash duration
  DASH_COOLDOWN: 3000,         // ms between dashes
  PLAYER_RADIUS: 13,

  ORB_RADIUS: 17,              // power-up pickup radius
  POWERUP_INTERVAL: 9000,      // ms between power-up spawns
  OVERDRIVE: 2000,             // ms of bonus speed after grabbing power-up

  ROUND_MIN: 35000,
  ROUND_MAX: 55000,
  COUNTDOWN: 3000,
  ROUND_END: 3000,
  LOBBY_AUTO: 3500             // auto-start the round this long after 2+ players
};

const SQRT3 = Math.sqrt(3);

const PLAYER_COLORS = ['#ff5d8f', '#5ce1e6', '#ffd166', '#9b5de5', '#00bbf9', '#fee440', '#f15bb5', '#06d6a0'];

/* ------------------------------ Hex math --------------------------------- */
function axialToPixel(q, r, size) {
  return {
    x: size * 1.5 * q,
    y: size * SQRT3 * (r + q / 2)
  };
}

function axialRound(q, r) {
  let x = q, z = r, y = -x - z;
  let rx = Math.round(x), ry = Math.round(y), rz = Math.round(z);
  const dx = Math.abs(rx - x), dy = Math.abs(ry - y), dz = Math.abs(rz - z);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (dy > dz) ry = -rx - rz;
  else rz = -rx - ry;
  return { q: rx, r: rz };
}

function pixelToAxial(x, y, size) {
  const q = (2 / 3 * x) / size;
  const r = (y / (size * SQRT3)) - q / 2;
  return axialRound(q, r);
}

function genTiles(radius, size) {
  const tiles = [];
  let id = 0;
  for (let q = -radius; q <= radius; q++) {
    for (let r = -radius; r <= radius; r++) {
      if (Math.abs(q + r) <= radius) {
        const p = axialToPixel(q, r, size);
        tiles.push({ id: id++, q, r, x: p.x, y: p.y, state: 0, triggeredAt: 0, triggeredBy: null });
      }
    }
  }
  return tiles;
}

function randomCode() {
  let c = '';
  for (let i = 0; i < 4; i++) c += String.fromCharCode(65 + Math.floor(Math.random() * 26));
  return c;
}

/* ------------------------------- Entities -------------------------------- */
function makePlayer(id, name, color) {
  return {
    id, name, color,
    x: 0, y: 0,
    angle: 0,
    alive: true,
    input: { up: false, down: false, left: false, right: false },
    dashUntil: 0,
    dashCooldownUntil: 0,
    overdriveUntil: 0,
    splashReady: false,
    dashDir: { x: 1, y: 0 },
    score: { wins: 0, eliminations: 0 }
  };
}

/* --------------------------------- Room ---------------------------------- */
class Room {
  constructor(code, isPublic) {
    this.code = code;
    this.isPublic = isPublic;
    this.players = new Map();            // id -> player
    this.tiles = genTiles(CONFIG.ARENA_RADIUS, CONFIG.TILE_SIZE);
    this.tileMap = new Map();
    for (const t of this.tiles) this.tileMap.set(t.q + ',' + t.r, t);

    this.state = 'lobby';                // lobby | countdown | playing | roundEnd
    this.stateUntil = 0;
    this.roundStartAt = 0;
    this.roundDuration = 0;
    this.lobbyStartAt = 0;
    this.orb = null;                     // {x, y}
    this.nextOrbAt = 0;
    this.lastEliminatedId = null;
    this.winnerId = null;
    this.winnerName = null;
    this.hostId = null;
    this.createdAt = Date.now();
    this.events = [];

    this.spawnPoints = this.computeSpawnPoints();
  }

  computeSpawnPoints() {
    const pts = [];
    const n = 8;
    const ring = (CONFIG.ARENA_RADIUS - 1) * CONFIG.TILE_SIZE * 1.5;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.PI / n;
      const x = Math.cos(a) * ring, y = Math.sin(a) * ring;
      const t = this.nearestTile(x, y);
      pts.push({ x: t.x, y: t.y });
    }
    return pts;
  }

  nearestTile(x, y) {
    let best = this.tiles[0], bd = Infinity;
    for (const t of this.tiles) {
      const d = (t.x - x) ** 2 + (t.y - y) ** 2;
      if (d < bd) { bd = d; best = t; }
    }
    return best;
  }

  tileAt(x, y) {
    const { q, r } = pixelToAxial(x, y, CONFIG.TILE_SIZE);
    return this.tileMap.get(q + ',' + r) || null;
  }

  uniqueName(name) {
    const base = (name || 'Player').trim().slice(0, 14) || 'Player';
    const taken = new Set([...this.players.values()].map(p => p.name));
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(base + ' #' + i)) i++;
    return base + ' #' + i;
  }

  addPlayer(id, name, color) {
    name = this.uniqueName(name);
    if (!color) color = PLAYER_COLORS[0];
    const p = makePlayer(id, name, color);
    this.players.set(id, p);
    if (!this.hostId) this.hostId = id;
    this.placeAtSpawn(p);
    if (this.state === 'playing') p.alive = false; // join as spectator mid-round
    return p;
  }

  placeAtSpawn(p) {
    const idx = (this.players.size - 1) % this.spawnPoints.length;
    const sp = this.spawnPoints[idx];
    p.x = sp.x; p.y = sp.y;
    p.angle = Math.atan2(-sp.y, -sp.x); // face arena centre
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (p) this.players.delete(id);
    if (this.hostId === id) {
      this.hostId = this.players.size ? [...this.players.keys()][0] : null;
    }
    if (this.players.size === 0) rooms.delete(this.code);
  }

  /* ----------------------------- Tick logic ---------------------------- */
  update(now) {
    this.events = [];
    if (this.state === 'lobby') this.updateLobby(now);
    else if (this.state === 'countdown') {
      if (now >= this.stateUntil) this.startPlaying(now);
    } else if (this.state === 'playing') {
      this.updatePlaying(now);
    } else if (this.state === 'roundEnd') {
      if (now >= this.stateUntil) this.startCountdown(now);
    }
  }

  updateLobby(now) {
    if (this.players.size >= 2) {
      if (!this.lobbyStartAt) this.lobbyStartAt = now;
      if (now - this.lobbyStartAt >= CONFIG.LOBBY_AUTO) this.startCountdown(now);
    } else {
      this.lobbyStartAt = 0;
    }
  }

  startCountdown(now) {
    this.state = 'countdown';
    this.stateUntil = now + CONFIG.COUNTDOWN;
    this.resetRound();
  }

  resetRound() {
    for (const t of this.tiles) { t.state = 0; t.triggeredAt = 0; t.triggeredBy = null; }
    this.orb = null;
    this.nextOrbAt = Date.now() + CONFIG.POWERUP_INTERVAL;
    this.lastEliminatedId = null;
    this.winnerId = null;
    this.winnerName = null;
    let i = 0;
    for (const p of this.players.values()) {
      p.alive = true;
      p.dashUntil = 0; p.dashCooldownUntil = 0; p.overdriveUntil = 0; p.splashReady = false;
      const sp = this.spawnPoints[i % this.spawnPoints.length];
      p.x = sp.x; p.y = sp.y;
      p.angle = Math.atan2(-sp.y, -sp.x);
      p.input = { up: false, down: false, left: false, right: false };
      i++;
    }
  }

  startPlaying(now) {
    this.state = 'playing';
    this.roundStartAt = now;
    this.roundDuration = CONFIG.ROUND_MIN + Math.random() * (CONFIG.ROUND_MAX - CONFIG.ROUND_MIN);
  }

  updatePlaying(now) {
    for (const p of this.players.values()) if (p.alive) this.movePlayer(p, now);
    this.updateTiles(now);
    this.supportPass(now);
    this.updateOrb(now);

    if (now - this.roundStartAt > this.roundDuration) {
      this.endRound(now, this.pickTimeoutWinner());
      return;
    }
    const aliveCount = [...this.players.values()].filter(p => p.alive).length;
    if (aliveCount <= 1) this.endRound(now, this.pickLastAlive());
  }

  movePlayer(p, now) {
    let dx = 0, dy = 0;
    if (p.input.up) dy -= 1;
    if (p.input.down) dy += 1;
    if (p.input.left) dx -= 1;
    if (p.input.right) dx += 1;
    const len = Math.hypot(dx, dy);
    if (len > 0) { dx /= len; dy /= len; p.angle = Math.atan2(dy, dx); }

    const dashing = now < p.dashUntil;
    let speed;
    if (dashing) {
      dx = p.dashDir.x; dy = p.dashDir.y;
      speed = CONFIG.DASH_SPEED * (now < p.overdriveUntil ? 1.2 : 1);
    } else {
      speed = CONFIG.WALK_SPEED * (now < p.overdriveUntil ? 1.4 : 1);
    }
    const dt = CONFIG.TICK_MS / 1000;
    p.x += dx * speed * dt;
    p.y += dy * speed * dt;

    const t = this.tileAt(p.x, p.y);
    if (t && t.state === 0) {
      t.state = 1;
      t.triggeredAt = now;
      t.triggeredBy = p.id;
    }
  }

  updateTiles(now) {
    for (const t of this.tiles) {
      if (t.state === 1 && now - t.triggeredAt >= CONFIG.TILE_DROP_DELAY) {
        t.state = 2;
        this.events.push({ type: 'tileDrop', x: t.x, y: t.y });
      }
    }
  }

  supportPass(now) {
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      const dashing = now < p.dashUntil;
      if (dashing) continue; // airborne — safe over gaps
      const t = this.tileAt(p.x, p.y);
      const supported = t && t.state !== 2;
      if (!supported) this.eliminate(p, now);
    }
  }

  eliminate(p, now) {
    p.alive = false;
    this.lastEliminatedId = p.id;
    const t = this.tileAt(p.x, p.y);
    if (t && t.triggeredBy && t.triggeredBy !== p.id) {
      const killer = this.players.get(t.triggeredBy);
      if (killer) killer.score.eliminations++;
    }
    this.events.push({ type: 'fall', id: p.id, x: p.x, y: p.y, color: p.color, name: p.name });
  }

  endRound(now, winner) {
    this.state = 'roundEnd';
    this.stateUntil = now + CONFIG.ROUND_END;
    this.winnerId = winner ? winner.id : null;
    this.winnerName = winner ? winner.name : null;
    this.winnerColor = winner ? winner.color : null;
    if (winner) winner.score.wins++;
    this.events.push({
      type: 'roundEnd',
      winnerId: this.winnerId,
      winnerName: this.winnerName,
      color: this.winnerColor
    });
  }

  pickLastAlive() {
    const alive = [...this.players.values()].filter(p => p.alive);
    if (alive.length >= 1) return alive[0];
    return this.players.get(this.lastEliminatedId) || null;
  }

  pickTimeoutWinner() {
    const alive = [...this.players.values()].filter(p => p.alive);
    if (!alive.length) return this.players.get(this.lastEliminatedId) || null;
    alive.sort((a, b) => (b.score.wins * 10 + b.score.eliminations) - (a.score.wins * 10 + a.score.eliminations));
    return alive[0];
  }

  startDash(p, now, dir) {
    const len = Math.hypot(dir.x, dir.y) || 1;
    p.dashDir = { x: dir.x / len, y: dir.y / len };
    p.dashUntil = now + CONFIG.DASH_TIME;
    p.dashCooldownUntil = now + CONFIG.DASH_COOLDOWN;
    this.events.push({ type: 'dash', id: p.id, x: p.x, y: p.y, color: p.color });
  }

  requestDash(id, now) {
    const p = this.players.get(id);
    if (!p || !p.alive) return;
    if (now >= p.dashCooldownUntil) {
      this.startDash(p, now, { x: Math.cos(p.angle), y: Math.sin(p.angle) });
    }
  }

  requestSplash(id, now) {
    const p = this.players.get(id);
    if (!p || !p.alive || !p.splashReady || this.state !== 'playing') return;

    const fx = Math.cos(p.angle), fy = Math.sin(p.angle);
    const size = CONFIG.TILE_SIZE;
    const affected = [];
    for (const tile of this.tiles) {
      if (tile.state !== 0) continue;
      const tx = tile.x - p.x, ty = tile.y - p.y;
      const forward = tx * fx + ty * fy;
      const lateral = Math.abs(-tx * fy + ty * fx);
      if (forward >= size * 0.65 && forward <= size * 4.5 && lateral <= size * 1.8) {
        tile.state = 1;
        tile.triggeredAt = now;
        tile.triggeredBy = p.id;
        affected.push(tile);
      }
    }
    if (affected.length) {
      p.splashReady = false;
      this.events.push({
        type: 'splash',
        id: p.id,
        x: p.x + fx * size * 2.5,
        y: p.y + fy * size * 2.5,
        color: p.color
      });
    }
  }

  /* ----------------------------- Power-up ------------------------------ */
  updateOrb(now) {
    if (!this.orb && now >= this.nextOrbAt) {
      const solid = this.tiles.filter(t => t.state === 0);
      if (solid.length) {
        const t = solid[Math.floor(Math.random() * solid.length)];
        const type = Math.random() < 0.55 ? 'overdrive' : 'splash';
        this.orb = { x: t.x, y: t.y, type };
        this.events.push({ type: 'orbSpawn', x: t.x, y: t.y, power: type });
      }
    }
    if (this.orb) {
      for (const p of this.players.values()) {
        if (!p.alive) continue;
        if (Math.hypot(p.x - this.orb.x, p.y - this.orb.y) < CONFIG.ORB_RADIUS + CONFIG.PLAYER_RADIUS) {
          if (this.orb.type === 'splash') {
            p.splashReady = true;
          } else {
            p.dashCooldownUntil = now;
            p.overdriveUntil = now + CONFIG.OVERDRIVE;
          }
          this.events.push({
            type: 'orbCollect',
            id: p.id,
            x: this.orb.x,
            y: this.orb.y,
            color: p.color,
            power: this.orb.type
          });
          this.orb = null;
          this.nextOrbAt = now + CONFIG.POWERUP_INTERVAL;
          break;
        }
      }
    }
  }

  /* --------------------------- State payload --------------------------- */
  buildState(now) {
    const tiles = this.tiles.map(t => t.state).join('');
    const players = [...this.players.values()].map(p => {
      const dashCd = Math.max(0, (p.dashCooldownUntil - now) / CONFIG.DASH_COOLDOWN);
      return {
        id: p.id, name: p.name, color: p.color,
        x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10,
        angle: Math.round(p.angle * 100) / 100,
        alive: p.alive,
        dashing: now < p.dashUntil,
        overdrive: now < p.overdriveUntil,
        splashReady: p.splashReady,
        dashReady: now >= p.dashCooldownUntil,
        dashCdPct: Math.min(1, dashCd),
        wins: p.score.wins, elim: p.score.eliminations
      };
    });
    return {
      t: now,
      state: this.state,
      stateUntil: this.stateUntil,
      code: this.code,
      hostId: this.hostId,
      tiles,
      orb: this.orb ? { x: this.orb.x, y: this.orb.y, type: this.orb.type } : null,
      players,
      winnerId: this.winnerId,
      winnerName: this.winnerName,
      winnerColor: this.winnerColor || null,
      aliveCount: players.filter(p => p.alive).length,
      events: this.events
    };
  }
}

/* ----------------------------- Room manager ----------------------------- */
const rooms = new Map();

function createRoom(code, isPublic) {
  while (rooms.has(code)) code = randomCode();
  const room = new Room(code, isPublic);
  rooms.set(code, room);
  return room;
}

function joinRoom(socket, name, color, code, quick) {
  let room;
  if (quick) {
    room = [...rooms.values()].find(r => r.isPublic && r.players.size < 8 && r.state !== 'roundEnd');
    if (!room) room = createRoom(randomCode(), true);
  } else {
    code = (code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    if (!code || code.length < 4) code = randomCode();
    room = rooms.get(code) || createRoom(code, false);
  }
  const p = room.addPlayer(socket.id, name, color);
  socket.room = room;
  socket.join(room.code);
  socket.emit('joined', {
    id: socket.id,
    code: room.code,
    isHost: room.hostId === socket.id,
    arena: {
      radius: CONFIG.ARENA_RADIUS,
      size: CONFIG.TILE_SIZE,
      tiles: room.tiles.map(t => ({ q: t.q, r: t.r, x: t.x, y: t.y }))
    },
    config: {
      TILE_DROP_DELAY: CONFIG.TILE_DROP_DELAY,
      DASH_COOLDOWN: CONFIG.DASH_COOLDOWN,
      COUNTDOWN: CONFIG.COUNTDOWN,
      ROUND_END: CONFIG.ROUND_END,
      PLAYER_RADIUS: CONFIG.PLAYER_RADIUS,
      ORB_RADIUS: CONFIG.ORB_RADIUS
    }
  });
}

/* ------------------------------- Sockets -------------------------------- */
io.on('connection', (socket) => {
  socket.on('join', ({ name, color, code } = {}) => joinRoom(socket, name, color, code, false));
  socket.on('quickPlay', ({ name, color } = {}) => joinRoom(socket, name, color, null, true));

  socket.on('input', (inp) => {
    const room = socket.room; if (!room) return;
    const p = room.players.get(socket.id); if (!p) return;
    p.input = {
      up: !!(inp && inp.up), down: !!(inp && inp.down),
      left: !!(inp && inp.left), right: !!(inp && inp.right)
    };
  });

  socket.on('dash', () => {
    const room = socket.room; if (!room) return;
    room.requestDash(socket.id, Date.now());
  });

  socket.on('splash', () => {
    const room = socket.room; if (!room) return;
    room.requestSplash(socket.id, Date.now());
  });

  socket.on('start', () => {
    const room = socket.room; if (!room) return;
    if (socket.id === room.hostId && room.state === 'lobby' && room.players.size >= 2) {
      room.startCountdown(Date.now());
    }
  });

  socket.on('disconnect', () => {
    const room = socket.room; if (!room) return;
    room.removePlayer(socket.id);
  });
});

/* --------------------------- Main tick loop ----------------------------- */
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    room.update(now);
    io.to(room.code).emit('state', room.buildState(now));
  }
}, CONFIG.TICK_MS);

server.listen(CONFIG.PORT, '0.0.0.0', () => {
  console.log(`HexDrop server running at http://localhost:${CONFIG.PORT}`);
});
