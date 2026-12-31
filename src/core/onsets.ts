// Note onsets from audio: listens for the moment the partials of a piano note
// rise together. It answers "which keys were just struck", not "what is
// sounding", which is all the follower needs. Known weaknesses are handled on
// the follower's side: a struck note can also light up the note an octave or
// a twelfth above it, and a quiet note inside a chord can be missed.

export interface DetectedNote {
  pitch: number;
  /** Onset time in ms from the first sample fed in. */
  t: number;
  /** Rough loudness, 1..127. */
  vel: number;
}

export interface OnsetOptions {
  /** Lowest and highest key to listen for (MIDI numbers). */
  low: number;
  high: number;
}

const HOP = 512;
const LAG = 3;
const HISTORY = 8;
const STANDS_OUT = true;
/** Semitones from a note to its 2nd, 3rd, … 16th partial: where it can imitate a higher note. */
export const HARMONIC_INTERVALS = [12, 19, 24, 28, 31, 34, 36, 38, 40, 43, 44, 46, 47, 48];

function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len >> 1; k++) {
        const a = i + k;
        const b = a + (len >> 1);
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Stiffness of piano strings makes partials sharp; a typical curve over the keyboard. */
function inharmonicity(pitch: number): number {
  return pitch >= 48 ? Math.exp(-9.2 + 0.085 * (pitch - 48)) : 1e-4 * Math.exp(0.03 * (48 - pitch));
}

function partialHz(pitch: number, h: number): number {
  const f0 = 440 * Math.pow(2, (pitch - 69) / 12);
  return h * f0 * Math.sqrt(1 + inharmonicity(pitch) * h * h);
}

interface Key {
  pitch: number;
  /** Expected position of each partial used, in bins of the key's band. */
  pos: Float32Array;
  /** How far a spectral peak may sit from that position. */
  tol: Float32Array;
  weight: Float32Array;
  weightSum: number;
  /** Partial number of each position (1 is the fundamental). */
  harmonic: Int32Array;
}

/** One analysis resolution: long windows tell low notes apart, short ones keep time. */
class Band {
  readonly size: number;
  readonly window: Float32Array;
  readonly re: Float32Array;
  readonly im: Float32Array;
  /** Log magnitudes of the last few frames. */
  readonly log: Float32Array[] = [];
  /** For each bin, the refined position of the peak centred there, or -1. */
  readonly peakPos: Float32Array;
  readonly keys: Key[] = [];
  readonly strength: Float32Array[] = [];
  readonly lastFire: number[] = [];
  /** Frame of each key's last confirmed onset. */
  readonly lastConfirmed: number[] = [];
  logFloor = 0;
  /** Frames to wait before a tone has filled enough of the window to show sharp peaks. */
  readonly delay: number;

  constructor(size: number, readonly binHz: number) {
    this.size = size;
    this.delay = Math.round((0.8 * size) / HOP);
    this.window = new Float32Array(size);
    for (let i = 0; i < size; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
    this.re = new Float32Array(size);
    this.im = new Float32Array(size);
    for (let i = 0; i < HISTORY; i++) this.log.push(new Float32Array(size / 2));
    this.peakPos = new Float32Array(size / 2);
  }

  addKey(pitch: number, maxHz: number): void {
    const pos: number[] = [];
    const tol: number[] = [];
    const weight: number[] = [];
    const harmonic: number[] = [];
    // Partials are used from where neighbouring keys' partials form separate peaks.
    for (let h = 1; h <= 20 && pos.length < 8; h++) {
      const f = partialHz(pitch, h);
      if (f > maxHz) break;
      const spacing = (0.0595 * f) / this.binHz;
      if (spacing < 2.4) continue;
      pos.push(f / this.binHz);
      tol.push(Math.max(0.7, Math.min(3, 0.36 * spacing)));
      weight.push(1 / Math.sqrt(pos.length));
      harmonic.push(h);
    }
    this.keys.push({ pitch, pos: Float32Array.from(pos), tol: Float32Array.from(tol), weight: Float32Array.from(weight), weightSum: weight.reduce((a, b) => a + b, 0), harmonic: Int32Array.from(harmonic) });
    this.lastFire.push(-1e9);
    this.lastConfirmed.push(-1e9);
  }

  finish(): void {
    for (let i = 0; i < 3; i++) this.strength.push(new Float32Array(this.keys.length));
  }

  /** Spectrum of the newest `size` samples of the shared buffer. */
  transform(buffer: Float32Array, end: number, frame: number, peak: { value: number }): Float32Array {
    const { re, im, size } = this;
    const start = end - size;
    for (let i = 0; i < size; i++) {
      re[i] = buffer[start + i] * this.window[i];
      im[i] = 0;
    }
    fft(re, im);
    const log = this.log[frame % HISTORY];
    const half = size / 2;
    let framePeak = 0;
    for (let k = 0; k < half; k++) {
      const m = Math.hypot(re[k], im[k]) / size;
      if (m > framePeak) framePeak = m;
      log[k] = m;
    }
    if (framePeak > peak.value) peak.value = framePeak;
    // Anything 55 dB below the loudest recent sound is floor.
    const floor = peak.value * 0.0018 + 1e-9;
    this.logFloor = Math.log(floor);
    for (let k = 0; k < half; k++) log[k] = Math.log(log[k] + floor);
    // Peaks, with their position refined between bins.
    const pp = this.peakPos;
    pp.fill(-1);
    const min = this.logFloor + 1.6;
    for (let k = 2; k < half - 2; k++) {
      const b = log[k];
      if (b < min || b <= log[k - 1] || b < log[k + 1]) continue;
      // A steady partial falls away steeply two bins to either side; ripples and noise do not.
      if (b - 0.5 * (log[k - 2] + log[k + 2]) < 1.1) continue;
      const a = log[k - 1];
      const c = log[k + 1];
      const d = a - 2 * b + c;
      pp[k] = k + (d < 0 ? (0.5 * (a - c)) / d : 0);
    }
    return log;
  }

  /** Level of the peak nearest to `pos` within `tol` bins, and where it is; level -1e9 when there is none. */
  peakNear(log: Float32Array, pos: number, tol: number): { level: number; bin: number } {
    const centre = Math.round(pos);
    let best = -1;
    let bestD = tol;
    for (let k = centre - 3; k <= centre + 3; k++) {
      if (k < 2 || k >= this.peakPos.length - 2 || this.peakPos[k] < 0) continue;
      const d = Math.abs(this.peakPos[k] - pos);
      if (d <= bestD) {
        bestD = d;
        best = k;
      }
    }
    return best < 0 ? { level: -1e9, bin: centre } : { level: log[best], bin: best };
  }

  levelAround(log: Float32Array, bin: number): number {
    return Math.max(log[bin - 1], log[bin], log[bin + 1]);
  }
}

interface Candidate {
  band: Band;
  index: number;
  pitch: number;
  frame: number;
  strength: number;
  level: number;
  /** Level at each partial just before the onset. */
  pre: Float32Array;
  /** Which partials were found risen and sharp at confirmation (bit per partial). */
  found: number;
  /** Share of the key's partials found. */
  cover: number;
  /** The key was already sounding and seems to have been struck again. */
  restrike: boolean;
  /** How much each found partial rose. */
  rise: Float32Array;
}

export class OnsetDetector {
  readonly sampleRate: number;
  private readonly bands: Band[];
  private readonly buffer: Float32Array;
  private readonly maxSize: number;
  private filled = 0;
  private frame = 0;
  private readonly peak = { value: 1e-7 };
  private pending: Candidate[] = [];

  constructor(sampleRate: number, options: Partial<OnsetOptions> = {}) {
    this.sampleRate = sampleRate;
    const low = options.low ?? 28;
    const high = options.high ?? 100;
    const maxHz = Math.min(7000, sampleRate / 2 - 200);
    // Window sizes are chosen for about 170 ms and 85 ms at any sample rate.
    const long = 2 ** Math.round(Math.log2(sampleRate * 0.17));
    const short = long / 2;
    this.maxSize = long;
    this.buffer = new Float32Array(long);
    const lowBand = new Band(long, sampleRate / long);
    const highBand = new Band(short, sampleRate / short);
    for (let pitch = low; pitch <= high; pitch++) (pitch < 60 ? lowBand : highBand).addKey(pitch, maxHz);
    lowBand.finish();
    highBand.finish();
    this.bands = [lowBand, highBand];
  }

  /** Feed mono samples (any block size). Returns the notes whose onsets were confirmed. */
  process(samples: Float32Array): DetectedNote[] {
    const out: DetectedNote[] = [];
    for (let i = 0; i < samples.length; i++) {
      this.buffer[this.filled++] = samples[i];
      if (this.filled === this.maxSize) {
        this.analyse(out);
        this.buffer.copyWithin(0, HOP);
        this.filled = this.maxSize - HOP;
      }
    }
    return out;
  }

  private analyse(out: DetectedNote[]): void {
    this.peak.value = Math.max(this.peak.value * 0.9996, 1e-7);
    for (const band of this.bands) {
      const log = band.transform(this.buffer, this.maxSize, this.frame, this.peak);
      const cur = band.strength[this.frame % 3];
      if (this.frame < LAG) {
        cur.fill(0);
        continue;
      }
      // Step 1: energy rising at a key's partials. Cheap and early, but it also
      // fires for neighbouring keys, because a tone that has only just begun is
      // smeared across the spectrum.
      const before = band.log[(this.frame - LAG) % HISTORY];
      const before2 = band.log[(this.frame - LAG + 1) % HISTORY];
      const min = band.logFloor + 1.6;
      for (let ki = 0; ki < band.keys.length; ki++) {
        const key = band.keys[ki];
        const n = key.pos.length;
        let covered = 0;
        let sum = 0;
        let firstTwo = false;
        let risen = 0;
        for (let h = 0; h < n; h++) {
          const bin = Math.round(key.pos[h]);
          const now = band.levelAround(log, bin);
          if (now < min) continue;
          const rise = now - Math.max(band.levelAround(before, bin), band.levelAround(before2, bin));
          if (rise > 0.45) {
            covered += key.weight[h];
            sum += key.weight[h] * Math.min(rise, 3);
            if (h < 2) firstTwo = true;
            risen++;
          }
        }
        // A fresh note lifts most of its partials; a key struck again while it
        // still sounds mainly restores the upper ones.
        cur[ki] = n > 0 && ((firstTwo && covered >= 0.5 * key.weightSum) || (risen >= 2 && covered >= 0.2 * key.weightSum)) ? sum / key.weightSum : 0;
      }
      const prev = band.strength[(this.frame + 2) % 3];
      const prev2 = band.strength[(this.frame + 1) % 3];
      for (let ki = 0; ki < band.keys.length; ki++) {
        const s = prev[ki];
        if (s > 0.2 && s >= prev2[ki] && s > cur[ki] && this.frame - 1 - band.lastFire[ki] > 6) {
          band.lastFire[ki] = this.frame - 1;
          const key = band.keys[ki];
          const pre = new Float32Array(key.pos.length);
          for (let h = 0; h < pre.length; h++) {
            const bin = Math.round(key.pos[h]);
            pre[h] = Math.max(band.levelAround(before, bin), band.levelAround(before2, bin));
          }
          this.pending.push({ band, index: ki, pitch: key.pitch, frame: this.frame - 1, strength: s, level: 0, pre, found: 0, cover: 0, restrike: false, rise: new Float32Array(key.pos.length) });
        }
      }
    }
    this.confirm(out);
    this.frame++;
  }

  /**
   * Step 2, once the tones have filled enough of the analysis window to show
   * sharp peaks. Everything that fired at one moment is judged together: the
   * best-supported key is accepted first, and each further key must bring
   * partials that the accepted ones do not already account for.
   */
  private confirm(out: DetectedNote[]): void {
    if (!this.pending.length) return;
    const first = this.pending[0].frame;
    const group = this.pending.filter((c) => c.frame - first <= 3);
    const delay = group.reduce((a, c) => Math.max(a, c.band.delay), 0);
    if (this.frame - first < delay) return;
    this.pending = this.pending.filter((c) => !group.includes(c));

    let real = group.filter((c) => this.settled(c));
    // A key an octave or a twelfth below a struck note shares that note's
    // partials. It is only real if its other partials rose just as clearly.
    real = real.filter((q) => {
      const key = q.band.keys[q.index];
      for (const p of real) {
        if (p.restrike || !HARMONIC_INTERVALS.includes(p.pitch - q.pitch)) continue;
        let own = 0;
        let total = 0;
        for (let h = 0; h < key.pos.length; h++) {
          if (!(q.found & (1 << h))) continue;
          total += q.rise[h];
          if (!this.hasPartialAt(p.pitch, key.pos[h] * q.band.binHz, q.band.binHz)) own += q.rise[h];
        }
        if (own < 0.35 * total) return false;
      }
      return true;
    });
    // A burst on very many keys at once is a knock or a consonant, not music.
    if (real.length > 24) return;
    // Lowest first: a note's partials lie above it, so lower notes explain higher candidates, never the reverse.
    real.sort((x, y) => Number(x.restrike) - Number(y.restrike) || x.pitch - y.pitch);
    const accepted: Candidate[] = [];
    for (const c of real) {
      const key = c.band.keys[c.index];
      let own = 0;
      let ownCount = 0;
      for (let h = 0; h < key.pos.length; h++) {
        if (!(c.found & (1 << h))) continue;
        const f = key.pos[h] * c.band.binHz;
        if (!accepted.some((a) => a.pitch < c.pitch && this.hasPartialAt(a.pitch, f, c.band.binHz))) {
          own += key.weight[h];
          ownCount++;
        }
      }
      const enough = c.restrike ? ownCount >= 3 : own >= 0.3 * key.weightSum && (ownCount >= 2 || key.pos.length <= 3);
      // A key whose partials all belong to a lower note can still be real if they clearly stand out.
      const standsOut = !c.restrike && accepted.some((a) => a.pitch < c.pitch && HARMONIC_INTERVALS.includes(c.pitch - a.pitch)) && !accepted.some((a) => a.pitch < c.pitch && this.explainedBy(c, a.pitch));
      if (enough || (accepted.length > 0 && standsOut && STANDS_OUT)) accepted.push(c);
    }
    accepted.sort((x, y) => x.pitch - y.pitch);
    for (const c of accepted) {
      c.band.lastConfirmed[c.index] = c.frame;
      // The energy starts to rise as soon as the onset enters the end of the window.
      const t = ((this.maxSize + c.frame * HOP) / this.sampleRate) * 1000 - 48;
      out.push({ pitch: c.pitch, t: Math.max(0, t), vel: Math.max(1, Math.min(127, Math.round(18 * c.level - 20))) });
    }
  }

  /** Does the note have a partial close to this frequency? */
  private hasPartialAt(pitch: number, f: number, binHz: number): boolean {
    const f0 = partialHz(pitch, 1);
    if (f < f0 * 0.9) return false;
    const B = inharmonicity(pitch);
    let n = Math.max(1, Math.round(f / f0));
    for (let step = 0; step < 3; step++) {
      const next = Math.max(1, Math.round(f / (f0 * Math.sqrt(1 + B * n * n))));
      if (next === n) break;
      n = next;
    }
    if (n > 60) return true;
    const tol = Math.max(0.7 * binHz, Math.min(3 * binHz, 0.36 * 0.0595 * f));
    return Math.abs(partialHz(pitch, n) - f) <= tol;
  }

  /**
   * Are there sharp peaks where this key's partials belong, louder than before
   * the onset? Also measures their level. Odd-numbered partials must take part:
   * with only the even ones this would be the note an octave higher.
   */
  private settled(c: Candidate): boolean {
    const band = c.band;
    const log = band.log[this.frame % HISTORY];
    const key = band.keys[c.index];
    let present = 0;
    let sounding = 0;
    let soundingFirstTwo = false;
    let firstTwo = false;
    let odd = 0;
    let oddAll = 0;
    let oddCount = 0;
    let level = 0;
    let count = 0;
    let risen = 0;
    let common = 0;
    let strong = 0;
    c.found = 0;
    for (let h = 0; h < key.pos.length; h++) {
      const isOdd = key.harmonic[h] % 2 === 1;
      if (isOdd) {
        oddAll += key.weight[h];
        oddCount++;
      }
      const pk = band.peakNear(log, key.pos[h], key.tol[h]);
      if (pk.level <= band.logFloor + 2.0) continue;
      sounding += key.weight[h];
      if (h < 2) soundingFirstTwo = true;
      if (count < 3) {
        level += pk.level - band.logFloor;
        count++;
      }
      c.rise[h] = 0;
      if (pk.level - c.pre[h] > 0.4) {
        c.rise[h] = Math.min(3, pk.level - c.pre[h]);
        present += key.weight[h];
        c.found |= 1 << h;
        risen++;
        // Greatest common divisor of the numbers of the partials that rose clearly.
        // (A slight rise can be a ringing string wavering; it proves nothing.)
        if (c.rise[h] >= 0.9) {
          strong++;
          let a = common;
          let b = key.harmonic[h];
          while (b) [a, b] = [b, a % b];
          common = a;
        }
        if (h < 2) firstTwo = true;
        if (isOdd) odd += key.weight[h];
      }
    }
    c.level = count ? level / count : 0;
    c.cover = present / key.weightSum;
    // If only every second (or third, …) partial rose, the note struck is the one an octave (or twelfth, …) higher.
    if (common > 1) return false;
    void risen;
    if (firstTwo && present >= 0.5 * key.weightSum && (oddCount < 2 || odd >= 0.4 * oddAll)) {
      c.restrike = false;
      return true;
    }
    // Struck again while still sounding: the whole note is there, and some partials jumped.
    c.restrike = true;
    return soundingFirstTwo && sounding >= 0.7 * key.weightSum && strong >= 3 && c.frame - c.band.lastConfirmed[c.index] > 14;
  }

  /**
   * Is the candidate just the partials of a lower note struck at the same
   * moment? True when its partials fall on the lower note's partials and do
   * not stand out above that note's neighbouring partials.
   */
  private explainedBy(c: Candidate, lower: number): boolean {
    const band = c.band;
    const log = band.log[this.frame % HISTORY];
    const key = band.keys[c.index];
    const f0 = partialHz(lower, 1);
    let found = 0;
    let coincide = 0;
    let excess = 0;
    let count = 0;
    const tolFor = (f: number) => Math.max(0.7, Math.min(3, (0.36 * 0.0595 * f) / band.binHz));
    for (let h = 0; h < key.pos.length; h++) {
      if (!(c.found & (1 << h))) continue;
      found += key.weight[h];
      const f = key.pos[h] * band.binHz;
      // Nearest partial of the lower note.
      let n = Math.max(1, Math.round(f / f0));
      for (let step = 0; step < 3; step++) {
        const next = Math.max(1, Math.round(f / (f0 * Math.sqrt(1 + inharmonicity(lower) * n * n))));
        if (next === n) break;
        n = next;
      }
      if (n > 60 || Math.abs(partialHz(lower, n) / band.binHz - key.pos[h]) > tolFor(f)) continue;
      coincide += key.weight[h];
      const own = band.peakNear(log, key.pos[h], key.tol[h]).level;
      let around = 0;
      let sides = 0;
      for (const side of [n - 1, n + 1]) {
        if (side < 1) continue;
        const fs = partialHz(lower, side);
        const pos = fs / band.binHz;
        if (pos < 3 || pos > band.peakPos.length - 4) continue;
        // Skip neighbours that are also partials of the candidate itself.
        let shared = false;
        for (let g = 0; g < key.pos.length; g++) if (Math.abs(key.pos[g] - pos) <= tolFor(fs)) shared = true;
        if (shared) continue;
        const pk = band.peakNear(log, pos, tolFor(fs));
        around += pk.level > -1e8 ? pk.level : band.logFloor;
        sides++;
      }
      if (sides) {
        excess += own - around / sides;
        count++;
      }
    }
    if (found === 0 || coincide < 0.7 * found) return false;
    return count === 0 || excess / count < 1.8;
  }
}
