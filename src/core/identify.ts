// Splits a recording into stretches of playing and works out which piece of the
// library each stretch is, by running the follower against the likely candidates.

import { Follower, NoteKind, type FollowerParams } from './follower';
import type { PerfNote, ScoreModel } from './types';

export interface Stretch {
  /** Index range into the recording's notes, end exclusive. */
  from: number;
  to: number;
  startT: number;
  endT: number;
}

/** Stretches are separated by silences longer than `gapMs`. */
export function splitStretches(notes: PerfNote[], gapMs = 12000, minNotes = 12): Stretch[] {
  const out: Stretch[] = [];
  let from = 0;
  for (let i = 1; i <= notes.length; i++) {
    if (i === notes.length || notes[i].t - notes[i - 1].t > gapMs) {
      if (i - from >= minNotes) out.push({ from, to: i, startT: notes[from].t, endT: notes[i - 1].t + (notes[i - 1].dur ?? 0) });
      from = i;
    }
  }
  return out;
}

export interface Fit {
  /** Share of the notes that the score explains as correct notes. */
  share: number;
  /** Cost per note of the best explanation; lower fits better. */
  cost: number;
}

export function fit(score: ScoreModel, notes: PerfNote[], params: Partial<FollowerParams> = {}): Fit {
  if (!notes.length || !score.events.length) return { share: 0, cost: Infinity };
  const f = new Follower(score, params);
  for (const n of notes) f.onNote(n.pitch, n.t);
  let matched = 0;
  for (const node of f.bestPath()) if (node.kind === NoteKind.Match || node.kind === NoteKind.Late) matched++;
  return { share: matched / notes.length, cost: f.totalCost / notes.length };
}

/** Share of the notes that the score explains as correct notes. */
export function matchShare(score: ScoreModel, notes: PerfNote[]): number {
  return fit(score, notes).share;
}

// Runs of three pitches that follow each other in a score, for a quick first
// look. Kept for both hands together and for each hand alone, so one-hand
// practice is recognised too.
const tripleSets = new WeakMap<ScoreModel, Set<number>>();

function triplesOf(score: ScoreModel): Set<number> {
  let set = tripleSets.get(score);
  if (set) return set;
  set = new Set();
  const lanes: number[][][] = [[], [], []];
  for (const e of score.events) {
    const all = e.notes.map((i) => score.notes[i]);
    lanes[0].push(all.map((n) => n.pitch));
    const upper = all.filter((n) => n.staff <= 1).map((n) => n.pitch);
    const lower = all.filter((n) => n.staff > 1).map((n) => n.pitch);
    if (upper.length) lanes[1].push(upper);
    if (lower.length) lanes[2].push(lower);
  }
  for (const lane of lanes) {
    for (let i = 0; i + 2 < lane.length; i++) {
      for (const a of lane[i].slice(0, 4)) for (const b of lane[i + 1].slice(0, 4)) for (const c of lane[i + 2].slice(0, 4)) set.add((a * 128 + b) * 128 + c);
    }
    // Two notes of one chord followed by the next event, and the reverse.
    for (let i = 0; i + 1 < lane.length; i++) {
      for (const a of lane[i].slice(0, 4)) {
        for (const b of lane[i].slice(0, 4)) {
          if (a === b) continue;
          for (const c of lane[i + 1].slice(0, 4)) {
            set.add((a * 128 + b) * 128 + c);
            set.add((c * 128 + a) * 128 + b);
          }
        }
      }
    }
  }
  tripleSets.set(score, set);
  return set;
}

/** Share of consecutive played pitch triples that occur somewhere in the score. */
function tripleCoverage(score: ScoreModel, notes: PerfNote[]): number {
  const set = triplesOf(score);
  let hit = 0;
  for (let i = 2; i < notes.length; i++) if (set.has((notes[i - 2].pitch * 128 + notes[i - 1].pitch) * 128 + notes[i].pitch)) hit++;
  return notes.length > 2 ? hit / (notes.length - 2) : 0;
}

export interface Identification {
  /** Key of the best candidate, or null when nothing fits. */
  id: string | null;
  /** Share of sampled notes the best candidate explains. */
  confidence: number;
  runnerUp: number;
  /** True when the match is good enough to accept without asking. */
  sure: boolean;
}

const SHORTLIST = 6;

/** For diagnostics: the candidates the last call looked at closely. */
export const lastShortlist: string[] = [];

/**
 * Which candidate is this stretch? `openId` is the sheet that was open while
 * playing, which counts as evidence but not as proof.
 */
export function identify(
  notes: PerfNote[],
  candidates: Array<{ id: string; score: ScoreModel }>,
  openId: string | null = null,
  params: Partial<FollowerParams> = {},
): Identification {
  // A sample from the start and the middle is enough to tell pieces apart.
  const parts = notes.length <= 320 ? [notes] : [notes.slice(0, 160), notes.slice(notes.length >> 1, (notes.length >> 1) + 160)];

  // A quick look narrows a large library down before the follower is run.
  let pool = candidates;
  if (candidates.length > SHORTLIST) {
    const ranked = candidates
      .map((c) => ({ c, quick: parts.reduce((a, p) => a + tripleCoverage(c.score, p), 0) / parts.length }))
      .sort((a, b) => b.quick - a.quick);
    // Near-ties with the leader (sets of similar exercises) all get a closer look.
    pool = ranked.filter((r, i) => i < SHORTLIST || (i < 2 * SHORTLIST && r.quick >= ranked[0].quick - 0.1)).map((r) => r.c);
    const open = candidates.find((c) => c.id === openId);
    if (open && !pool.includes(open)) pool.push(open);
  }

  lastShortlist.length = 0;
  lastShortlist.push(...pool.map((c) => c.id));
  const results = pool.map((c) => {
    const fits = parts.map((p) => fit(c.score, p, params));
    let share = fits.reduce((a, f) => a + f.share, 0) / fits.length;
    if (c.id === openId) share = Math.min(1, share + 0.12);
    return { id: c.id, share, cost: fits.reduce((a, f) => a + f.cost, 0) / fits.length };
  });
  if (!results.length) return { id: null, confidence: 0, runnerUp: 0, sure: false };
  const topShare = Math.max(...results.map((r) => r.share));
  // Similar pieces (exercises on the same few notes) can explain nearly as many
  // notes; among those, the one that needs the fewest excuses wins.
  const close = results.filter((r) => r.share >= topShare - 0.08).sort((a, b) => a.cost - b.cost);
  const best = close[0];
  const second = Math.max(0, ...results.filter((r) => r !== best && !close.includes(r)).map((r) => r.share));
  const rivalCost = close.length > 1 ? close[1].cost : Infinity;
  // A strong match stands on its own (two editions of one piece both fit);
  // a weaker one must clearly beat the runner-up.
  const accept = best.share >= 0.6 || (best.share >= 0.45 && best.share - second >= 0.1);
  return {
    id: accept ? best.id : null,
    confidence: best.share,
    runnerUp: second,
    sure: accept && best.share >= 0.65 && best.share - second >= 0.2 && rivalCost - best.cost > 0.15,
  };
}
