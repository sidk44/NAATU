/**
 * app.js — Main orchestrator v2
 *
 * Fixes:
 * - Button pinned to top, never overlaps stickman
 * - Stickman positioned in center-bottom 60% of screen
 * - Crowd mode: 1 / 3 / 5 stickmen
 * - Particles improved
 */

import { AudioEngine } from './audio.js';
import { Stickman } from './stickman.js';

// ── DOM ──
const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d');
const btnDance = document.getElementById('btn-dance');
const btnLabel = document.getElementById('btn-label');
const btnCrowd = document.getElementById('btn-crowd');
const crowdIcon = document.getElementById('crowd-icon');
const statusEl = document.getElementById('status');
const hudEl = document.getElementById('hud');
const bpmEl = document.getElementById('bpm-display');
const styleEl = document.getElementById('style-display');
const genreEl = document.getElementById('genre-display');

// ── State ──
const audio = new AudioEngine();
let stickmen = [new Stickman(0)]; // solo by default
let crowdSize = 1;
let isRunning = false;
let lastTime = 0;
let dpr = 1;
let canvasW = 0;
let canvasH = 0;
let reducedMotion = false;

// ── Particles ──
const particles = [];
const MAX_PARTICLES = 40;

class Particle {
  constructor(x, y, energy) {
    this.x = x;
    this.y = y;
    this.vx = (Math.random() - 0.5) * (1.5 + energy * 3);
    this.vy = -Math.random() * (2 + energy * 4) - 1;
    this.life = 1;
    this.decay = 0.025 + Math.random() * 0.02;
    this.size = 1 + Math.random() * (1.5 + energy);
  }
  update() {
    this.x += this.vx;
    this.y += this.vy;
    this.vy += 0.06;
    this.life -= this.decay;
  }
  draw(c) {
    if (this.life <= 0) return;
    c.globalAlpha = this.life * 0.35;
    c.fillStyle = '#ffffff';
    c.fillRect(this.x - this.size / 2, this.y - this.size / 2, this.size, this.size);
  }
}

// ── Reduced motion ──
const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
reducedMotion = mq.matches;
mq.addEventListener('change', (e) => { reducedMotion = e.matches; });

// ── Resize ──
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvasW = window.innerWidth;
  canvasH = window.innerHeight;
  canvas.width = canvasW * dpr;
  canvas.height = canvasH * dpr;
  canvas.style.width = canvasW + 'px';
  canvas.style.height = canvasH + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  positionStickmen();
}

function positionStickmen() {
  const figScale = Math.min(canvasW, canvasH) / 550;
  const s = Math.max(0.5, Math.min(figScale, 1.6));
  const baseY = canvasH * 0.68;
  const cx = canvasW / 2;

  if (stickmen.length === 1) {
    stickmen[0].setPosition(cx, baseY, s);
    stickmen[0].alpha = 1;
  } else {
    const spread = Math.min(canvasW * 0.35, 200);
    const count = stickmen.length;
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0 : (i / (count - 1)) * 2 - 1; // -1 to 1
      const xOff = t * spread;
      const depthScale = 1 - Math.abs(t) * 0.25; // back row smaller
      const yOff = Math.abs(t) * 20; // back row higher
      stickmen[i].setPosition(cx + xOff, baseY - yOff, s * depthScale);
      stickmen[i].alpha = 0.5 + depthScale * 0.5; // back row dimmer
    }
    // Center stickman always full
    const mid = Math.floor(count / 2);
    stickmen[mid].setPosition(cx, baseY, s);
    stickmen[mid].alpha = 1;
  }
}

window.addEventListener('resize', resize);
resize();

// ── Crowd mode toggle ──
const CROWD_SIZES = [1, 3, 5];
let crowdIdx = 0;

btnCrowd.addEventListener('click', () => {
  crowdIdx = (crowdIdx + 1) % CROWD_SIZES.length;
  crowdSize = CROWD_SIZES[crowdIdx];
  rebuildCrowd();
});

function rebuildCrowd() {
  stickmen = [];
  for (let i = 0; i < crowdSize; i++) {
    stickmen.push(new Stickman(i));
  }
  crowdIcon.textContent = crowdSize;
  btnCrowd.classList.toggle('active', crowdSize > 1);
  positionStickmen();
}

// ── Dance toggle ──
btnDance.addEventListener('click', toggleDance);

async function toggleDance() {
  if (isRunning) {
    stop();
    return;
  }

  btnLabel.textContent = 'LISTENING...';
  btnDance.disabled = true;
  statusEl.textContent = 'Requesting microphone access';

  const gotMic = await audio.init();

  btnDance.disabled = false;

  if (gotMic) {
    btnLabel.textContent = '■ STOP';
    statusEl.textContent = 'Dancing to your audio';
  } else {
    btnLabel.textContent = '■ DEMO';
    statusEl.textContent = 'Demo mode — no microphone';
  }

  btnDance.classList.add('active');
  hudEl.classList.add('visible');
  isRunning = true;
  lastTime = performance.now();
  requestAnimationFrame(loop);
}

function stop() {
  isRunning = false;
  audio.destroy();
  btnLabel.textContent = 'TAP TO DANCE';
  btnDance.classList.remove('active');
  hudEl.classList.remove('visible');
  statusEl.textContent = 'Stopped';
  ctx.clearRect(0, 0, canvasW, canvasH);
  particles.length = 0;
}

// ── Render loop ──
function loop(now) {
  if (!isRunning) return;

  const dt = Math.min((now - lastTime) / 1000, 0.05);
  lastTime = now;

  // Audio analysis
  const features = audio.update(dt);

  // Update all stickmen
  for (const s of stickmen) {
    s.update(dt, features);
  }

  // Haptic
  if (features.isBeat && navigator.vibrate) {
    navigator.vibrate(12);
  }

  // ── RENDER ──
  ctx.clearRect(0, 0, canvasW, canvasH);

  // Floor shadow/reflection line
  drawFloor(features);

  // Spawn particles on beats
  if (features.isBeat && !reducedMotion && particles.length < MAX_PARTICLES) {
    for (const s of stickmen) {
      const footY = s.y + 10 * s.scale;
      for (let i = 0; i < 2; i++) {
        particles.push(new Particle(
          s.x + (Math.random() - 0.5) * 30 * s.scale,
          footY + 30 * s.scale,
          features.energyNorm
        ));
      }
    }
  }

  // Update & draw particles
  for (let i = particles.length - 1; i >= 0; i--) {
    particles[i].update();
    particles[i].draw(ctx);
    if (particles[i].life <= 0) particles.splice(i, 1);
  }
  ctx.globalAlpha = 1;

  // Draw stickmen — back to front for proper layering
  const sorted = [...stickmen].sort((a, b) => a.alpha - b.alpha);
  for (const s of sorted) {
    s.draw(ctx);
  }

  // Energy bar
  drawEnergyBar(features);

  // HUD
  bpmEl.textContent = `${features.bpm} BPM`;
  genreEl.textContent = features.genre.toUpperCase();
  styleEl.textContent = stickmen[0]._style.toUpperCase();

  requestAnimationFrame(loop);
}

function drawFloor(features) {
  const baseY = canvasH * 0.68;
  const floorY = baseY + 55 * (stickmen[0]?.scale || 1);
  const w = canvasW;
  const energy = features.energyNorm;

  // Floor line — subtle pulse on beats
  ctx.strokeStyle = `rgba(255,255,255,${0.04 + energy * 0.06})`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(w * 0.15, floorY);
  ctx.lineTo(w * 0.85, floorY);
  ctx.stroke();
}

function drawEnergyBar(features) {
  // Horizontal energy meter at very bottom
  const barH = 2;
  const maxW = canvasW * 0.25;

  // Bass bar (left of center)
  const bassW = maxW * features.bassNorm;
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.fillRect(canvasW / 2 - bassW, canvasH - 30, bassW, barH);

  // High bar (right of center)
  const highW = maxW * features.highNorm;
  ctx.fillRect(canvasW / 2, canvasH - 30, highW, barH);

  // Mid dot at center
  const midR = 1 + features.midNorm * 2;
  ctx.beginPath();
  ctx.arc(canvasW / 2, canvasH - 29, midR, 0, Math.PI * 2);
  ctx.fill();
}

// ── Service Worker ──
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
