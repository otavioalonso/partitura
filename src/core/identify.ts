// Splits a recording into stretches of playing and works out which piece of the
// library each stretch is, by running the follower against every candidate.

import { Follower, NoteKind } from './follower';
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

/** Share of the notes that the score explains as correct notes. */
export function matchShare(score: ScoreModel, notes: PerfNote[]): number {
  if (!notes.length || !score.events.length) return 0;
  const f = new Follower(score);
  for (const n of notes) f.onNote(n.pitch, n.t);
  let matched = 0;
  for (const node of f.bestPath()) if (node.kind === NoteKind.Match || node.kind === NoteKind.Late) matched++;
  return matched / notes.length;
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

/**
 * Which candidate is this stretch? `openId` is the sheet that was open while
 * playing, which counts as evidence but not as proof.
 */
export function identify(
  notes: PerfNote[],
  candidates: Array<{ id: string; score: ScoreModel }>,
  openId: string | null = null,
): Identification {
  // A sample from the start and the middle is enough to tell pieces apart.
  const sample = notes.length <= 320 ? notes : [...notes.slice(0, 160), ...notes.slice(notes.length >> 1, (notes.length >> 1) + 160)];
  let best: string | null = null;
  let bestShare = 0;
  let second = 0;
  for (const c of candidates) {
    let share = notes.length <= 320 ? matchShare(c.score, sample) : (matchShare(c.score, sample.slice(0, 160)) + matchShare(c.score, sample.slice(160))) / 2;
    if (c.id === openId) share = Math.min(1, share + 0.12);
    if (share > bestShare) {
      second = bestShare;
      bestShare = share;
      best = c.id;
    } else if (share > second) second = share;
  }
  // A strong match stands on its own (two editions of one piece both fit);
  // a weaker one must clearly beat the runner-up.
  const accept = bestShare >= 0.6 || (bestShare >= 0.45 && bestShare - second >= 0.1);
  return {
    id: accept ? best : null,
    confidence: bestShare,
    runnerUp: second,
    sure: accept && bestShare >= 0.65 && bestShare - second >= 0.2,
  };
}
