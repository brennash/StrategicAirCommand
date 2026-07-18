(() => {
'use strict';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');

const WORLD_WIDTH = 9200;
const RUNWAY_END = 1500;
const CITY_START = 4300;
const CITY_END = WORLD_WIDTH - 900;
const GROUND_WORLD_Y = 0;
const GRAVITY = 0.30;
const LIFTOFF_SPEED = 4.6;
const MAX_SPEED = 9.5;
const MAX_ALTITUDE_ABOVE_GROUND = 3600;
const WORLD_MIN_Y = GROUND_WORLD_Y - MAX_ALTITUDE_ABOVE_GROUND;
const AA_MAX_ALTITUDE = 1100; // flak can't reach a plane above this
const RADAR_RANGE = 2200; // world units either side of the plane shown on the scope
const FEET_PER_UNIT = 15;
const START_LIVES = 3;
const START_FUEL = 100;
const FUEL_BURN_IDLE = 0.028;
const FUEL_BURN_THROTTLE = 0.075;
const BOMB_COOLDOWN = 220; // ms
const START_BOMBS = 80;
const STICK_SIZE = 20;
const STICK_INTERVAL = 90; // ms between each bomb in a pickled stick
const STALL_SPEED = 2.4; // below this, insufficient lift -- the plane starts to drop
const TURN_RATE = 0.014; // rad per dt-unit (~60fps frame) at reference speed -- a full loop takes several seconds
const TURN_REF_SPEED = MAX_SPEED * 0.4;
const LOOP_ENTER_HOLD_MS = 2200; // how long climb/dive must be pinned at max rate before it commits to a full loop

let dpr = Math.min(window.devicePixelRatio || 1, 2);
let W = 0, H = 0;

function resize() {
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.floor(W * dpr);
  canvas.height = Math.floor(H * dpr);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

// ---------------------------------------------------------------------------
// Utils
// ---------------------------------------------------------------------------

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
function rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgba(hex, a) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// ---------------------------------------------------------------------------
// Palette (Defender-inspired: black void, glowing vector line-art)
// ---------------------------------------------------------------------------

const COL_VOID = '#020306';
const COL_TERRAIN = '#39ff6a';
const COL_BUILDING = '#33d17a';
const COL_HV_BUILDING = '#ffd23f';
const COL_AA = '#ff3b3b';
const COL_PLANE = '#8fe9ff';
const COL_PLANE_GLASS = '#eaffff';
const COL_BOMB = '#fff4c2';
const COL_HUD = '#39ff6a';
const COL_HUD_DIM = 'rgba(57, 255, 106, 0.35)';
const COL_WARN = '#ff5a3c';

// ---------------------------------------------------------------------------
// Audio (synthesized, no assets)
// ---------------------------------------------------------------------------

const Audio_ = (() => {
  let actx = null;
  let engineOsc = null, engineGain = null, engineFilter = null;
  let noiseBuffer = null;

  function ensure() {
    if (actx) return;
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const len = actx.sampleRate * 1.0;
    noiseBuffer = actx.createBuffer(1, len, actx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  }

  function tone(freq, dur, type = 'square', vol = 0.15, freqEnd = null) {
    if (!actx) return;
    const osc = actx.createOscillator();
    const gain = actx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, actx.currentTime);
    if (freqEnd !== null) osc.frequency.linearRampToValueAtTime(freqEnd, actx.currentTime + dur);
    gain.gain.setValueAtTime(vol, actx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + dur);
    osc.connect(gain).connect(actx.destination);
    osc.start();
    osc.stop(actx.currentTime + dur + 0.02);
  }

  function noiseBurst(dur, vol = 0.4, lowpass = 900) {
    if (!actx) return;
    const src = actx.createBufferSource();
    src.buffer = noiseBuffer;
    const filter = actx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(lowpass, actx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(60, actx.currentTime + dur);
    const gain = actx.createGain();
    gain.gain.setValueAtTime(vol, actx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + dur);
    src.connect(filter).connect(gain).connect(actx.destination);
    src.start();
    src.stop(actx.currentTime + dur + 0.02);
  }

  return {
    unlock() {
      ensure();
      if (actx.state === 'suspended') actx.resume();
    },
    startEngine() {
      ensure();
      if (engineOsc) return;
      engineOsc = actx.createOscillator();
      engineOsc.type = 'sawtooth';
      engineFilter = actx.createBiquadFilter();
      engineFilter.type = 'lowpass';
      engineFilter.frequency.value = 500;
      engineGain = actx.createGain();
      engineGain.gain.value = 0.0;
      engineOsc.connect(engineFilter).connect(engineGain).connect(actx.destination);
      engineOsc.start();
    },
    updateEngine(throttle01, speed01) {
      if (!engineOsc) return;
      const freq = 55 + speed01 * 70;
      engineOsc.frequency.setTargetAtTime(freq, actx.currentTime, 0.08);
      engineGain.gain.setTargetAtTime(0.025 + throttle01 * 0.06, actx.currentTime, 0.15);
      engineFilter.frequency.setTargetAtTime(280 + speed01 * 420, actx.currentTime, 0.2);
    },
    stopEngine() {
      if (!engineOsc) return;
      try { engineGain.gain.setTargetAtTime(0, actx.currentTime, 0.1); engineOsc.stop(actx.currentTime + 0.5); } catch (e) {}
      engineOsc = null; engineGain = null; engineFilter = null;
    },
    bombDrop() { tone(340, 0.16, 'square', 0.07, 120); },
    bombHit() { noiseBurst(0.45, 0.35, 1400); tone(90, 0.25, 'triangle', 0.12, 40); },
    bombMiss() { noiseBurst(0.25, 0.18, 500); },
    liftoff() { tone(220, 0.14, 'square', 0.1, 440); },
    turn() { tone(600, 0.18, 'sine', 0.08, 260); noiseBurst(0.15, 0.12, 2000); },
    stall() { tone(160, 0.35, 'sawtooth', 0.1, 70); },
    hit() { tone(880, 0.09, 'square', 0.12, 220); },
    crash() { noiseBurst(0.7, 0.5, 700); tone(80, 0.6, 'sawtooth', 0.14, 30); },
    complete() {
      [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => tone(f, 0.28, 'square', 0.1), i * 130));
    },
    fail() {
      [300, 260, 200, 140].forEach((f, i) => setTimeout(() => tone(f, 0.3, 'sawtooth', 0.1), i * 150));
    },
  };
})();

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

const keys = new Set();
const isTouch = matchMedia('(pointer: coarse)').matches;
if (isTouch) document.getElementById('touch-controls').classList.remove('hidden');

window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  keys.add(k);
  if (k === ' ') { e.preventDefault(); attemptDropBomb(); }
  if (k === 'b') attemptDropStick();
  if (k === 'p') togglePause();
  if (k === 'enter') handleEnterKey();
});
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));

function bindHold(id, key) {
  const el = document.getElementById(id);
  const on = (e) => { e.preventDefault(); keys.add(key); };
  const off = (e) => { e.preventDefault(); keys.delete(key); };
  el.addEventListener('touchstart', on, { passive: false });
  el.addEventListener('touchend', off, { passive: false });
  el.addEventListener('touchcancel', off, { passive: false });
  el.addEventListener('mousedown', on);
  el.addEventListener('mouseup', off);
  el.addEventListener('mouseleave', off);
}
bindHold('t-climb', 'arrowup');
bindHold('t-dive', 'arrowdown');
bindHold('t-throttle-up', 'arrowright');
bindHold('t-throttle-down', 'arrowleft');
document.getElementById('t-bomb').addEventListener('touchstart', (e) => { e.preventDefault(); attemptDropBomb(); }, { passive: false });
document.getElementById('t-bomb').addEventListener('mousedown', () => attemptDropBomb());
document.getElementById('t-stick').addEventListener('touchstart', (e) => { e.preventDefault(); attemptDropStick(); }, { passive: false });
document.getElementById('t-stick').addEventListener('mousedown', () => attemptDropStick());

function handleEnterKey() {
  if (state === 'menu') startGame();
  else if (state === 'gameover' || state === 'complete') resetGame();
}

// ---------------------------------------------------------------------------
// Game state
// ---------------------------------------------------------------------------

let state = 'menu'; // menu | takeoff | flying | paused | gameover | complete
let prevState = 'takeoff';
let cameraX = 0;
let cameraY = 0;
let shake = 0;
let elapsedMs = 0;
let radarHintShown = false;

let plane, bombs, explosions, particles, projectiles, buildings, aaGuns, stars, hills, trees;
let score = 0, bombsDropped = 0, bombsHit = 0, lives = START_LIVES, fuel = START_FUEL;
let invulnMs = 0;
let toasts = [];

function newPlane() {
  return {
    x: 90, y: GROUND_WORLD_Y, vx: 0, vy: 0, speed: 0, facing: 1, theta: 0,
    width: 54, height: 22,
    angle: 0,
    throttle: 0,
    flameFlicker: 0,
    loopMode: false,
    loopHoldMs: 0,
  };
}

function buildingColor(hv) {
  return hv ? COL_HV_BUILDING : COL_BUILDING;
}

function generateWorld() {
  buildings = [];
  aaGuns = [];
  stars = [];
  hills = [];
  trees = [];

  let x = CITY_START;
  while (x < CITY_END) {
    const w = rand(46, 108);
    const h = rand(70, 320);
    const gap = rand(18, 60);
    const isHV = Math.random() < 0.16;
    buildings.push({
      x, width: w, height: h, maxHp: isHV ? 240 : 110, hp: isHV ? 240 : 110,
      destroyed: false, highValue: isHV, color: buildingColor(isHV),
    });
    x += w + gap;
  }

  for (let gx = CITY_START + 250; gx < CITY_END - 200; gx += rand(650, 1000)) {
    aaGuns.push({ x: gx, width: 26, height: 20, hp: 36, maxHp: 36, destroyed: false, cooldown: rand(30, 90), angle: -Math.PI / 2 });
  }

  for (let i = 0; i < 160; i++) {
    stars.push({
      x: rand(-200, WORLD_WIDTH + 200),
      y: rand(-MAX_ALTITUDE_ABOVE_GROUND - 400, -40),
      r: rand(0.5, 1.8),
      speed: rand(0.05, 0.5),
      tw: rand(0, Math.PI * 2),
    });
  }

  for (let hx = 1500; hx < CITY_START; hx += rand(220, 380)) {
    hills.push({ x: hx, w: rand(260, 420), h: rand(60, 160), speed: 0.35 });
  }

  for (let tx = RUNWAY_END + 60; tx < CITY_START - 40; tx += rand(50, 140)) {
    if (Math.random() < 0.6) trees.push({ x: tx, size: rand(10, 22) });
  }
}

function totalTargets() {
  return buildings.length + aaGuns.length;
}
function destroyedTargets() {
  return buildings.filter(b => b.destroyed).length + aaGuns.filter(g => g.destroyed).length;
}

function resetGame() {
  plane = newPlane();
  bombs = []; explosions = []; particles = []; projectiles = []; toasts = [];
  score = 0; bombsDropped = 0; bombsHit = 0; lives = START_LIVES; fuel = START_FUEL;
  invulnMs = 0; cameraX = 0; cameraY = 0; shake = 0; elapsedMs = 0; radarHintShown = false;
  generateWorld();
  state = 'takeoff';
  setOverlay(null);
  Audio_.startEngine();
}

function startGame() {
  Audio_.unlock();
  resetGame();
}

function setOverlay(name) {
  ['overlay-start', 'overlay-pause', 'overlay-end'].forEach(id => {
    document.getElementById(id).classList.add('hidden');
  });
  if (name) document.getElementById(name).classList.remove('hidden');
}

function togglePause() {
  if (state === 'flying' || state === 'takeoff') {
    prevState = state;
    state = 'paused';
    setOverlay('overlay-pause');
  } else if (state === 'paused') {
    state = prevState;
    setOverlay(null);
  }
}

document.getElementById('btn-start').addEventListener('click', startGame);
document.getElementById('btn-resume').addEventListener('click', togglePause);
document.getElementById('btn-retry').addEventListener('click', resetGame);
canvas.addEventListener('touchstart', () => { if (state === 'menu') startGame(); }, { passive: true });

// ---------------------------------------------------------------------------
// Bomb / combat mechanics
// ---------------------------------------------------------------------------

let lastBombTime = -9999;
let stickRemaining = 0;
let stickTimer = 0;

function releaseBomb() {
  bombsDropped++;
  bombs.push({ x: plane.x, y: plane.y + 10, vx: plane.vx * 0.85 + rand(-0.3, 0.3), vy: plane.vy * 0.5 + 1 });
  Audio_.bombDrop();
}

function attemptDropBomb() {
  if (state !== 'flying') return;
  const remaining = START_BOMBS - bombsDropped - stickRemaining;
  if (remaining <= 0) return;
  const now = performance.now();
  if (now - lastBombTime < BOMB_COOLDOWN) return;
  lastBombTime = now;
  releaseBomb();
}

function attemptDropStick() {
  if (state !== 'flying') return;
  if (stickRemaining > 0) return;
  const remaining = START_BOMBS - bombsDropped;
  if (remaining <= 0) return;
  stickRemaining = Math.min(STICK_SIZE, remaining);
  stickTimer = 0;
}

function explode(x, y, radius, isFlak) {
  explosions.push({ x, y, r: 4, maxR: radius, life: 1 });
  const n = isFlak ? 8 : 14;
  for (let i = 0; i < n; i++) {
    const a = rand(0, Math.PI * 2);
    const sp = rand(1, 5.5);
    particles.push({
      x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 1.5,
      life: rand(0.4, 0.9), maxLife: 0.9,
      color: Math.random() < 0.5 ? '#ffb84d' : '#ff5a3c',
    });
  }
  shake = Math.max(shake, isFlak ? 4 : 9);
}

function damageBuilding(b, amount) {
  if (b.destroyed) return false;
  b.hp -= amount;
  if (b.hp <= 0) {
    b.destroyed = true;
    score += b.highValue ? 300 : 100;
    spawnScorePopup(b.highValue ? '+300' : '+100');
    return true;
  }
  return false;
}

function damageGun(g, amount) {
  if (g.destroyed) return false;
  g.hp -= amount;
  if (g.hp <= 0) {
    g.destroyed = true;
    score += 150;
    spawnScorePopup('+150');
    return true;
  }
  return false;
}

let scorePopups = [];
function spawnScorePopup(text) {
  scorePopups.push({ text, life: 1, offset: scorePopups.length });
}

function showToast(text) {
  toasts.push({ text, life: 1 });
}

function updateBombs(dt) {
  for (let i = bombs.length - 1; i >= 0; i--) {
    const bomb = bombs[i];
    bomb.vy += GRAVITY * 0.9 * dt;
    bomb.x += bomb.vx * dt;
    bomb.y += bomb.vy * dt;

    let impacted = false;
    let hitSomething = false;

    if (bomb.y >= GROUND_WORLD_Y) {
      impacted = true;
      for (const b of buildings) {
        if (b.destroyed) continue;
        if (Math.abs(bomb.x - (b.x + b.width / 2)) < 70) {
          damageBuilding(b, rand(90, 140));
          hitSomething = true;
        }
      }
      for (const g of aaGuns) {
        if (g.destroyed) continue;
        if (Math.abs(bomb.x - g.x) < 60) {
          damageGun(g, rand(80, 130));
          hitSomething = true;
        }
      }
    } else {
      for (const b of buildings) {
        if (b.destroyed) continue;
        const top = GROUND_WORLD_Y - b.height;
        if (rectsOverlap(bomb.x - 3, bomb.y - 3, 6, 6, b.x, top, b.width, b.height)) {
          impacted = true; hitSomething = true;
          damageBuilding(b, rand(90, 140));
          break;
        }
      }
      if (!impacted) {
        for (const g of aaGuns) {
          if (g.destroyed) continue;
          const top = GROUND_WORLD_Y - g.height;
          if (rectsOverlap(bomb.x - 3, bomb.y - 3, 6, 6, g.x - g.width / 2, top, g.width, g.height)) {
            impacted = true; hitSomething = true;
            damageGun(g, rand(80, 130));
            break;
          }
        }
      }
    }

    if (impacted) {
      explode(bomb.x, Math.min(bomb.y, GROUND_WORLD_Y), 60, false);
      if (hitSomething) { bombsHit++; Audio_.bombHit(); } else { Audio_.bombMiss(); }
      bombs.splice(i, 1);
    } else if (bomb.x < cameraX - 100 || bomb.x > cameraX + W + 100) {
      bombs.splice(i, 1);
    }
  }
}

function updateAAGuns(dt, dtMs) {
  const altitudeAboveGround = GROUND_WORLD_Y - plane.y;
  for (const g of aaGuns) {
    if (g.destroyed) continue;
    const dx = plane.x - g.x;
    const inRange = Math.abs(dx) < 620 && plane.x > g.x - 300 && altitudeAboveGround < AA_MAX_ALTITUDE;
    g.angle = Math.atan2(plane.y - (GROUND_WORLD_Y - g.height), dx || 1);
    if (!inRange) continue;
    g.cooldown -= dtMs / 16.6667;
    if (g.cooldown <= 0) {
      g.cooldown = rand(70, 130);
      const gx = g.x, gy = GROUND_WORLD_Y - g.height;
      const leadX = plane.x + plane.vx * 14;
      const leadY = plane.y + plane.vy * 14;
      const dirx = leadX - gx, diry = leadY - gy;
      const d = Math.hypot(dirx, diry) || 1;
      const spd = 5.4;
      projectiles.push({ x: gx, y: gy, vx: (dirx / d) * spd, vy: (diry / d) * spd });
    }
  }
}

function updateProjectiles(dt) {
  for (let i = projectiles.length - 1; i >= 0; i--) {
    const p = projectiles[i];
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    if (p.y >= GROUND_WORLD_Y || p.x < cameraX - 100 || p.x > cameraX + W + 100 || p.y < WORLD_MIN_Y - 200) {
      projectiles.splice(i, 1);
      continue;
    }
    if (invulnMs <= 0 && rectsOverlap(p.x - 3, p.y - 3, 6, 6, plane.x - plane.width / 2, plane.y - plane.height / 2, plane.width, plane.height)) {
      projectiles.splice(i, 1);
      hitPlane();
    }
  }
}

function hitPlane() {
  lives--;
  invulnMs = 1500;
  shake = Math.max(shake, 10);
  Audio_.hit();
  if (lives <= 0) crashPlane('SHOT DOWN');
}

function crashPlane(reason) {
  if (state === 'gameover') return;
  state = 'gameover';
  shake = 16;
  Audio_.crash();
  Audio_.stopEngine();
  Audio_.fail();
  showEnd(false, reason);
}

function completeMission() {
  if (state === 'complete') return;
  state = 'complete';
  Audio_.stopEngine();
  Audio_.complete();
  showEnd(true, 'You made it through enemy airspace.');
}

function showEnd(won, reasonText) {
  const total = totalTargets();
  const destroyed = destroyedTargets();
  const destroyedPct = total ? destroyed / total : 0;
  const accuracy = bombsDropped ? Math.round((bombsHit / bombsDropped) * 100) : 0;
  let rank = 'D';
  if (destroyedPct >= 0.9 && accuracy >= 65) rank = 'S';
  else if (destroyedPct >= 0.7) rank = 'A';
  else if (destroyedPct >= 0.5) rank = 'B';
  else if (destroyedPct >= 0.22) rank = 'C';

  document.getElementById('end-title').textContent = won ? 'MISSION COMPLETE' : 'MISSION FAILED';
  document.getElementById('end-reason').textContent = reasonText;
  document.getElementById('end-stats').innerHTML = `
    <div class="rank">RANK ${rank}</div>
    <div class="row"><span>Score</span><span>${score}</span></div>
    <div class="row"><span>Targets destroyed</span><span>${destroyed} / ${total}</span></div>
    <div class="row"><span>Bombing accuracy</span><span>${accuracy}%</span></div>
    <div class="row"><span>Time</span><span>${(elapsedMs / 1000).toFixed(1)}s</span></div>
  `;
  setOverlay('overlay-end');
}

// ---------------------------------------------------------------------------
// Plane update
// ---------------------------------------------------------------------------

let wasStalling = false;
let lastFacing = 1;

function updatePlane(dt) {
  const climbing = keys.has('arrowup') || keys.has('w');
  const diving = keys.has('arrowdown') || keys.has('s');
  const throttleUp = keys.has('arrowright') || keys.has('d');
  const throttleDown = keys.has('arrowleft') || keys.has('a');

  if (throttleUp) plane.throttle = clamp(plane.throttle + 0.02 * dt, 0, 1);
  else if (throttleDown) plane.throttle = clamp(plane.throttle - 0.02 * dt, 0, 1);

  const targetSpeed = plane.throttle * MAX_SPEED;
  plane.speed += (targetSpeed - plane.speed) * 0.03 * dt;

  if (state === 'takeoff') {
    plane.speed = clamp(plane.speed, 0, MAX_SPEED);
    plane.vx = plane.speed;
    plane.x += plane.vx * dt;
    plane.y = GROUND_WORLD_Y;
    plane.angle = lerp(plane.angle, 0, 0.1);
    if (plane.speed >= LIFTOFF_SPEED && climbing) {
      state = 'flying';
      plane.y = GROUND_WORLD_Y - 10;
      plane.vy = -2.2;
      Audio_.liftoff();
    }
    if (plane.x >= RUNWAY_END + 40 && plane.speed < LIFTOFF_SPEED) {
      // ran out of runway without enough speed -- gentle nudge, keep trying (no hard fail to keep it accessible)
      plane.speed = Math.max(plane.speed, LIFTOFF_SPEED * 0.4);
    }
  } else if (state === 'flying') {
    // Normal flight: climbing/diving bends vy within a bounded range, same
    // feel as ordinary altitude control (works fine for a long continuous
    // hold, e.g. climbing to a high cruise altitude).
    //
    // But holding climb or dive pinned at its max rate for a couple of
    // seconds straight commits to a full loop: control passes to a
    // continuous heading (theta) that keeps rotating through vertical and
    // out the other side flying the opposite way, momentarily inverted at
    // the top/bottom just like a real Immelmann/Split-S. Releasing early
    // relaxes back toward whichever level heading (original or reversed)
    // is closer, so you don't have to time the release precisely.
    if (!plane.loopMode) {
      if (climbing) {
        plane.vy -= 0.32 * dt;
        plane.speed -= 0.01 * dt;
      } else if (diving) {
        plane.vy += 0.30 * dt;
        plane.speed += 0.015 * dt;
      } else {
        plane.vy += (0 - plane.vy) * 0.04 * dt;
        plane.loopHoldMs = 0;
      }
      plane.vy = clamp(plane.vy, -6, 7);
      plane.speed = clamp(plane.speed, 0, MAX_SPEED);

      const pinned = (climbing && plane.vy <= -5.9) || (diving && plane.vy >= 6.9);
      plane.loopHoldMs = pinned ? plane.loopHoldMs + dt * 16.6667 : 0;

      const pitchComponent = clamp(plane.vy * 0.09, -0.5, 0.5);
      plane.angle = plane.facing >= 0 ? pitchComponent : (Math.PI - pitchComponent);

      if (plane.loopHoldMs >= LOOP_ENTER_HOLD_MS) {
        plane.loopMode = true;
        plane.loopHoldMs = 0;
        plane.theta = Math.atan2(Math.sin(-plane.angle), Math.cos(-plane.angle));
      }

      plane.vx = plane.speed * plane.facing;
    } else {
      const turnMul = clamp(plane.speed / TURN_REF_SPEED, 0.2, 1.3);
      if (climbing) {
        plane.theta += TURN_RATE * turnMul * dt;
        plane.speed -= 0.01 * dt;
      } else if (diving) {
        plane.theta -= TURN_RATE * turnMul * dt;
        plane.speed += 0.015 * dt;
      } else {
        // No input: settle toward level flight at whichever heading is
        // closer -- straight ahead for a small deflection, or fully
        // reversed if the rotation already passed the halfway point.
        const level = (plane.theta > -Math.PI / 2 && plane.theta < Math.PI / 2) ? 0 : (plane.theta >= 0 ? Math.PI : -Math.PI);
        plane.theta += (level - plane.theta) * 0.05 * dt;
      }
      plane.theta = Math.atan2(Math.sin(plane.theta), Math.cos(plane.theta));
      plane.speed = clamp(plane.speed, 0, MAX_SPEED);

      plane.vx = plane.speed * Math.cos(plane.theta);
      plane.vy = -plane.speed * Math.sin(plane.theta);
      plane.facing = plane.vx >= 0 ? 1 : -1;
      plane.angle = -plane.theta;

      const settled = Math.abs(plane.theta) < 0.03 || Math.abs(Math.abs(plane.theta) - Math.PI) < 0.03;
      if (!climbing && !diving && settled) {
        plane.loopMode = false;
        plane.vy = 0;
      }
    }

    if (plane.facing !== lastFacing) {
      Audio_.turn();
      lastFacing = plane.facing;
    }

    const stallT = clamp(1 - plane.speed / STALL_SPEED, 0, 1);
    const isStalling = stallT > 0;
    if (isStalling && !wasStalling) Audio_.stall();
    wasStalling = isStalling;
    if (isStalling) {
      plane.vy += GRAVITY * stallT * 1.3 * dt;
    }

    plane.x += plane.vx * dt;
    plane.y += plane.vy * dt;
    plane.y = clamp(plane.y, WORLD_MIN_Y, GROUND_WORLD_Y);
    plane.x = clamp(plane.x, 0, WORLD_WIDTH);

    if (fuel <= 0) {
      plane.vy += GRAVITY * 0.5 * dt;
    }
    if (plane.y >= GROUND_WORLD_Y - 0.5) {
      crashPlane(fuel <= 0 ? 'RAN OUT OF FUEL' : 'CRASHED INTO THE GROUND');
    }

    if (plane.x >= CITY_END + 700) {
      completeMission();
    }

    const altitudeAboveGround = GROUND_WORLD_Y - plane.y;
    if (!radarHintShown && altitudeAboveGround > 480) {
      radarHintShown = true;
      showToast('GROUND OUT OF VISUAL RANGE — USE THE SCOPE');
    }
  }

  const throttleFuelUse = plane.throttle * FUEL_BURN_THROTTLE;
  if (fuel > 0) {
    fuel = clamp(fuel - (FUEL_BURN_IDLE + throttleFuelUse) * dt, 0, 100);
  }

  plane.flameFlicker += dt;
  const camOffsetFrac = plane.facing >= 0 ? 0.32 : 0.68;
  cameraX = clamp(plane.x - W * camOffsetFrac, 0, Math.max(0, WORLD_WIDTH - W));

  const camTargetY = plane.y - H * 0.5;
  const camMaxY = GROUND_WORLD_Y - (H - 90);
  cameraY = Math.min(camTargetY, camMaxY);

  Audio_.updateEngine(plane.throttle, plane.speed / MAX_SPEED);
}

// ---------------------------------------------------------------------------
// Main update
// ---------------------------------------------------------------------------

function update(dt, dtMs) {
  if (state === 'takeoff' || state === 'flying') {
    elapsedMs += dtMs;
    updatePlane(dt);
    updateBombs(dt);
    updateAAGuns(dt, dtMs);
    updateProjectiles(dt);
    if (invulnMs > 0) invulnMs -= dtMs;
  }

  if (state === 'flying' && stickRemaining > 0) {
    stickTimer -= dtMs;
    while (stickTimer <= 0 && stickRemaining > 0) {
      releaseBomb();
      stickRemaining--;
      stickTimer += STICK_INTERVAL;
    }
  }

  for (let i = explosions.length - 1; i >= 0; i--) {
    const ex = explosions[i];
    ex.r = lerp(ex.r, ex.maxR, 0.35);
    ex.life -= 0.06 * dt;
    if (ex.life <= 0) explosions.splice(i, 1);
  }
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vy += 0.12 * dt;
    p.life -= 0.018 * dt;
    if (p.life <= 0) particles.splice(i, 1);
  }
  for (let i = scorePopups.length - 1; i >= 0; i--) {
    const s = scorePopups[i];
    s.life -= 0.014 * dt;
    if (s.life <= 0) scorePopups.splice(i, 1);
  }
  for (let i = toasts.length - 1; i >= 0; i--) {
    const t = toasts[i];
    t.life -= 0.006 * dt;
    if (t.life <= 0) toasts.splice(i, 1);
  }
  shake = Math.max(0, shake - 0.8 * dt);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function drawVoid() {
  ctx.fillStyle = COL_VOID;
  ctx.fillRect(0, 0, W, H);
}

function drawStars() {
  for (const s of stars) {
    const sx = s.x - cameraX * s.speed;
    if (sx < -20 || sx > W + 20) continue;
    const sy = s.y - cameraY * s.speed;
    if (sy < -20 || sy > H + 20) continue;
    const tw = 0.5 + 0.5 * Math.sin(elapsedMs * 0.002 + s.tw);
    ctx.fillStyle = `rgba(210, 235, 255, ${0.25 + tw * 0.55})`;
    ctx.fillRect(sx, sy, s.r, s.r);
  }
}

function drawHills(groundSY) {
  if (groundSY < -400 || groundSY > H + 400) return;
  ctx.strokeStyle = 'rgba(57, 255, 106, 0.4)';
  ctx.lineWidth = 2;
  for (const h of hills) {
    const sx = h.x - cameraX * h.speed;
    if (sx < -h.w || sx > W + h.w) continue;
    ctx.beginPath();
    ctx.moveTo(sx - h.w / 2, groundSY);
    ctx.quadraticCurveTo(sx, groundSY - h.h, sx + h.w / 2, groundSY);
    ctx.stroke();
  }
}

function drawGround(groundSY) {
  if (groundSY > H + 4) return;
  const gh = Math.max(0, H - groundSY);

  // horizon glow strip
  const glowH = Math.min(60, gh + 20);
  const glow = ctx.createLinearGradient(0, groundSY - glowH, 0, groundSY);
  const zoneColor = plane && plane.x > CITY_START - 200 ? '#ff5a3c' : COL_TERRAIN;
  glow.addColorStop(0, rgba(zoneColor, 0));
  glow.addColorStop(1, rgba(zoneColor, 0.16));
  ctx.fillStyle = glow;
  ctx.fillRect(0, groundSY - glowH, W, glowH);

  ctx.strokeStyle = zoneColor;
  ctx.lineWidth = 2;
  ctx.shadowColor = zoneColor;
  ctx.shadowBlur = 10;
  ctx.beginPath();
  ctx.moveTo(0, groundSY);
  ctx.lineTo(W, groundSY);
  ctx.stroke();
  ctx.shadowBlur = 0;

  // runway
  if (cameraX < RUNWAY_END + 200) {
    const rx0 = -cameraX, rx1 = RUNWAY_END - cameraX;
    ctx.strokeStyle = COL_HUD;
    ctx.setLineDash([20, 18]);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(Math.max(0, rx0), groundSY - 1);
    ctx.lineTo(Math.min(W, rx1), groundSY - 1);
    ctx.stroke();
    ctx.setLineDash([]);

    // hangars
    [300, 900].forEach((hx) => {
      const sx = hx - cameraX;
      if (sx < -100 || sx > W + 100) return;
      ctx.strokeStyle = COL_TERRAIN;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(sx - 40, groundSY - 46, 80, 46);
      ctx.beginPath();
      ctx.moveTo(sx - 46, groundSY - 46);
      ctx.lineTo(sx, groundSY - 74);
      ctx.lineTo(sx + 46, groundSY - 46);
      ctx.stroke();
    });
    // tower
    const tx = 1200 - cameraX;
    if (tx > -60 && tx < W + 60) {
      ctx.strokeStyle = COL_TERRAIN;
      ctx.strokeRect(tx - 10, groundSY - 100, 20, 100);
      ctx.strokeStyle = COL_PLANE_GLASS;
      ctx.strokeRect(tx - 16, groundSY - 120, 32, 22);
    }
  }

  // trees
  ctx.strokeStyle = 'rgba(57, 255, 106, 0.6)';
  ctx.lineWidth = 1.5;
  for (const t of trees) {
    const sx = t.x - cameraX;
    if (sx < -30 || sx > W + 30) continue;
    ctx.beginPath();
    ctx.moveTo(sx, groundSY);
    ctx.lineTo(sx, groundSY - t.size * 0.6);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(sx, groundSY - t.size * 0.6 - t.size * 0.5, t.size * 0.6, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function drawBuildings(groundSY) {
  for (const b of buildings) {
    const sx = b.x - cameraX;
    if (sx < -140 || sx > W + 140) continue;
    if (b.destroyed) {
      ctx.strokeStyle = 'rgba(120, 130, 140, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(sx, groundSY);
      ctx.lineTo(sx + b.width, groundSY);
      ctx.stroke();
      continue;
    }
    const top = groundSY - b.height;
    if (top > H) continue;
    const hpRatio = b.hp / b.maxHp;
    const h = b.height * (0.35 + 0.65 * hpRatio);
    const drawTop = groundSY - h;
    const color = b.color;

    ctx.fillStyle = rgba(color, 0.08 + hpRatio * 0.08);
    ctx.fillRect(sx, drawTop, b.width, h);
    ctx.strokeStyle = rgba(color, 0.4 + hpRatio * 0.6);
    ctx.lineWidth = 1.5;
    ctx.shadowColor = color;
    ctx.shadowBlur = b.highValue ? 10 : 5;
    ctx.strokeRect(sx, drawTop, b.width, h);
    ctx.shadowBlur = 0;

    if (b.highValue) {
      ctx.strokeStyle = COL_HV_BUILDING;
      ctx.beginPath();
      ctx.moveTo(sx + b.width / 2, drawTop - 12);
      ctx.lineTo(sx + b.width / 2, drawTop);
      ctx.stroke();
    }
  }
}

function drawAAGuns(groundSY) {
  for (const g of aaGuns) {
    const sx = g.x - cameraX;
    if (sx < -60 || sx > W + 60) continue;
    const top = groundSY - g.height;
    if (top > H) continue;
    if (g.destroyed) {
      ctx.strokeStyle = 'rgba(120, 130, 140, 0.35)';
      ctx.beginPath();
      ctx.moveTo(sx - 8, groundSY);
      ctx.lineTo(sx + 8, groundSY);
      ctx.stroke();
      continue;
    }
    ctx.strokeStyle = COL_AA;
    ctx.lineWidth = 1.5;
    ctx.shadowColor = COL_AA;
    ctx.shadowBlur = 6;
    ctx.strokeRect(sx - g.width / 2, top, g.width, g.height);
    ctx.save();
    ctx.translate(sx, top + 4);
    ctx.rotate(g.angle + Math.PI / 2);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, 22);
    ctx.stroke();
    ctx.restore();
    ctx.shadowBlur = 0;

    const hpRatio = g.hp / g.maxHp;
    if (hpRatio < 1) {
      ctx.strokeStyle = 'rgba(255,255,255,0.25)';
      ctx.strokeRect(sx - 14, top - 8, 28, 4);
      ctx.fillStyle = COL_AA;
      ctx.fillRect(sx - 14, top - 8, 28 * hpRatio, 4);
    }
  }
}

// B-52-style blocky "bitmap" sprite, drawn as stacked pixel blocks in local
// coordinates (nose at +x, tail at -x). Kept intentionally chunky/segmented.
const B52_BLOCKS = [
  // fuselage
  { x: -22, y: -5, w: 43, h: 10 },
  { x: -25, y: -3, w: 3, h: 6 },
  // nose taper
  { x: 21, y: -4, w: 3, h: 8 },
  { x: 24, y: -3, w: 2, h: 6 },
  { x: 26, y: -2, w: 2, h: 4 },
  // tail fin (swept aft as it rises)
  { x: -19, y: -11, w: 11, h: 6 },
  { x: -22, y: -17, w: 8, h: 6 },
  { x: -24, y: -23, w: 5, h: 6 },
  // horizontal stabilizer
  { x: -25, y: 4, w: 5, h: 2 },
  // wing root sliver (shoulder-mounted)
  { x: -6, y: -6, w: 20, h: 2 },
  // engine pods (podded, hanging below wing)
  { x: -3, y: 4, w: 2, h: 3 },
  { x: -6, y: 6, w: 8, h: 4 },
  { x: 5, y: 4, w: 2, h: 3 },
  { x: 3, y: 6, w: 8, h: 4 },
];
const B52_COCKPIT = { x: 15, y: -4, w: 7, h: 3 };

function drawPlane() {
  const sx = plane.x - cameraX;
  const sy = plane.y - cameraY;
  const flashInvuln = invulnMs > 0 && Math.floor(invulnMs / 90) % 2 === 0;
  if (flashInvuln) ctx.globalAlpha = 0.35;

  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(plane.angle);

  if (plane.throttle > 0.15 && (state === 'flying' || state === 'takeoff')) {
    const flicker = 4 + Math.sin(plane.flameFlicker * 2) * 2;
    ctx.fillStyle = '#ffb347';
    ctx.shadowColor = '#ffb347';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.moveTo(-26, -3);
    ctx.lineTo(-26 - 8 - flicker, 0);
    ctx.lineTo(-26, 3);
    ctx.closePath();
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  ctx.shadowColor = COL_PLANE;
  ctx.shadowBlur = 5;
  ctx.fillStyle = rgba(COL_PLANE, 0.16);
  ctx.strokeStyle = COL_PLANE;
  ctx.lineWidth = 1;
  for (const blk of B52_BLOCKS) {
    ctx.fillRect(blk.x, blk.y, blk.w, blk.h);
    ctx.strokeRect(blk.x, blk.y, blk.w, blk.h);
  }
  ctx.shadowBlur = 0;

  ctx.fillStyle = COL_PLANE_GLASS;
  ctx.fillRect(B52_COCKPIT.x, B52_COCKPIT.y, B52_COCKPIT.w, B52_COCKPIT.h);

  ctx.restore();
  ctx.globalAlpha = 1;
}

function drawBombs() {
  ctx.fillStyle = COL_BOMB;
  ctx.shadowColor = COL_BOMB;
  ctx.shadowBlur = 4;
  for (const b of bombs) {
    const sx = b.x - cameraX;
    const sy = b.y - cameraY;
    ctx.beginPath();
    ctx.ellipse(sx, sy, 3, 6, Math.atan2(b.vy, b.vx) + Math.PI / 2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.shadowBlur = 0;
}

function drawProjectiles() {
  ctx.fillStyle = COL_AA;
  ctx.shadowColor = COL_AA;
  ctx.shadowBlur = 6;
  for (const p of projectiles) {
    const sx = p.x - cameraX;
    const sy = p.y - cameraY;
    ctx.beginPath();
    ctx.arc(sx, sy, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.shadowBlur = 0;
}

function drawExplosions() {
  for (const ex of explosions) {
    const sx = ex.x - cameraX;
    const sy = ex.y - cameraY;
    const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, ex.r);
    g.addColorStop(0, `rgba(255, 245, 200, ${ex.life})`);
    g.addColorStop(0.4, `rgba(255, 150, 40, ${ex.life * 0.9})`);
    g.addColorStop(1, `rgba(255, 60, 20, 0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(sx, sy, ex.r, 0, Math.PI * 2);
    ctx.fill();
  }
  for (const p of particles) {
    const sx = p.x - cameraX;
    const sy = p.y - cameraY;
    ctx.globalAlpha = clamp(p.life, 0, 1);
    ctx.fillStyle = p.color;
    ctx.fillRect(sx - 2, sy - 2, 4, 4);
    ctx.globalAlpha = 1;
  }
}

function drawScorePopups() {
  ctx.font = 'bold 13px monospace';
  ctx.textAlign = 'right';
  for (const s of scorePopups) {
    ctx.globalAlpha = clamp(s.life, 0, 1);
    ctx.fillStyle = COL_HV_BUILDING;
    ctx.fillText(s.text, W - 20, 118 + s.offset * 16 - (1 - s.life) * 14);
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'left';
}

function drawToasts() {
  if (!toasts.length) return;
  ctx.textAlign = 'center';
  ctx.font = '13px monospace';
  for (const t of toasts) {
    ctx.globalAlpha = clamp(t.life, 0, 1);
    ctx.fillStyle = COL_HUD;
    ctx.fillText(t.text, W / 2, 118);
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'left';
}

// ---------------------------------------------------------------------------
// Radar (Defender-inspired full-width scope: horizontal = distance,
// vertical = altitude, since the plane can climb out of visual range).
// ---------------------------------------------------------------------------

function drawRadar() {
  const margin = 14;
  const rx = margin, ry = 20, rw = W - margin * 2, rh = 72;
  const groundLineY = ry + rh - 10;
  const skyTopY = ry + 8;

  ctx.fillStyle = '#000';
  ctx.fillRect(rx, ry, rw, rh);
  ctx.strokeStyle = COL_HUD;
  ctx.lineWidth = 1;
  ctx.strokeRect(rx, ry, rw, rh);

  ctx.save();
  ctx.beginPath();
  ctx.rect(rx + 1, ry + 1, rw - 2, rh - 2);
  ctx.clip();

  const worldToRadarX = (wx) => rx + ((wx - (plane.x - RADAR_RANGE)) / (RADAR_RANGE * 2)) * rw;

  const cityX0 = clamp(worldToRadarX(CITY_START), rx, rx + rw);
  const cityX1 = clamp(worldToRadarX(CITY_END), rx, rx + rw);
  if (cityX1 > cityX0) {
    ctx.fillStyle = 'rgba(255, 90, 60, 0.10)';
    ctx.fillRect(cityX0, ry + 1, cityX1 - cityX0, rh - 2);
  }

  // sweep
  const sweepX = rx + ((elapsedMs / 1600) % 1) * rw;
  const sweepGrad = ctx.createLinearGradient(sweepX - 26, 0, sweepX + 26, 0);
  sweepGrad.addColorStop(0, 'rgba(57, 255, 106, 0)');
  sweepGrad.addColorStop(1, 'rgba(57, 255, 106, 0.10)');
  ctx.fillStyle = sweepGrad;
  ctx.fillRect(sweepX - 26, ry, 52, rh);

  // ground line
  ctx.strokeStyle = COL_TERRAIN;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rx, groundLineY);
  ctx.lineTo(rx + rw, groundLineY);
  ctx.stroke();

  const scopeH = groundLineY - skyTopY;

  for (const b of buildings) {
    if (b.x < plane.x - RADAR_RANGE - 150 || b.x > plane.x + RADAR_RANGE + 150) continue;
    const bx = worldToRadarX(b.x + b.width / 2);
    const bh = clamp((b.height / 320) * (scopeH * 0.6), 3, scopeH * 0.6);
    ctx.strokeStyle = b.destroyed ? 'rgba(120,130,140,0.3)' : (b.highValue ? COL_HV_BUILDING : COL_BUILDING);
    ctx.beginPath();
    ctx.moveTo(bx, groundLineY);
    ctx.lineTo(bx, groundLineY - bh);
    ctx.stroke();
  }
  for (const g of aaGuns) {
    if (g.x < plane.x - RADAR_RANGE - 150 || g.x > plane.x + RADAR_RANGE + 150) continue;
    const gx = worldToRadarX(g.x);
    ctx.fillStyle = g.destroyed ? 'rgba(120,130,140,0.3)' : COL_AA;
    ctx.beginPath();
    ctx.moveTo(gx, groundLineY);
    ctx.lineTo(gx - 3, groundLineY - 6);
    ctx.lineTo(gx + 3, groundLineY - 6);
    ctx.closePath();
    ctx.fill();
  }

  const altT = clamp((GROUND_WORLD_Y - plane.y) / MAX_ALTITUDE_ABOVE_GROUND, 0, 1);
  const planeRX = rx + rw / 2;
  const planeRY = groundLineY - altT * scopeH;

  ctx.strokeStyle = 'rgba(143, 233, 255, 0.5)';
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(planeRX, planeRY);
  ctx.lineTo(planeRX, groundLineY);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = COL_PLANE;
  ctx.shadowColor = COL_PLANE;
  ctx.shadowBlur = 6;
  const noseX = planeRX + (plane.facing >= 0 ? 6 : -6);
  const tailX = planeRX + (plane.facing >= 0 ? -5 : 5);
  ctx.beginPath();
  ctx.moveTo(noseX, planeRY);
  ctx.lineTo(tailX, planeRY - 4);
  ctx.lineTo(tailX, planeRY + 4);
  ctx.closePath();
  ctx.fill();
  ctx.shadowBlur = 0;

  ctx.restore();

  ctx.fillStyle = COL_HUD;
  ctx.font = '10px monospace';
  ctx.textAlign = 'left';
  ctx.fillText('SCOPE', rx + 5, ry + 10);
  ctx.textAlign = 'right';
  ctx.fillText(`${Math.round(altT * 100)}% CEILING`, rx + rw - 5, ry + 10);
  ctx.textAlign = 'left';
}

function drawHUD() {
  ctx.save();
  ctx.font = '12px monospace';

  // top status line
  ctx.fillStyle = COL_HUD;
  ctx.textAlign = 'left';
  ctx.fillText(`SCORE ${score}`, 14, 100);
  const remaining = Math.max(0, START_BOMBS - bombsDropped - stickRemaining);
  ctx.textAlign = 'center';
  ctx.fillText(`BOMBS ${remaining}/${START_BOMBS} x500LB`, W / 2, 100);
  ctx.textAlign = 'right';
  ctx.fillStyle = fuel < 20 ? COL_WARN : COL_HUD;
  ctx.fillText(`FUEL ${Math.round(fuel)}%`, W - 14, 100);
  ctx.textAlign = 'left';

  // lives + speed, bottom-left
  ctx.fillStyle = COL_HUD;
  ctx.fillText('LIVES', 14, H - 46);
  for (let i = 0; i < START_LIVES; i++) {
    ctx.strokeStyle = i < lives ? COL_WARN : 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(72 + i * 16, H - 50, 5, 0, Math.PI * 2);
    ctx.stroke();
  }

  const spdRatio = clamp(plane.speed / MAX_SPEED, 0, 1);
  const isStalling = state === 'flying' && plane.speed < STALL_SPEED;
  ctx.strokeStyle = COL_HUD_DIM;
  ctx.strokeRect(14, H - 34, 110, 8);
  ctx.fillStyle = isStalling ? COL_WARN : COL_HUD;
  ctx.fillRect(14, H - 34, 110 * spdRatio, 8);
  ctx.fillText('SPD', 130, H - 27);
  ctx.fillText(plane.facing >= 0 ? 'HDG E' : 'HDG W', 170, H - 27);
  if (isStalling && Math.floor(elapsedMs / 250) % 2 === 0) {
    ctx.fillStyle = COL_WARN;
    ctx.fillText('STALL', 230, H - 27);
  }

  // altitude readout, bottom-left
  const altFeet = Math.round((GROUND_WORLD_Y - plane.y) * FEET_PER_UNIT);
  ctx.fillStyle = COL_HUD;
  ctx.fillText(`ALT ${altFeet.toLocaleString()} FT`, 14, H - 12);

  // score, top-right small counter (score popups float near here)
  ctx.textAlign = 'right';
  ctx.textAlign = 'left';

  // progress bar
  const pbW = W - 220;
  const pbX = 110;
  ctx.strokeStyle = COL_HUD_DIM;
  ctx.strokeRect(pbX, H - 22, pbW, 6);
  ctx.fillStyle = COL_HUD;
  ctx.fillRect(pbX, H - 22, pbW * clamp(plane.x / WORLD_WIDTH, 0, 1), 6);
  const cityX0 = pbX + pbW * (CITY_START / WORLD_WIDTH);
  const cityX1 = pbX + pbW * (CITY_END / WORLD_WIDTH);
  ctx.fillStyle = 'rgba(255,90,60,0.5)';
  ctx.fillRect(cityX0, H - 22, cityX1 - cityX0, 6);

  if (state === 'takeoff') {
    ctx.textAlign = 'center';
    ctx.font = '16px monospace';
    ctx.fillStyle = COL_HUD;
    ctx.fillText('HOLD ▶ / D TO THROTTLE UP, THEN ▲ / W TO LIFT OFF', W / 2, H - 60);
    ctx.textAlign = 'left';
  }

  ctx.restore();
}

function render() {
  ctx.clearRect(0, 0, W, H);
  ctx.save();
  if (shake > 0.3) {
    ctx.translate((Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake);
  }

  const groundSY = GROUND_WORLD_Y - cameraY;

  drawVoid();
  drawStars();
  drawHills(groundSY);
  drawGround(groundSY);
  drawAAGuns(groundSY);
  drawBuildings(groundSY);
  drawBombs();
  drawProjectiles();
  if (plane) drawPlane();
  drawExplosions();

  ctx.restore();

  if (plane && state !== 'menu') {
    drawRadar();
    drawHUD();
    drawScorePopups();
    drawToasts();
  }
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

let lastTime = performance.now();
function loop(now) {
  const dtMs = Math.min(now - lastTime, 48);
  lastTime = now;
  const dt = dtMs / 16.6667;

  update(dt, dtMs);
  render();

  requestAnimationFrame(loop);
}

generateWorld();
plane = newPlane();
bombs = []; explosions = []; particles = []; projectiles = [];
requestAnimationFrame(loop);
})();
