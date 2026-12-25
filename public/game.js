/* =========================================================================
   HexDrop — client
   Vanilla Canvas + Socket.io. Authoritative state arrives at 20 Hz; we render
   at 60 FPS with interpolation, plus juicy particles, popups, screen shake and
   procedurally generated Web Audio sound effects.
   ========================================================================= */
(() => {
  'use strict';

  const socket = io();
  const $ = (id) => document.getElementById(id);

  const canvas = $('game');
  const ctx = canvas.getContext('2d');

  const PLAYER_COLORS = ['#ff5d8f', '#5ce1e6', '#ffd166', '#9b5de5', '#00bbf9', '#fee440', '#f15bb5', '#06d6a0'];

  // ---- session / state ----
  let me = { id: null, code: null, isHost: false };
  let arena = null;            // {radius, size, tiles:[{q,r,x,y}]}
  let tileCenters = [];        // per tile index -> {x,y}
  let cfg = {};                // server config
  let latest = null;           // latest state
  let prevTiles = '';          // previous tile-state string (for transitions)
  const flashStart = [];       // per tile: ms timestamp when it began flashing
  const snapBuffer = [];       // interpolation snapshots
  let serverOffset = 0;        // serverTime - clientTime
  let sawFirst = false;

  // ---- effects ----
  let particles = [];
  let popups = [];
  let shake = 0;

  // ---- input ----
  const keys = { up: false, down: false, left: false, right: false };
  let lastInputSent = '';

  // ---- audio ----
  let audioCtx = null;
  let muted = false;

  // ---- view transform ----
  let dpr = 1, cw = 0, ch = 0, scale = 1, ox = 0, oy = 0;

  /* ============================ Audio ============================ */
  function initAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  }
  function tone(freq, dur, type, vol, slideTo) {
    if (!audioCtx || muted) return;
    const t = audioCtx.currentTime;
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = type || 'sine';
    o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(1, slideTo), t + dur);
    g.gain.setValueAtTime(vol || 0.18, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(audioCtx.destination);
    o.start(t); o.stop(t + dur + 0.02);
  }
  const sfx = {
    pop:   () => tone(430, 0.12, 'triangle', 0.16, 170),
    whoosh:() => tone(240, 0.20, 'sawtooth', 0.10, 680),
    elim:  () => tone(320, 0.30, 'square', 0.14, 90),
    chime: () => [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => tone(f, 0.32, 'sine', 0.16), i * 95)),
    collect:() => tone(720, 0.18, 'sine', 0.18, 1280)
  };

  /* ============================ Landing ============================ */
  const colorsEl = $('colors');
  let chosenColor = PLAYER_COLORS[Math.floor(Math.random() * PLAYER_COLORS.length)];
  PLAYER_COLORS.forEach((c) => {
    const s = document.createElement('div');
    s.className = 'swatch' + (c === chosenColor ? ' sel' : '');
    s.style.background = c; s.style.color = c;
    s.onclick = () => {
      chosenColor = c;
      [...colorsEl.children].forEach((e) => e.classList.remove('sel'));
      s.classList.add('sel');
    };
    colorsEl.appendChild(s);
  });

  // prefill room code from URL (?room=XXXX)
  const urlCode = new URLSearchParams(location.search).get('room');
  if (urlCode) $('roomInput').value = urlCode.toUpperCase().slice(0, 4);

  function joinCommon(quick) {
    initAudio();
    const name = ($('nick').value || 'Player').trim().slice(0, 14) || 'Player';
    const color = chosenColor;
    if (quick) socket.emit('quickPlay', { name, color });
    else {
      const code = ($('roomInput').value || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      socket.emit('join', { name, color, code });
    }
  }
  $('joinBtn').onclick = () => joinCommon(false);
  $('quickBtn').onclick = () => joinCommon(true);
  $('roomInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinCommon(false); });
  $('nick').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinCommon(true); });

  $('copyBtn').onclick = () => {
    const link = `${location.origin}/?room=${me.code}`;
    const done = () => {
      const b = $('copyBtn'); b.textContent = '✓ Copied'; b.classList.add('ok');
      setTimeout(() => { b.textContent = '⧉ Copy'; b.classList.remove('ok'); }, 1400);
    };
    if (navigator.clipboard) navigator.clipboard.writeText(link).then(done, done);
    else done();
  };

  $('muteBtn').onclick = () => {
    muted = !muted;
    $('muteBtn').textContent = muted ? '🔇' : '🔊';
  };

  $('startBtn').onclick = () => socket.emit('start');

  /* ============================ Socket ============================ */
  socket.on('joined', (data) => {
    me.id = data.id;
    me.code = data.code;
    me.isHost = data.isHost;
    arena = data.arena;
    cfg = data.config || {};
    tileCenters = arena.tiles.map((t) => ({ x: t.x, y: t.y }));
    computeTransform();
    $('roomCode').textContent = data.code;
    $('landing').classList.add('hidden');
    $('hud').classList.remove('hidden');
    if ('ontouchstart' in window) {
      $('joystick').classList.remove('hidden');
      $('dashBtn').classList.remove('hidden');
    }
  });

  socket.on('state', (st) => {
    if (!arena) return;
    const now = Date.now();
    if (!sawFirst) { serverOffset = st.t - now; sawFirst = true; }
    else serverOffset = serverOffset * 0.9 + (st.t - now) * 0.1;

    // tile state transitions -> effects
    if (prevTiles && prevTiles.length === st.tiles.length) {
      for (let i = 0; i < st.tiles.length; i++) {
        const cur = st.tiles[i], prev = prevTiles[i];
        if (cur === '1' && prev !== '1') flashStart[i] = now;
        else if (cur === '2' && prev !== '2') {
          const c = tileCenters[i];
          if (c) { dropBurst(c.x, c.y); sfx.pop(); }
        } else if (cur === '0' && prev !== '0') {
          flashStart[i] = 0;
        }
      }
    } else {
      for (let i = 0; i < st.tiles.length; i++) flashStart[i] = cur0(st.tiles[i]) ? 0 : flashStart[i];
    }
    prevTiles = st.tiles;

    // snapshot for interpolation
    snapBuffer.push({
      t: st.t,
      players: st.players.map((p) => ({ id: p.id, x: p.x, y: p.y, angle: p.angle, dashing: p.dashing, alive: p.alive }))
    });
    if (snapBuffer.length > 14) snapBuffer.shift();

    // events
    if (st.events) for (const ev of st.events) handleEvent(ev);

    latest = st;
    updateHUD(st);
  });

  function cur0(ch) { return ch === '0'; }

  function handleEvent(ev) {
    if (ev.type === 'fall') {
      fallBurst(ev.x, ev.y, ev.color);
      popups.push({ text: ev.id === me.id ? 'BOOP!' : (ev.name + ' OUT'), x: ev.x, y: ev.y, life: 1100, color: ev.color });
      shake = Math.max(shake, ev.id === me.id ? 12 : 6);
      sfx.elim();
    } else if (ev.type === 'dash') {
      dashTrail(ev.x, ev.y, ev.color);
      if (ev.id === me.id) sfx.whoosh();
    } else if (ev.type === 'orbCollect') {
      collectBurst(ev.x, ev.y, ev.color);
      popups.push({
        text: ev.power === 'splash' ? 'SPLASH CHARGED' : 'OVERDRIVE',
        x: ev.x, y: ev.y, life: 1200, color: ev.power === 'splash' ? '#b69cff' : '#7cf0c9'
      });
      if (ev.id === me.id) sfx.collect();
    } else if (ev.type === 'splash') {
      splashBurst(ev.x, ev.y, ev.color);
      popups.push({ text: 'TILE SPLASH', x: ev.x, y: ev.y, life: 1000, color: '#c4b5fd' });
      shake = Math.max(shake, 4);
    } else if (ev.type === 'roundEnd') {
      sfx.chime();
      if (ev.winnerId) {
        const w = latest && latest.players.find((p) => p.id === ev.winnerId);
        if (w) confetti(w.x, w.y, ev.color || w.color);
      }
    }
  }

  /* ============================ HUD ============================ */
  let bannerTimer = 0;
  function updateHUD(st) {
    // leaderboard
    const sorted = [...st.players].sort((a, b) =>
      (b.wins * 10 + b.elim) - (a.wins * 10 + a.elim));
    let html = '<h3>Leaderboard</h3>';
    sorted.forEach((p, i) => {
      const dead = !p.alive && st.state === 'playing';
      html += `<div class="lrow ${dead ? 'dead' : ''}">
        <span class="dot" style="background:${p.color};color:${p.color}"></span>
        <span class="lname">${i === 0 ? '<span class="crown">👑</span> ' : ''}${escapeHtml(p.name)}</span>
        <span class="lscore">${p.wins}W · ${p.elim}K</span>
      </div>`;
    });
    $('leaderboard').innerHTML = html;

    // status line
    let status = '';
    if (st.state === 'lobby') status = st.players.length < 2 ? 'Waiting for players…' : 'Ready!';
    else if (st.state === 'countdown') status = `Round starts in ${Math.ceil((st.stateUntil - st.t) / 1000)}…`;
    else if (st.state === 'playing') status = `${st.aliveCount} alive`;
    else if (st.state === 'roundEnd') status = 'Round over';
    $('status').textContent = status;

    // start button (host, lobby only)
    if (st.state === 'lobby' && me.id === st.hostId && st.players.length >= 2) {
      $('startBtn').classList.remove('hidden');
    } else {
      $('startBtn').classList.add('hidden');
    }

    // dash meter (for me)
    const meP = st.players.find((p) => p.id === me.id);
    const meter = $('dashMeter');
    if (meP) {
      const pct = meP.dashReady ? 1 : (1 - meP.dashCdPct);
      $('dashFill').style.transform = `scaleX(${pct})`;
      meter.classList.toggle('ready', !!meP.dashReady);
      $('dashFill').style.opacity = meP.overdrive ? '0.6' : '1';
      $('splashMeter').classList.toggle('ready', !!meP.splashReady);
      $('splashBtn').classList.toggle('ready', !!meP.splashReady);
    }

    // banner
    const banner = $('banner');
    if (st.state === 'roundEnd' && st.winnerName) {
      banner.classList.remove('hidden');
      banner.innerHTML = `<div class="win" style="color:${st.winnerColor || '#fff'}">${escapeHtml(st.winnerName)} wins!</div>
        <div class="sub">Next round in ${Math.ceil((st.stateUntil - st.t) / 1000)}…</div>`;
      bannerTimer = performance.now();
    } else if (performance.now() - bannerTimer > 2600) {
      banner.classList.add('hidden');
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /* ============================ Input ============================ */
  function sendInput() {
    const s = JSON.stringify(keys);
    if (s !== lastInputSent) { lastInputSent = s; socket.emit('input', keys); }
  }
  window.addEventListener('keydown', (e) => {
    let used = true;
    switch (e.key.toLowerCase()) {
      case 'w': case 'arrowup': keys.up = true; break;
      case 's': case 'arrowdown': keys.down = true; break;
      case 'a': case 'arrowleft': keys.left = true; break;
      case 'd': case 'arrowright': keys.right = true; break;
      case ' ': case 'spacebar': socket.emit('dash'); break;
      case 'e': socket.emit('splash'); break;
      default: used = false;
    }
    if (used) { e.preventDefault(); sendInput(); }
  });
  window.addEventListener('keyup', (e) => {
    let used = true;
    switch (e.key.toLowerCase()) {
      case 'w': case 'arrowup': keys.up = false; break;
      case 's': case 'arrowdown': keys.down = false; break;
      case 'a': case 'arrowleft': keys.left = false; break;
      case 'd': case 'arrowright': keys.right = false; break;
      default: used = false;
    }
    if (used) { e.preventDefault(); sendInput(); }
  });
  // periodic input heartbeat (covers any missed keyup)
  setInterval(sendInput, 200);

  /* ---- mobile joystick ---- */
  const joy = $('joystick'), stick = $('stick');
  let joyId = null;
  function joyMove(e) {
    const t = e.touches ? e.touches[0] : e;
    const r = joy.getBoundingClientRect();
    let dx = t.clientX - (r.left + r.width / 2);
    let dy = t.clientY - (r.top + r.height / 2);
    const max = r.width / 2;
    const d = Math.hypot(dx, dy);
    if (d > max) { dx = dx / d * max; dy = dy / d * max; }
    stick.style.transform = `translate(${dx}px, ${dy}px)`;
    const ax = dx / max, ay = dy / max;
    keys.left = ax < -0.35; keys.right = ax > 0.35;
    keys.up = ay < -0.35; keys.down = ay > 0.35;
    sendInput();
  }
  function joyEnd() {
    joyId = null; stick.style.transform = 'translate(0,0)';
    keys.up = keys.down = keys.left = keys.right = false; sendInput();
  }
  joy.addEventListener('touchstart', (e) => { e.preventDefault(); joyId = e.changedTouches[0].identifier; joyMove(e); }, { passive: false });
  joy.addEventListener('touchmove', (e) => { e.preventDefault(); for (const t of e.changedTouches) if (t.identifier === joyId) joyMove({ touches: [t] }); }, { passive: false });
  joy.addEventListener('touchend', (e) => { e.preventDefault(); joyEnd(); }, { passive: false });
  joy.addEventListener('touchcancel', joyEnd);

  $('dashBtn').addEventListener('touchstart', (e) => { e.preventDefault(); socket.emit('dash'); }, { passive: false });
  $('splashBtn').addEventListener('touchstart', (e) => { e.preventDefault(); socket.emit('splash'); }, { passive: false });

  /* ============================ Particles ============================ */
  function spawn(x, y, n, color, spread, life, grav) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = spread * (0.3 + Math.random() * 0.7);
      particles.push({
        x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: life * (0.6 + Math.random() * 0.4), max: life, color,
        r: 2 + Math.random() * 3, grav: grav || 0
      });
    }
  }
  const dropBurst = (x, y) => spawn(x, y, 6, '#3b4d70', 90, 380, 0);
  const fallBurst = (x, y, c) => spawn(x, y, 22, c || '#fff', 190, 700, 240);
  const dashTrail = (x, y, c) => spawn(x, y, 10, c || '#fff', 120, 320, 0);
  const collectBurst = (x, y, c) => spawn(x, y, 18, c || '#5ce1e6', 200, 600, 0);
  const splashBurst = (x, y, c) => spawn(x, y, 28, c || '#b69cff', 240, 650, 0);
  const confetti = (x, y, c) => { spawn(x, y, 40, c || '#fff', 260, 1100, 200); spawn(x, y, 20, '#fff', 260, 1100, 200); };

  /* ============================ Transform ============================ */
  function computeTransform() {
    if (!arena) return;
    let maxX = 0, maxY = 0;
    for (const t of tileCenters) { maxX = Math.max(maxX, Math.abs(t.x)); maxY = Math.max(maxY, Math.abs(t.y)); }
    const halfW = maxX + arena.size;
    const halfH = maxY + arena.size * 0.9;
    const maxDim = Math.max(halfW, halfH);
    scale = Math.min(cw, ch) / (2 * maxDim * 1.16);
    ox = cw / 2; oy = ch / 2;
  }
  const W2SX = (x) => ox + x * scale;
  const W2SY = (y) => oy + y * scale;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    cw = window.innerWidth; ch = window.innerHeight;
    canvas.width = cw * dpr; canvas.height = ch * dpr;
    canvas.style.width = cw + 'px'; canvas.style.height = ch + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    computeTransform();
  }
  window.addEventListener('resize', resize);
  resize();

  /* ============================ Interpolation ============================ */
  function lerpAngle(a, b, t) {
    let d = b - a;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return a + d * t;
  }
  function interpolated(now) {
    const serverNow = now + serverOffset;
    const rt = serverNow - 90; // INTERP_DELAY
    const out = {};
    if (snapBuffer.length === 0) return out;
    let a = snapBuffer[0], b = snapBuffer[snapBuffer.length - 1];
    if (rt <= snapBuffer[0].t) { a = b = snapBuffer[0]; }
    else if (rt >= b.t) { a = b = snapBuffer[snapBuffer.length - 1]; }
    else {
      for (let i = 0; i < snapBuffer.length - 1; i++) {
        if (snapBuffer[i].t <= rt && snapBuffer[i + 1].t >= rt) { a = snapBuffer[i]; b = snapBuffer[i + 1]; break; }
      }
    }
    const span = (b.t - a.t) || 1;
    const t = Math.max(0, Math.min(1, (rt - a.t) / span));
    const seen = new Set();
    for (const p of b.players) {
      seen.add(p.id);
      const pa = a.players.find((q) => q.id === p.id) || p;
      out[p.id] = {
        x: pa.x + (p.x - pa.x) * t,
        y: pa.y + (p.y - pa.y) * t,
        angle: lerpAngle(pa.angle, p.angle, t),
        dashing: p.dashing,
        alive: p.alive
      };
    }
    return out;
  }

  /* ============================ Render ============================ */
  let lastFrame = performance.now();
  function frame() {
    const now = performance.now();
    const dt = Math.min(50, now - lastFrame); lastFrame = now;

    ctx.clearRect(0, 0, cw, ch);

    // screen shake
    let sx = 0, sy = 0;
    if (shake > 0.2) {
      sx = (Math.random() * 2 - 1) * shake;
      sy = (Math.random() * 2 - 1) * shake;
      shake *= Math.pow(0.001, dt / 1000); // fast decay
      if (shake < 0.2) shake = 0;
    }
    ctx.save();
    ctx.translate(sx, sy);

    if (arena && latest) {
      drawTiles(now);
      drawOrb(now);
      const interp = interpolated(Date.now());
      drawPlayers(interp);
    }

    updateParticles(dt);
    drawParticles();
    drawPopups(dt);

    ctx.restore();
    requestAnimationFrame(frame);
  }

  function hexPath(cx, cy, size) {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i;
      const px = cx + size * Math.cos(a);
      const py = cy + size * Math.sin(a);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function drawTiles(now) {
    const size = arena.size * scale;
    const drop = (cfg.TILE_DROP_DELAY || 600);
    for (let i = 0; i < tileCenters.length; i++) {
      const st = latest.tiles[i] | 0;
      if (st === 2) continue; // gone -> void
      const c = tileCenters[i];
      const cx = W2SX(c.x), cy = W2SY(c.y);
      if (st === 0) {
        hexPath(cx, cy, size * 0.97);
        const tile = ctx.createLinearGradient(cx, cy - size, cx, cy + size);
        tile.addColorStop(0, '#294365');
        tile.addColorStop(1, '#172844');
        ctx.fillStyle = tile;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(119,205,232,0.42)';
        ctx.stroke();
        hexPath(cx, cy - size * 0.07, size * 0.74);
        ctx.fillStyle = 'rgba(196,232,255,0.055)';
        ctx.fill();
      } else {
        // flashing -> crack + shake + warming color
        const prog = Math.min(1, (now - (flashStart[i] || now)) / drop);
        const j = prog * 3;
        const ox2 = (Math.random() * 2 - 1) * j;
        const oy2 = (Math.random() * 2 - 1) * j;
        hexPath(cx + ox2, cy + oy2, size * 0.97);
        const g = ctx.createLinearGradient(cx, cy - size, cx, cy + size);
        g.addColorStop(0, `rgba(${60 + prog * 180}, ${70 - prog * 30}, ${110 - prog * 60}, 1)`);
        g.addColorStop(1, `rgba(${40 + prog * 150}, ${50}, ${90 - prog * 40}, 1)`);
        ctx.fillStyle = g;
        ctx.fill();
        ctx.lineWidth = 2 + prog * 2;
        ctx.strokeStyle = `rgba(255,${120 - prog * 80},${80 - prog * 40},${0.5 + prog * 0.5})`;
        ctx.stroke();
        // cracks
        ctx.strokeStyle = `rgba(255,200,160,${0.3 + prog * 0.6})`;
        ctx.lineWidth = 1.2;
        for (let k = 0; k < 4; k++) {
          const a = (Math.PI / 2) * k + prog;
          ctx.beginPath();
          ctx.moveTo(cx + ox2, cy + oy2);
          ctx.lineTo(cx + ox2 + Math.cos(a) * size * 0.9 * prog, cy + oy2 + Math.sin(a) * size * 0.9 * prog);
          ctx.stroke();
        }
      }
    }
  }

  function drawOrb(now) {
    if (!latest.orb) return;
    const cx = W2SX(latest.orb.x), cy = W2SY(latest.orb.y);
    const pulse = 0.5 + 0.5 * Math.sin(now / 180);
    const r = (arena.size * 0.55) * scale * (0.9 + pulse * 0.25);
    const splash = latest.orb.type === 'splash';
    const color = splash ? '#b69cff' : '#5ce1e6';
    ctx.save();
    ctx.shadowColor = color; ctx.shadowBlur = 22 + pulse * 14;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, r * 1.42, 0, Math.PI * 2);
    ctx.strokeStyle = `${color}88`; ctx.lineWidth = Math.max(1, 2 * scale); ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, r * 0.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fill();
    ctx.restore();
  }

  function drawPlayers(interp) {
    const R = (cfg.PLAYER_RADIUS || 13) * scale;
    for (const p of latest.players) {
      const ip = interp[p.id];
      if (!ip || !ip.alive) continue;
      const x = W2SX(ip.x), y = W2SY(ip.y);
      const ang = ip.angle;

      // dash glow
      if (ip.dashing) {
        ctx.save();
        ctx.shadowColor = p.color; ctx.shadowBlur = 26;
        ctx.beginPath(); ctx.arc(x, y, R * 1.35, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.fill();
        ctx.restore();
      } else if (p.overdrive) {
        ctx.save();
        ctx.shadowColor = '#7cf0c9'; ctx.shadowBlur = 18;
        ctx.beginPath(); ctx.arc(x, y, R * 1.15, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(124,240,201,0.7)'; ctx.lineWidth = 2; ctx.stroke();
        ctx.restore();
      }

      // body
      ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2);
      ctx.fillStyle = p.color; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.stroke();

      // eyes looking toward movement
      const ex = Math.cos(ang), ey = Math.sin(ang);
      const eyeOff = R * 0.32, eyeR = R * 0.30, pupR = R * 0.15;
      const perpX = -ey, perpY = ex;
      for (const s of [-1, 1]) {
        const exx = x + ex * eyeOff * 0.6 + perpX * eyeOff * s;
        const eyy = y + ey * eyeOff * 0.6 + perpY * eyeOff * s;
        ctx.beginPath(); ctx.arc(exx, eyy, eyeR, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill();
        ctx.beginPath(); ctx.arc(exx + ex * pupR, eyy + ey * pupR, pupR, 0, Math.PI * 2);
        ctx.fillStyle = '#0b1426'; ctx.fill();
      }

      // nickname
      ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(226,232,240,0.9)';
      ctx.fillText(p.name, x, y - R - 6);
    }
  }

  function updateParticles(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) { particles.splice(i, 1); continue; }
      p.x += p.vx * dt / 1000;
      p.y += p.vy * dt / 1000;
      p.vy += p.grav * dt / 1000;
      p.vx *= 0.98; p.vy *= 0.98;
    }
  }
  function drawParticles() {
    for (const p of particles) {
      const a = Math.max(0, p.life / p.max);
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(W2SX(p.x), W2SY(p.y), p.r * scale * (0.6 + a * 0.4), 0, Math.PI * 2);
      ctx.fillStyle = p.color; ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  function drawPopups(dt) {
    for (let i = popups.length - 1; i >= 0; i--) {
      const p = popups[i];
      p.life -= dt;
      if (p.life <= 0) { popups.splice(i, 1); continue; }
      const a = Math.min(1, p.life / 400);
      const yOff = (1 - p.life / 1100) * 36;
      ctx.globalAlpha = a;
      ctx.font = '800 20px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,0.5)';
      ctx.strokeText(p.text, W2SX(p.x), W2SY(p.y) - yOff);
      ctx.fillStyle = p.color || '#fff';
      ctx.fillText(p.text, W2SX(p.x), W2SY(p.y) - yOff);
    }
    ctx.globalAlpha = 1;
  }

  requestAnimationFrame(frame);
})();
