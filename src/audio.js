/**
 * audio.js — Real-time audio feature extraction with spectral flux
 *
 * KEY FIXES from v1:
 * - FFT smoothing lowered from 0.7 → 0.3 for sharp transient response
 * - Spectral flux onset detection replaces naive energy delta
 * - Beat phase tracker locks to real onsets (no drift)
 * - Band energy uses RMS instead of gated average for accuracy
 * - Volume auto-normalization via running peak tracker
 */

const FFT_SIZE = 2048;       // More frequency resolution
const SMOOTHING = 0.25;      // LOW smoothing = fast transient response
const MIN_DB = -80;
const MAX_DB = -10;

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.stream = null;
    this.isActive = false;
    this.isDemoMode = false;

    // FFT buffers
    this.freqData = null;      // Uint8Array from analyser
    this.prevFreqData = null;  // Previous frame for spectral flux
    this.floatFreq = null;     // Float32 for precise computation

    // Derived constants (set in init based on actual sample rate)
    this._binHz = 0;
    this._bassRange = [0, 0];
    this._midRange = [0, 0];
    this._highRange = [0, 0];

    // Auto-normalization
    this._peakEnergy = 0.01;
    this._peakDecay = 0.995;   // Slow decay so peaks hold

    // Spectral flux onset detection
    this._fluxHistory = new Float32Array(32);
    this._fluxIdx = 0;
    this._lastOnsetTime = 0;

    // Beat tracking — phase-locked loop
    this._beatPhase = 0;        // 0-1, where 1 = beat
    this._beatPeriod = 0.5;     // seconds per beat (120 BPM default)
    this._onsetTimes = [];      // recent onset timestamps
    this._bpmSmoothed = 120;

    // Spectral flux history for genre classification
    this._spectralFluxSmoothed = 0;
    this._bassHistory = new Float32Array(16);
    this._midHistory = new Float32Array(16);
    this._highHistory = new Float32Array(16);
    this._histIdx = 0;

    // Features (reused object — zero GC)
    this.features = {
      bass: 0, mid: 0, high: 0,
      energy: 0,
      bassNorm: 0, midNorm: 0, highNorm: 0,
      energyNorm: 0,
      bpm: 120,
      beatPhase: 0,        // 0-1 sawtooth locked to beats
      isBeat: false,       // true on exact beat frame
      isOnset: false,
      isSilent: true,
      genre: 'waiting',
      spectralFlux: 0,
      spectralCentroid: 0,
      spectralFlatness: 0,
    };

    this._demoPhase = 0;
  }

  async init() {
    try {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)({
        latencyHint: 'interactive',
      });

      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        }
      });

      const source = this.ctx.createMediaStreamSource(this.stream);
      const sampleRate = this.ctx.sampleRate;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = FFT_SIZE;
      this.analyser.smoothingTimeConstant = SMOOTHING;
      this.analyser.minDecibels = MIN_DB;
      this.analyser.maxDecibels = MAX_DB;

      source.connect(this.analyser);

      const bins = this.analyser.frequencyBinCount;
      this.freqData = new Uint8Array(bins);
      this.prevFreqData = new Uint8Array(bins);
      this.floatFreq = new Float32Array(bins);

      // Compute band ranges from actual sample rate
      this._binHz = sampleRate / FFT_SIZE;
      this._bassRange = [Math.round(20 / this._binHz), Math.round(250 / this._binHz)];
      this._midRange = [Math.round(250 / this._binHz), Math.round(4000 / this._binHz)];
      this._highRange = [Math.round(4000 / this._binHz), Math.round(12000 / this._binHz)];

      this.isActive = true;
      this.isDemoMode = false;
      return true;
    } catch (e) {
      console.warn('Mic unavailable:', e.message);
      this._initDemo();
      return false;
    }
  }

  _initDemo() {
    this.isActive = true;
    this.isDemoMode = true;
    const bins = FFT_SIZE / 2;
    this.freqData = new Uint8Array(bins);
    this.prevFreqData = new Uint8Array(bins);
    this.floatFreq = new Float32Array(bins);
    this._binHz = 44100 / FFT_SIZE;
    this._bassRange = [Math.round(20 / this._binHz), Math.round(250 / this._binHz)];
    this._midRange = [Math.round(250 / this._binHz), Math.round(4000 / this._binHz)];
    this._highRange = [Math.round(4000 / this._binHz), Math.round(12000 / this._binHz)];
  }

  update(dt) {
    if (!this.isActive) return this.features;

    // Save previous frame for spectral flux
    this.prevFreqData.set(this.freqData);

    if (this.isDemoMode) {
      this._updateDemo(dt);
    } else {
      this.analyser.getByteFrequencyData(this.freqData);
    }

    const f = this.features;

    // ── Band energies (RMS, normalized 0-1) ──
    f.bass = this._bandRMS(this._bassRange[0], this._bassRange[1]);
    f.mid = this._bandRMS(this._midRange[0], this._midRange[1]);
    f.high = this._bandRMS(this._highRange[0], this._highRange[1]);
    f.energy = f.bass * 0.5 + f.mid * 0.35 + f.high * 0.15;

    // ── Auto-normalize against running peak ──
    if (f.energy > this._peakEnergy) {
      this._peakEnergy = f.energy;
    } else {
      this._peakEnergy *= this._peakDecay;
      this._peakEnergy = Math.max(this._peakEnergy, 0.01);
    }
    const norm = 1 / this._peakEnergy;
    f.bassNorm = Math.min(1, f.bass * norm);
    f.midNorm = Math.min(1, f.mid * norm);
    f.highNorm = Math.min(1, f.high * norm);
    f.energyNorm = Math.min(1, f.energy * norm);

    // ── Silence ──
    f.isSilent = f.energy < 0.008;

    // ── Spectral flux (sum of positive magnitude changes) ──
    f.spectralFlux = this._spectralFlux();

    // ── Spectral centroid ──
    f.spectralCentroid = this._spectralCentroid();

    // ── Spectral flatness ──
    f.spectralFlatness = this._spectralFlatness();

    // ── Onset detection via spectral flux ──
    f.isOnset = this._detectOnset(f.spectralFlux);

    // ── Beat phase tracking (phase-locked to onsets) ──
    f.bpm = this._trackBPM(f.isOnset, dt);
    this._advanceBeatPhase(dt, f.isOnset);
    f.beatPhase = this._beatPhase;
    f.isBeat = (this._beatPhase < dt / this._beatPeriod); // true near phase 0

    // ── Genre classifier ──
    this._histIdx = (this._histIdx + 1) % 16;
    this._bassHistory[this._histIdx] = f.bassNorm;
    this._midHistory[this._histIdx] = f.midNorm;
    this._highHistory[this._histIdx] = f.highNorm;
    f.genre = this._classifyGenre(f);

    return f;
  }

  /** RMS energy of a frequency band, 0-1 */
  _bandRMS(lo, hi) {
    const data = this.freqData;
    let sumSq = 0;
    let count = 0;
    for (let i = lo; i <= hi && i < data.length; i++) {
      const v = data[i] / 255;
      sumSq += v * v;
      count++;
    }
    return count > 0 ? Math.sqrt(sumSq / count) : 0;
  }

  /** Spectral flux: sum of positive changes between frames */
  _spectralFlux() {
    const cur = this.freqData;
    const prev = this.prevFreqData;
    let flux = 0;
    // Focus on bass+mid range where beats live
    const end = Math.min(this._highRange[1], cur.length);
    for (let i = this._bassRange[0]; i < end; i++) {
      const diff = cur[i] - prev[i];
      if (diff > 0) flux += diff;
    }
    return flux / (end * 255); // normalize
  }

  _spectralCentroid() {
    const data = this.freqData;
    let wSum = 0, total = 0;
    for (let i = 0; i < data.length; i++) {
      wSum += i * data[i];
      total += data[i];
    }
    return total > 0 ? (wSum / total) / data.length : 0;
  }

  _spectralFlatness() {
    const data = this.freqData;
    let logSum = 0, linSum = 0, count = 0;
    for (let i = 1; i < data.length; i++) {
      const v = Math.max(data[i], 1) / 255;
      logSum += Math.log(v);
      linSum += v;
      count++;
    }
    if (count === 0 || linSum === 0) return 0;
    const geoMean = Math.exp(logSum / count);
    const ariMean = linSum / count;
    return Math.min(1, geoMean / ariMean);
  }

  /** Onset detection using spectral flux with adaptive threshold */
  _detectOnset(flux) {
    const hist = this._fluxHistory;
    hist[this._fluxIdx % hist.length] = flux;
    this._fluxIdx++;

    const len = Math.min(this._fluxIdx, hist.length);
    let mean = 0;
    for (let i = 0; i < len; i++) mean += hist[i];
    mean /= len;

    let variance = 0;
    for (let i = 0; i < len; i++) {
      const d = hist[i] - mean;
      variance += d * d;
    }
    const std = Math.sqrt(variance / len);

    // Adaptive threshold: mean + 1.5*std, minimum 0.012
    const threshold = mean + Math.max(std * 1.5, 0.012);

    const now = performance.now();
    // Minimum 100ms between onsets (~600 BPM max)
    if (flux > threshold && (now - this._lastOnsetTime) > 100) {
      this._lastOnsetTime = now;
      return true;
    }
    return false;
  }

  /** BPM estimation from onset inter-arrival times */
  _trackBPM(isOnset, dt) {
    if (isOnset) {
      const now = performance.now();
      this._onsetTimes.push(now);
      if (this._onsetTimes.length > 24) this._onsetTimes.shift();
    }

    if (this._onsetTimes.length < 4) return this._bpmSmoothed;

    // Compute all intervals, cluster near expected beat period
    const intervals = [];
    for (let i = 1; i < this._onsetTimes.length; i++) {
      const iv = this._onsetTimes[i] - this._onsetTimes[i - 1];
      if (iv > 200 && iv < 2000) intervals.push(iv); // 30-300 BPM range
    }
    if (intervals.length < 2) return this._bpmSmoothed;

    // Use inter-onset interval histogram approach:
    // Group intervals by whether they're ~1x, ~2x, or ~0.5x of estimated period
    const sorted = intervals.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];

    // Fold longer intervals to find fundamental beat period
    let period = median;
    while (period > 1000) period /= 2;  // >60 BPM
    while (period < 300) period *= 2;   // <200 BPM

    let rawBPM = 60000 / period;
    rawBPM = Math.max(60, Math.min(200, rawBPM));

    // Smooth BPM with faster convergence
    this._bpmSmoothed += (rawBPM - this._bpmSmoothed) * 0.15;
    this._beatPeriod = 60 / this._bpmSmoothed;

    return Math.round(this._bpmSmoothed);
  }

  /** Phase-locked beat phase: advances with time, resets on onset */
  _advanceBeatPhase(dt, isOnset) {
    this._beatPhase += dt / this._beatPeriod;

    if (isOnset) {
      // Soft reset: snap toward 0 to phase-lock
      if (this._beatPhase > 0.5) {
        // We're late — jump forward past the beat
        this._beatPhase = this._beatPhase % 1;
        this._beatPhase *= 0.3; // snap close to 0
      } else {
        // We're early — pull back
        this._beatPhase *= 0.3;
      }
    }

    this._beatPhase = this._beatPhase % 1;
  }

  /** Genre classification using spectral shape + rhythm */
  _classifyGenre(f) {
    if (f.isSilent) return 'waiting';

    // Compute running averages
    let avgBass = 0, avgMid = 0, avgHigh = 0;
    for (let i = 0; i < 16; i++) {
      avgBass += this._bassHistory[i];
      avgMid += this._midHistory[i];
      avgHigh += this._highHistory[i];
    }
    avgBass /= 16; avgMid /= 16; avgHigh /= 16;
    const total = avgBass + avgMid + avgHigh + 0.001;

    const bassRatio = avgBass / total;
    const highRatio = avgHigh / total;
    const bpm = f.bpm;

    // More nuanced classification
    if (bassRatio > 0.45 && bpm >= 85 && bpm <= 115) return 'hip-hop';
    if (bassRatio > 0.42 && bpm >= 118 && bpm <= 150) return 'edm';
    if (highRatio > 0.30 && bpm < 120 && f.spectralFlatness > 0.15) return 'jazz';
    if (bassRatio > 0.38 && bpm >= 60 && bpm < 90) return 'lofi';
    if (bpm >= 90 && bpm <= 140 && bassRatio < 0.45 && bassRatio > 0.25) return 'pop';
    if (bassRatio > 0.40 && bpm >= 140) return 'drum-n-bass';
    return 'freestyle';
  }

  /** Demo mode: synthetic spectrum that simulates real music */
  _updateDemo(dt) {
    this._demoPhase += dt * 2.5;
    const t = this._demoPhase;
    const data = this.freqData;
    const bins = data.length;

    // Simulate a 120 BPM kick+snare pattern
    const beatPhase = (t * 2) % 1;           // 120 BPM
    const kick = Math.pow(Math.max(0, 1 - beatPhase * 8), 2);  // short bass burst
    const snarePhase = ((t * 2) + 0.5) % 1;
    const snare = Math.pow(Math.max(0, 1 - snarePhase * 6), 2);

    for (let i = 0; i < bins; i++) {
      const freq = i / bins;
      const bassCurve = Math.exp(-freq * 8) * (80 + 170 * kick);
      const midCurve = Math.exp(-Math.pow(freq - 0.15, 2) * 30) * (40 + 80 * snare);
      const highShimmer = Math.sin(i * 1.7 + t * 5) * 12 * freq * (0.3 + snare * 0.5);
      const melodySin = Math.sin(freq * 30 + t * 4) * 15 * Math.exp(-freq * 3);
      data[i] = Math.max(0, Math.min(255,
        bassCurve + midCurve + highShimmer + melodySin
      ));
    }
  }

  destroy() {
    this.isActive = false;
    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close();
    }
    // Reset state for re-init
    this.ctx = null;
    this.analyser = null;
    this.stream = null;
    this._peakEnergy = 0.01;
    this._onsetTimes = [];
    this._bpmSmoothed = 120;
    this._beatPhase = 0;
    this._fluxIdx = 0;
  }
}
