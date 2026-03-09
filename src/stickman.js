/**
 * stickman.js — Procedural dance animation engine v2
 *
 * KEY FIXES:
 * - Dance phase now driven by beatPhase (phase-locked to real beats)
 * - Amplitude directly scaled by real-time energy (no guessing)
 * - Lerp speed 10x faster for snappy response
 * - 6 dance styles: bounce, wave, robot, groove, breakdance, ballet
 * - Crowd mode: offset parameter for variation
 */

// ── Perlin Noise ──
const PERM = new Uint8Array(512);
{
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  PERM.set(p);
  PERM.set(p, 256);
}

function fade(t) { return t * t * t * (t * (t * 6 - 15) + 10); }
function lerp(a, b, t) { return a + t * (b - a); }
function grad1d(hash, x) { return (hash & 1) === 0 ? x : -x; }

function perlin(x) {
  const xi = Math.floor(x) & 255;
  const xf = x - Math.floor(x);
  return lerp(grad1d(PERM[xi], xf), grad1d(PERM[xi + 1], xf - 1), fade(xf));
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// ── All available styles ──
const ALL_STYLES = ['bounce', 'wave', 'robot', 'groove', 'breakdance', 'ballet'];

export class Stickman {
  /**
   * @param {number} offset — crowd variation offset (0 for solo)
   */
  constructor(offset = 0) {
    // Limb proportions
    this.headRadius = 12;
    this.neckLen = 8;
    this.torsoLen = 45;
    this.upperArmLen = 28;
    this.forearmLen = 25;
    this.thighLen = 32;
    this.shinLen = 30;

    // Position
    this.x = 0;
    this.y = 0;
    this.scale = 1;

    // Crowd offset for variation
    this._offset = offset;
    this._noiseOffset = offset * 37.7; // large prime-ish offset

    // Joint angles
    this.angles = {
      torso: 0, shoulderL: 0, shoulderR: 0,
      elbowL: 0, elbowR: 0,
      hipL: 0, hipR: 0, kneeL: 0, kneeR: 0,
    };
    this._targets = { ...this.angles };

    // State
    this._time = 0;
    this._style = 'bounce';
    this._styleTimer = 0;
    this._flairActive = false;
    this._flairPhase = 0;
    this._spinAngle = 0;
    this._bounceY = 0;

    // Alpha for crowd depth
    this.alpha = 1;

    // Joints cache
    this.joints = {};
    this._glowIntensity = 0;

    // Breakdance freeze tracking
    this._freezeTimer = 0;
    this._freezeAngles = null;
  }

  setPosition(x, y, scale) {
    this.x = x;
    this.y = y;
    this.scale = scale;
  }

  update(dt, features) {
    this._time += dt;
    const t = this._time;
    const f = features;

    // ── CRITICAL FIX: Use beat-phase for timing, not arbitrary time ──
    // beatPhase is 0-1 sawtooth locked to real audio beats
    const phase = f.beatPhase * Math.PI * 2; // 0 → 2π per beat

    // ── Responsive lerp: 10x faster than v1 ──
    // At 60fps (dt≈0.016), this gives ~0.55 per frame — snappy but smooth
    const lerpFactor = 1 - Math.pow(0.00001, dt);

    // ── Style selection (uses genre) ──
    this._styleTimer -= dt;
    if (this._styleTimer <= 0) {
      this._pickStyle(f);
      this._styleTimer = 3 + Math.random() * 3 + this._offset * 0.5;
    }

    // ── Flair on onsets ──
    if (f.isOnset && Math.random() < 0.12) {
      this._flairActive = true;
      this._flairPhase = 0;
    }
    if (this._flairActive) {
      this._flairPhase += dt * 5;
      if (this._flairPhase > Math.PI * 2) this._flairActive = false;
    }

    // ── Glow on beat ──
    if (f.isBeat) this._glowIntensity = 1;
    this._glowIntensity *= 0.88;

    // ── Vertical bounce: driven by beat phase, amplitude by bass ──
    const bassAmp = f.bassNorm;
    const bounceWave = Math.abs(Math.sin(phase));
    this._bounceY = bounceWave * (4 + bassAmp * 20) * this.scale;

    // ── Compute targets from style ──
    const tgt = this._targets;
    const beatFreq = (f.bpm || 120) / 60; // only for time-based secondary motion

    switch (this._style) {
      case 'bounce': this._doBounce(phase, t, f, tgt); break;
      case 'wave': this._doWave(phase, t, f, tgt); break;
      case 'robot': this._doRobot(phase, t, f, tgt); break;
      case 'groove': this._doGroove(phase, t, f, tgt); break;
      case 'breakdance': this._doBreakdance(phase, t, f, tgt, dt); break;
      case 'ballet': this._doBallet(phase, t, f, tgt); break;
    }

    // ── Flair overlay ──
    if (this._flairActive) {
      const fp = this._flairPhase;
      tgt.shoulderL += Math.sin(fp * 2) * 1.2;
      tgt.shoulderR += Math.sin(fp * 2 + Math.PI) * 1.2;
      this._spinAngle = Math.sin(fp) * 0.25;
    } else {
      this._spinAngle *= 0.85;
    }

    // ── Perlin micro-motion for organic feel ──
    const nOff = this._noiseOffset;
    const nAmp = 0.04 + f.energyNorm * 0.06;
    tgt.torso += perlin(t * 0.8 + nOff) * nAmp;
    tgt.shoulderL += perlin(t * 1.3 + nOff + 10) * nAmp;
    tgt.shoulderR += perlin(t * 1.3 + nOff + 20) * nAmp;
    tgt.hipL += perlin(t * 1.0 + nOff + 30) * nAmp * 0.3;
    tgt.hipR += perlin(t * 1.0 + nOff + 40) * nAmp * 0.3;

    // ── Smooth interpolation ──
    for (const key in this.angles) {
      this.angles[key] = lerp(this.angles[key], tgt[key], lerpFactor);
    }

    this._computeJoints();
  }

  _pickStyle(f) {
    const genreMap = {
      'hip-hop': 'bounce',
      'edm': 'robot',
      'jazz': 'wave',
      'pop': 'groove',
      'lofi': 'ballet',
      'drum-n-bass': 'breakdance',
      'freestyle': ALL_STYLES[Math.floor(Math.random() * ALL_STYLES.length)],
      'waiting': 'groove',
    };
    const base = genreMap[f.genre] || 'bounce';
    // Crowd members sometimes pick different style
    if (this._offset > 0 && Math.random() < 0.3) {
      this._style = ALL_STYLES[Math.floor(Math.random() * ALL_STYLES.length)];
    } else {
      this._style = base;
    }
  }

  // ═══════════════════════════════════════════
  // DANCE STYLES — All driven by beat-locked phase
  // ═══════════════════════════════════════════

  _doBounce(phase, t, f, tgt) {
    const b = f.bassNorm;
    const m = f.midNorm;
    const bounce = Math.sin(phase);

    tgt.torso = bounce * 0.06 * (1 + b);
    tgt.shoulderL = -0.4 + Math.sin(phase + 0.3) * (0.3 + b * 0.9);
    tgt.shoulderR = -0.4 + Math.sin(phase + 0.3 + Math.PI) * (0.3 + b * 0.9);
    tgt.elbowL = -0.2 - b * 0.7 - m * 0.3;
    tgt.elbowR = -0.2 - b * 0.7 - m * 0.3;
    tgt.hipL = Math.sin(phase) * (0.15 + b * 0.35);
    tgt.hipR = Math.sin(phase + Math.PI) * (0.15 + b * 0.35);
    tgt.kneeL = clamp(Math.sin(phase) * (0.3 + b * 0.4), 0, 1);
    tgt.kneeR = clamp(Math.sin(phase + Math.PI) * (0.3 + b * 0.4), 0, 1);
  }

  _doWave(phase, t, f, tgt) {
    const h = f.highNorm;
    const m = f.midNorm;
    const slow = phase * 0.5;

    tgt.torso = Math.sin(slow) * 0.12 * (1 + m);
    tgt.shoulderL = -1.5 + Math.sin(phase + 0.0) * (0.5 + h * 1.0);
    tgt.shoulderR = -1.5 + Math.sin(phase + 1.2) * (0.5 + h * 1.0);
    tgt.elbowL = Math.sin(phase + 0.5) * (0.5 + m * 0.6);
    tgt.elbowR = Math.sin(phase + 1.7) * (0.5 + m * 0.6);
    tgt.hipL = Math.sin(slow) * 0.12;
    tgt.hipR = Math.sin(slow + Math.PI) * 0.12;
    tgt.kneeL = m * 0.1;
    tgt.kneeR = m * 0.1;
  }

  _doRobot(phase, t, f, tgt) {
    const snap = (v, n) => Math.round(v * n) / n;
    const b = f.bassNorm;
    const e = f.energyNorm;

    tgt.torso = snap(Math.sin(phase * 0.5) * 0.08 * (1 + e), 3);
    tgt.shoulderL = snap(Math.sin(phase) * (0.6 + e * 1.0), 2);
    tgt.shoulderR = snap(Math.cos(phase) * (0.6 + e * 1.0), 2);
    tgt.elbowL = snap(-1.0 + Math.sin(phase * 2) * (0.4 + e * 0.4), 2);
    tgt.elbowR = snap(-1.0 + Math.cos(phase * 2) * (0.4 + e * 0.4), 2);
    tgt.hipL = snap(Math.sin(phase) * b * 0.35, 2);
    tgt.hipR = snap(Math.sin(phase + Math.PI) * b * 0.35, 2);
    tgt.kneeL = snap(clamp(Math.sin(phase * 2), 0, 1) * 0.3 * b, 2);
    tgt.kneeR = snap(clamp(Math.cos(phase * 2), 0, 1) * 0.3 * b, 2);
  }

  _doGroove(phase, t, f, tgt) {
    const b = f.bassNorm;
    const m = f.midNorm;
    const sway = Math.sin(phase * 0.5) * (0.12 + m * 0.18);

    tgt.torso = sway;
    tgt.shoulderL = -0.2 + Math.sin(phase + 0.4) * (0.4 + b * 0.5);
    tgt.shoulderR = -0.2 + Math.sin(phase + 0.4 + Math.PI) * (0.4 + b * 0.5);
    tgt.elbowL = -0.6 + Math.sin(phase * 0.7 + t * 0.5) * (0.3 + m * 0.3);
    tgt.elbowR = -0.6 + Math.sin(phase * 0.7 + t * 0.5 + Math.PI) * (0.3 + m * 0.3);
    tgt.hipL = Math.sin(phase) * (0.12 + b * 0.25);
    tgt.hipR = Math.sin(phase + Math.PI) * (0.12 + b * 0.25);
    tgt.kneeL = clamp(-Math.sin(phase) * 0.3 * b, 0, 0.8);
    tgt.kneeR = clamp(-Math.sin(phase + Math.PI) * 0.3 * b, 0, 0.8);
  }

  _doBreakdance(phase, t, f, tgt, dt) {
    const b = f.bassNorm;
    const e = f.energyNorm;

    // Freeze frame system: hold dramatic poses on strong beats
    if (f.isBeat && e > 0.6 && Math.random() < 0.2) {
      this._freezeTimer = 0.4 + Math.random() * 0.3;
    }
    if (this._freezeTimer > 0) {
      this._freezeTimer -= dt;
      if (this._freezeAngles) {
        Object.assign(tgt, this._freezeAngles);
        return;
      }
    }

    // Windmill / toprock
    const windmill = Math.sin(phase * 2);
    const toprock = Math.sin(phase);

    tgt.torso = windmill * 0.2 * e + toprock * 0.1;
    tgt.shoulderL = -0.8 + Math.sin(phase * 2) * (1.0 + e * 0.8);
    tgt.shoulderR = -0.8 + Math.cos(phase * 2) * (1.0 + e * 0.8);
    tgt.elbowL = Math.sin(phase * 2 + 1) * (0.6 + b * 0.5);
    tgt.elbowR = Math.cos(phase * 2 + 1) * (0.6 + b * 0.5);
    tgt.hipL = Math.sin(phase + 0.5) * (0.3 + b * 0.5);
    tgt.hipR = Math.sin(phase + 0.5 + Math.PI) * (0.3 + b * 0.5);
    tgt.kneeL = clamp(Math.sin(phase * 2) * (0.5 + e * 0.3), -0.3, 1.2);
    tgt.kneeR = clamp(Math.cos(phase * 2) * (0.5 + e * 0.3), -0.3, 1.2);

    // Save for potential freeze
    if (f.isBeat) {
      this._freezeAngles = { ...tgt };
    }
  }

  _doBallet(phase, t, f, tgt) {
    const h = f.highNorm;
    const m = f.midNorm;
    const e = f.energyNorm;
    const slow = phase * 0.5;

    // Graceful, extended lines
    tgt.torso = Math.sin(slow) * 0.08 * (1 + m);

    // Arms: port de bras — sweeping arcs
    tgt.shoulderL = -2.0 + Math.sin(phase * 0.5) * (0.6 + h * 0.8);
    tgt.shoulderR = -2.0 + Math.sin(phase * 0.5 + 0.8) * (0.6 + h * 0.8);
    tgt.elbowL = 0.3 + Math.sin(phase * 0.5 + 0.3) * (0.2 + h * 0.3);
    tgt.elbowR = 0.3 + Math.sin(phase * 0.5 + 1.1) * (0.2 + h * 0.3);

    // Legs: relevé and développé
    const releve = Math.max(0, Math.sin(phase));
    tgt.hipL = Math.sin(slow) * (0.1 + e * 0.15);
    tgt.hipR = -releve * (0.4 + h * 0.5); // développé extension
    tgt.kneeL = releve * 0.1;
    tgt.kneeR = clamp(releve * (0.3 + m * 0.3), 0, 0.8);
  }

  // ═══════════════════════════════════════════
  // Forward Kinematics
  // ═══════════════════════════════════════════

  _computeJoints() {
    const s = this.scale;
    const a = this.angles;
    const j = this.joints;

    const hipX = this.x;
    const hipY = this.y - this._bounceY;
    j.hip = { x: hipX, y: hipY };

    const torsoAngle = -Math.PI / 2 + a.torso + this._spinAngle;
    const neckX = hipX + Math.cos(torsoAngle) * this.torsoLen * s;
    const neckY = hipY + Math.sin(torsoAngle) * this.torsoLen * s;
    j.neck = { x: neckX, y: neckY };

    j.head = {
      x: neckX + Math.cos(torsoAngle) * this.neckLen * s,
      y: neckY + Math.sin(torsoAngle) * this.neckLen * s,
    };

    // Left arm
    const sLA = torsoAngle + Math.PI / 2 + a.shoulderL;
    const eLX = neckX + Math.cos(sLA) * this.upperArmLen * s;
    const eLY = neckY + Math.sin(sLA) * this.upperArmLen * s;
    j.elbowL = { x: eLX, y: eLY };
    const eLA = sLA + a.elbowL;
    j.handL = {
      x: eLX + Math.cos(eLA) * this.forearmLen * s,
      y: eLY + Math.sin(eLA) * this.forearmLen * s,
    };

    // Right arm
    const sRA = torsoAngle - Math.PI / 2 + a.shoulderR;
    const eRX = neckX + Math.cos(sRA) * this.upperArmLen * s;
    const eRY = neckY + Math.sin(sRA) * this.upperArmLen * s;
    j.elbowR = { x: eRX, y: eRY };
    const eRA = sRA + a.elbowR;
    j.handR = {
      x: eRX + Math.cos(eRA) * this.forearmLen * s,
      y: eRY + Math.sin(eRA) * this.forearmLen * s,
    };

    // Left leg
    const hLA = Math.PI / 2 + a.hipL + a.torso * 0.3;
    const kLX = hipX + Math.cos(hLA) * this.thighLen * s;
    const kLY = hipY + Math.sin(hLA) * this.thighLen * s;
    j.kneeL = { x: kLX, y: kLY };
    const kLA = hLA + a.kneeL;
    j.footL = {
      x: kLX + Math.cos(kLA) * this.shinLen * s,
      y: kLY + Math.sin(kLA) * this.shinLen * s,
    };

    // Right leg
    const hRA = Math.PI / 2 + a.hipR + a.torso * 0.3;
    const kRX = hipX + Math.cos(hRA) * this.thighLen * s;
    const kRY = hipY + Math.sin(hRA) * this.thighLen * s;
    j.kneeR = { x: kRX, y: kRY };
    const kRA = hRA + a.kneeR;
    j.footR = {
      x: kRX + Math.cos(kRA) * this.shinLen * s,
      y: kRY + Math.sin(kRA) * this.shinLen * s,
    };
  }

  // ═══════════════════════════════════════════
  // Render
  // ═══════════════════════════════════════════

  draw(ctx) {
    const j = this.joints;
    if (!j.hip) return;

    const s = this.scale;
    const lw = Math.max(2, 3 * s);

    ctx.save();
    ctx.globalAlpha = this.alpha;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Glow on beat
    if (this._glowIntensity > 0.05) {
      ctx.shadowColor = `rgba(255, 255, 255, ${this._glowIntensity * 0.6})`;
      ctx.shadowBlur = 20 * this._glowIntensity * s;
    }

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = lw;

    // Body
    this._line(ctx, j.hip, j.neck);
    this._line(ctx, j.neck, j.elbowL);
    this._line(ctx, j.elbowL, j.handL);
    this._line(ctx, j.neck, j.elbowR);
    this._line(ctx, j.elbowR, j.handR);
    this._line(ctx, j.hip, j.kneeL);
    this._line(ctx, j.kneeL, j.footL);
    this._line(ctx, j.hip, j.kneeR);
    this._line(ctx, j.kneeR, j.footR);

    // Head
    ctx.beginPath();
    ctx.arc(j.head.x, j.head.y, this.headRadius * s, 0, Math.PI * 2);
    ctx.stroke();

    // Joint dots
    ctx.fillStyle = `rgba(255,255,255,${0.25 * this.alpha})`;
    const dotR = Math.max(1.5, 2 * s);
    for (const key of ['neck', 'elbowL', 'elbowR', 'hip', 'kneeL', 'kneeR']) {
      ctx.beginPath();
      ctx.arc(j[key].x, j[key].y, dotR, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  _line(ctx, a, b) {
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
}
