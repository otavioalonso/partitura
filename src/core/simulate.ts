// Simulated pianist: turns a score into a played recording with the kinds of
// deviation real practice has, and keeps the ground truth for every note so the
// follower and the analysis can be measured.

import type { PerfNote, ScoreModel } from './types';

export interface SimOptions {
  seed: number;
  /** Tempo relative to the score's marking. */
  tempoScale: number;
  /** Size of gradual tempo wander (log units per beat). */
  tempoDrift: number;
  /** Random timing error per note, ms. */
  jitterMs: number;
  /** Spread of notes within a chord, ms. */
  chordSpreadMs: number;
  /** Typical offset between the hands, ms. */
  handAsyncMs: number;
  wrongRate: number;
  omitRate: number;
  extraRate: number;
  /** Chance per event of a hesitation before it. */
  hesitateRate: number;
  /** Chance per event of playing it twice. */
  stutterRate: number;
  /** Chance per measure of stopping and restarting somewhere. */
  restartRate: number;
  maxRestarts: number;
  hands: 'both' | 'right' | 'left';
  playRepeats: boolean;
  /** Measure to start from. */
  startMeasure: number;
  /** Stop after this many measures have been played (counting replays). */
  maxMeasures: number;
}

export const SIM_DEFAULTS: SimOptions = {
  seed: 1,
  tempoScale: 1,
  tempoDrift: 0.02,
  jitterMs: 14,
  chordSpreadMs: 18,
  handAsyncMs: 15,
  wrongRate: 0,
  omitRate: 0,
  extraRate: 0,
  hesitateRate: 0,
  stutterRate: 0,
  restartRate: 0,
  maxRestarts: 40,
  hands: 'both',
  playRepeats: false,
  startMeasure: 0,
  maxMeasures: 100000,
};

export interface SimNote extends PerfNote {
  /** Score note intended, or -1 for an extra note. */
  truthNote: number;
  /** Score event the pianist was playing. */
  truthEvent: number;
  truth: 'ok' | 'wrong' | 'extra';
  /** True for the first note after a restart or skip. */
  afterJump: boolean;
  /** Second playing of an event that was immediately repeated. */
  stutter: boolean;
}

export interface SimResult {
  notes: SimNote[];
  /** Score notes left out although the hand was playing: [pass, note]. */
  omitted: Array<{ pass: number; note: number }>;
  /** Number of restarts and skips taken. */
  jumps: number;
  durationMs: number;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function simulate(score: ScoreModel, options: Partial<SimOptions> = {}): SimResult {
  const o = { ...SIM_DEFAULTS, ...options };
  const rnd = mulberry32(o.seed);
  const gauss = () => {
    let u = 0;
    while (u === 0) u = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };

  const notes: SimNote[] = [];
  const omitted: Array<{ pass: number; note: number }> = [];
  const baseMs = 60000 / (score.tempoQpm * o.tempoScale);
  let logDev = 0;
  let t = 500;
  let m = Math.max(0, Math.min(score.measures.length - 1, o.startMeasure));
  let jumps = 0;
  let pass = 0;
  let played = 0;
  let afterJump = false;
  const repeatsTaken = new Set<number>();
  const staffWanted = (staff: number) => o.hands === 'both' || (o.hands === 'right' ? staff <= 1 : staff > 1);

  while (m < score.measures.length && played < o.maxMeasures) {
    const mm = score.measures[m];
    let beatCursor = mm.startBeat;
    for (let e = mm.firstEvent; e < mm.endEvent; e++) {
      const ev = score.events[e];
      const repeats = rnd() < o.stutterRate ? 2 : 1;
      for (let rep = 0; rep < repeats; rep++) {
        // Time advances by the notated distance at the wandering tempo.
        logDev = logDev * 0.995 + gauss() * o.tempoDrift * Math.sqrt(Math.max(0.05, ev.beat - beatCursor));
        t += (ev.beat - beatCursor) * baseMs * Math.exp(logDev);
        beatCursor = ev.beat;
        if (rep > 0) t += baseMs * (0.3 + rnd() * 0.5);
        if (rnd() < o.hesitateRate) t += baseMs * (0.6 + rnd() * 2.5);
        const handOffset = gauss() * o.handAsyncMs;
        for (const ni of ev.notes) {
          const sn = score.notes[ni];
          if (!staffWanted(sn.staff)) continue;
          if (rnd() < o.omitRate) {
            omitted.push({ pass, note: ni });
            continue;
          }
          let pitch = sn.pitch;
          let truth: SimNote['truth'] = 'ok';
          if (rnd() < o.wrongRate) {
            const r = rnd();
            const delta = r < 0.45 ? 1 : r < 0.8 ? 2 : r < 0.9 ? 12 : 3 + Math.floor(rnd() * 5);
            pitch += rnd() < 0.5 ? delta : -delta;
            truth = 'wrong';
          }
          const nt = t + gauss() * o.jitterMs + rnd() * o.chordSpreadMs + (sn.staff > 1 ? handOffset : 0);
          notes.push({
            t: nt,
            pitch,
            vel: Math.max(20, Math.min(120, Math.round(70 + gauss() * 10))),
            truthNote: ni,
            truthEvent: e,
            truth,
            afterJump,
            stutter: rep > 0,
          });
          afterJump = false;
          if (rnd() < o.extraRate) {
            const near = rnd() < 0.7;
            notes.push({
              t: nt + (near ? rnd() * 25 : rnd() * 120),
              pitch: near ? pitch + (rnd() < 0.5 ? 1 : -1) : 36 + Math.floor(rnd() * 48),
              vel: 40,
              truthNote: -1,
              truthEvent: e,
              truth: 'extra',
              afterJump: false,
              stutter: false,
            });
          }
        }
      }
    }
    t += (mm.startBeat + mm.durBeats - beatCursor) * baseMs * Math.exp(logDev);
    played++;

    // Stop and restart somewhere?
    if (jumps < o.maxRestarts && rnd() < o.restartRate) {
      const r = rnd();
      let target: number;
      if (r < 0.4) target = m;
      else if (r < 0.7) target = m - 1 - Math.floor(rnd() * 2);
      else if (r < 0.9) target = Math.floor(m / 4) * 4;
      else if (r < 0.95) target = 0;
      else target = m + 2 + Math.floor(rnd() * 3);
      target = Math.max(0, Math.min(score.measures.length - 1, target));
      t += 400 + rnd() * 2600;
      m = target;
      jumps++;
      pass++;
      afterJump = true;
      continue;
    }
    if (o.playRepeats) {
      const jump = score.jumps.find((j) => j.fromMeasure === m && j.toMeasure <= m && !repeatsTaken.has(m));
      if (jump) {
        repeatsTaken.add(m);
        m = jump.toMeasure;
        continue;
      }
    }
    m++;
  }

  notes.sort((a, b) => a.t - b.t);
  return { notes, omitted, jumps, durationMs: t };
}

/** Ready-made practice styles for the harness and the demo mode. */
export const SIM_PROFILES: Record<string, Partial<SimOptions>> = {
  clean: {},
  expressive: { tempoDrift: 0.06, jitterMs: 22, chordSpreadMs: 35, handAsyncMs: 30, hesitateRate: 0.02 },
  typical: { tempoScale: 0.8, wrongRate: 0.03, omitRate: 0.02, extraRate: 0.015, hesitateRate: 0.04, stutterRate: 0.01, restartRate: 0.08, tempoDrift: 0.04 },
  rough: { tempoScale: 0.6, wrongRate: 0.08, omitRate: 0.06, extraRate: 0.04, hesitateRate: 0.1, stutterRate: 0.04, restartRate: 0.2, tempoDrift: 0.06, jitterMs: 25 },
  rightHand: { tempoScale: 0.8, hands: 'right', wrongRate: 0.03, omitRate: 0.01, hesitateRate: 0.04, restartRate: 0.08 },
  leftHand: { tempoScale: 0.8, hands: 'left', wrongRate: 0.03, omitRate: 0.01, hesitateRate: 0.04, restartRate: 0.08 },
  fast: { tempoScale: 1.4, wrongRate: 0.04, omitRate: 0.04, extraRate: 0.02, tempoDrift: 0.04 },
  slow: { tempoScale: 0.4, wrongRate: 0.02, hesitateRate: 0.08, restartRate: 0.1 },
};
