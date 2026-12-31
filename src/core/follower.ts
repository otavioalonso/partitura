// Score follower.
//
// Keeps many hypotheses about where the player is in the score, each with its
// own running cost, tempo estimate and memory of which chord notes were played.
// Every played note is explained by each hypothesis as a correct note, a wrong
// note, an extra note or a late note, or by moving on (skipping notes), jumping
// (restart) or giving up for a while ("lost"). The cheapest explanation wins,
// and because each hypothesis remembers its whole path, the best path at the end
// of a recording is the hindsight alignment.
//
// Costs are negative log-probabilities in spirit: 0 is "as expected".

import type { ScoreModel } from './types';

export interface FollowerParams {
  /** Wrong pitch a semitone or tone away from the expected note. */
  subNear: number;
  /** Wrong octave. */
  subOctave: number;
  /** Unexplained extra note. */
  extra: number;
  /** Extra note next to an ornamented note (trill, mordent). */
  extraOrnament: number;
  /** Striking again a chord note that was already played. */
  restrike: number;
  /** Leaving a note unplayed, for a hand that is playing. */
  omit: number;
  omitGrace: number;
  /** Additional cost for skipping a whole event. */
  skipEvent: number;
  /** Largest accumulated skip cost when looking ahead for the next event. */
  maxSkip: number;
  /** Largest number of events to look ahead. */
  maxSpan: number;
  /** Late note belonging to the event just left. */
  late: number;
  /** Spread of log(actual/expected interval) considered normal. */
  timingSigma: number;
  timingCapSlow: number;
  timingCapFast: number;
  /** Relative weight of being slow versus fast (hesitating is common). */
  timingSlowWeight: number;
  /** Jumping somewhere else in the piece. */
  jump: number;
  /** Lowest jump cost, reached after a long pause. */
  jumpMin: number;
  /** Following a repeat sign or an ending. */
  structural: number;
  /** Giving up following, and each note while lost. */
  toLost: number;
  lost: number;
  fromLost: number;
  /** Hypotheses this much worse than the best are dropped. */
  beam: number;
  /** How fast the estimate of "is this hand playing" adapts. */
  presenceRate: number;
  presenceFloor: number;
  /** Base window in ms within which chord notes count as together. */
  chordWindowMs: number;
  /**
   * Extra note that sits a harmonic interval (octave, twelfth, …) above a note
   * of the current chord. Heard through a microphone, a struck note's own
   * partials can pass for such a note.
   */
  ghostExtra: number;
  /**
   * Share of the usual cost for missing a note that sits a harmonic interval
   * above another note of its chord, where a microphone often cannot hear it.
   */
  shadowOmit: number;
}

export const DEFAULT_PARAMS: FollowerParams = {
  subNear: 3.0,
  subOctave: 3.6,
  extra: 4.5,
  extraOrnament: 0.8,
  restrike: 3.5,
  omit: 3.0,
  omitGrace: 0.3,
  skipEvent: 1.0,
  maxSkip: 16,
  maxSpan: 48,
  late: 1.0,
  timingSigma: 0.3,
  timingCapSlow: 1.5,
  timingCapFast: 4.0,
  timingSlowWeight: 0.6,
  jump: 9.0,
  jumpMin: 3.0,
  structural: 0.7,
  toLost: 4.0,
  lost: 3.0,
  fromLost: 4.0,
  beam: 16,
  presenceRate: 0.3,
  presenceFloor: 0.02,
  chordWindowMs: 90,
  ghostExtra: 4.5,
  shadowOmit: 1,
};

/**
 * Settings for notes heard through a microphone, where many struck notes go
 * unheard and partials of struck notes are heard as notes. Tuned on rendered
 * piano audio (scripts/mic-harness.ts).
 */
export const MIC_PARAMS: FollowerParams = {
  ...DEFAULT_PARAMS,
  extra: 2.4,
  restrike: 1.6,
  ghostExtra: 1.2,
  omit: 0.5,
  shadowOmit: 0.5,
  skipEvent: 0.5,
  subNear: 2.5,
  subOctave: 1.2,
  late: 0.6,
  chordWindowMs: 130,
  timingSigma: 0.32,
  maxSkip: 12,
};

export const enum NoteKind {
  /** Correct note of the current event. */
  Match = 1,
  /** Wrong pitch played in place of a score note. */
  Wrong = 2,
  /** Extra note with no counterpart. */
  Extra = 3,
  /** Correct note that arrived after the player had moved on. */
  Late = 4,
  /** Played while the follower was lost. */
  Unfollowed = 5,
}

export const enum MoveKind {
  Stay = 0,
  Advance = 1,
  Jump = 2,
  /** Followed a repeat sign or ending. */
  Structural = 3,
  /** Picked up again after being lost, or the very first note. */
  Locate = 4,
  Lost = 5,
}

/** One step of a hypothesis' history. */
export interface PathNode {
  prev: PathNode | null;
  /** Index of the played note this step explains. */
  step: number;
  /** Score event the hypothesis is at after this note, or -1 while lost. */
  event: number;
  kind: NoteKind;
  move: MoveKind;
  /** Score note this played note corresponds to, or -1. */
  note: number;
}

export interface FollowerState {
  /** Number of notes heard so far. */
  step: number;
  /** Best estimate of the current score event, or -1 before the first match. */
  event: number;
  /** True while the best explanation is "not following the score". */
  lost: boolean;
  /** 0..1, share of belief on the best position's neighbourhood. */
  confidence: number;
  /** Share of recent notes that matched along the best path. */
  lock: number;
  /** Estimated tempo at the best position. */
  msPerBeat: number;
  /** When the current event was entered. */
  enteredAt: number;
  /** How the last note was explained. */
  kind: NoteKind;
  move: MoveKind;
  note: number;
}

export interface PositionHint {
  /** Events in [from, to) are the most likely place to start. */
  fromEvent: number;
  toEvent: number;
}

const INF = Infinity;

export class Follower {
  readonly score: ScoreModel;
  readonly params: FollowerParams;

  private readonly M: number;
  private readonly beat: Float64Array;
  private readonly measureOf: Int32Array;
  private readonly isMeasureStart: Uint8Array;
  private readonly isSectionStart: Uint8Array;
  private readonly evNotes: number[][];
  private readonly evPitches: number[][];
  private readonly evStaff: number[][];
  private readonly evGrace: boolean[][];
  private readonly evOrnament: boolean[];
  /** Per event and note: it sits a harmonic interval above another note of the event. */
  private readonly evShadow: boolean[][];
  private readonly evArpeggio: boolean[];
  private readonly evHasStaff: Array<[boolean, boolean]>;
  /** Beats until the next event, for chord windows and extrapolation. */
  private readonly gapBeats: Float64Array;
  private readonly pitchEvents: Map<number, number[]>;
  /** For each measure, measures playing may continue at (repeats, endings). */
  private readonly jumpsFrom: Map<number, number[]>;

  // Current hypotheses.
  private cost: Float64Array;
  private tau: Float64Array;
  private logS: Float64Array;
  private nUpd: Float32Array;
  private mask: Int32Array;
  private prevEv: Int32Array;
  private prevMask: Int32Array;
  private run: Float32Array;
  /** Per hypothesis: how much the upper and lower staff are taking part. */
  private pres0: Float32Array;
  private pres1: Float32Array;
  private node: Array<PathNode | null>;
  private active: number[] = [];

  // Next step's buffers.
  private cost2: Float64Array;
  private tau2: Float64Array;
  private logS2: Float64Array;
  private nUpd2: Float32Array;
  private mask2: Int32Array;
  private prevEv2: Int32Array;
  private prevMask2: Int32Array;
  private run2: Float32Array;
  private pres0b: Float32Array;
  private pres1b: Float32Array;
  private candPrev: Array<PathNode | null>;
  private candKind: Uint8Array;
  private candMove: Uint8Array;
  private candNote: Int32Array;
  private touched: number[] = [];

  private costLost = 0;
  private nodeLost: PathNode | null = null;

  private stepCount = 0;
  /** Cost of the best explanation of everything heard so far. */
  private total = 0;
  private lastT = -1;
  private fresh = true;
  private hint: PositionHint | null = null;
  /** Last position the best path was at, for restart priors. */
  private anchor = 0;
  /** True until the anchor is a position the follower has locked onto. */
  private anchorTentative = true;
  private anchorLogS: number;
  private best = -1;
  private bestIsLost = true;
  private state: FollowerState;

  constructor(score: ScoreModel, params: Partial<FollowerParams> = {}, initialMsPerBeat?: number) {
    this.score = score;
    this.params = { ...DEFAULT_PARAMS, ...params };
    const M = (this.M = score.events.length);

    this.beat = new Float64Array(M);
    this.measureOf = new Int32Array(M);
    this.isMeasureStart = new Uint8Array(M);
    this.isSectionStart = new Uint8Array(M);
    this.gapBeats = new Float64Array(M);
    this.evNotes = new Array(M);
    this.evPitches = new Array(M);
    this.evStaff = new Array(M);
    this.evGrace = new Array(M);
    this.evOrnament = new Array(M);
    this.evShadow = new Array(M);
    this.evArpeggio = new Array(M);
    this.evHasStaff = new Array(M);
    this.pitchEvents = new Map();

    for (let j = 0; j < M; j++) {
      const ev = score.events[j];
      this.beat[j] = ev.beat;
      this.measureOf[j] = ev.measure;
      // Keep at most 31 notes per event so the played-notes mask fits an int.
      const idx = ev.notes.slice(0, 31);
      this.evNotes[j] = idx;
      this.evPitches[j] = idx.map((i) => score.notes[i].pitch);
      this.evStaff[j] = idx.map((i) => (score.notes[i].staff <= 1 ? 0 : 1));
      this.evGrace[j] = idx.map((i) => score.notes[i].grace);
      this.evOrnament[j] = idx.some((i) => score.notes[i].ornament);
      this.evShadow[j] = this.evPitches[j].map((a) => this.evPitches[j].some((b) => [12, 19, 24, 28, 31].includes(a - b)));
      this.evArpeggio[j] = ev.arpeggio;
      this.evHasStaff[j] = [this.evStaff[j].includes(0), this.evStaff[j].includes(1)];
      for (const p of new Set(this.evPitches[j])) {
        const list = this.pitchEvents.get(p);
        if (list) list.push(j);
        else this.pitchEvents.set(p, [j]);
      }
    }
    for (let j = 0; j < M; j++) {
      const mm = score.measures[this.measureOf[j]];
      const next = j + 1 < M ? this.beat[j + 1] : mm.startBeat + mm.durBeats;
      this.gapBeats[j] = Math.max(0.02, next - this.beat[j]);
    }
    for (const mm of score.measures) {
      if (mm.firstEvent < mm.endEvent) {
        this.isMeasureStart[mm.firstEvent] = 1;
        if (mm.index === 0 || mm.repeatStart) this.isSectionStart[mm.firstEvent] = 1;
      }
    }
    this.jumpsFrom = new Map();
    for (const j of score.jumps) {
      const list = this.jumpsFrom.get(j.fromMeasure);
      if (list) list.push(j.toMeasure);
      else this.jumpsFrom.set(j.fromMeasure, [j.toMeasure]);
      const target = score.measures[j.toMeasure];
      if (target && target.firstEvent < target.endEvent) this.isSectionStart[target.firstEvent] = 1;
    }

    this.cost = new Float64Array(M).fill(INF);
    this.tau = new Float64Array(M);
    this.logS = new Float64Array(M);
    this.nUpd = new Float32Array(M);
    this.mask = new Int32Array(M);
    this.prevEv = new Int32Array(M).fill(-1);
    this.prevMask = new Int32Array(M);
    this.run = new Float32Array(M);
    this.pres0 = new Float32Array(M);
    this.pres1 = new Float32Array(M);
    this.node = new Array(M).fill(null);
    this.cost2 = new Float64Array(M).fill(INF);
    this.tau2 = new Float64Array(M);
    this.logS2 = new Float64Array(M);
    this.nUpd2 = new Float32Array(M);
    this.mask2 = new Int32Array(M);
    this.prevEv2 = new Int32Array(M).fill(-1);
    this.prevMask2 = new Int32Array(M);
    this.run2 = new Float32Array(M);
    this.pres0b = new Float32Array(M);
    this.pres1b = new Float32Array(M);
    this.candPrev = new Array(M).fill(null);
    this.candKind = new Uint8Array(M);
    this.candMove = new Uint8Array(M);
    this.candNote = new Int32Array(M);

    const ms = initialMsPerBeat ?? 60000 / (score.tempoQpm || 100);
    this.anchorLogS = Math.log(ms);
    this.state = this.emptyState();
  }

  private emptyState(): FollowerState {
    return {
      step: this.stepCount,
      event: -1,
      lost: true,
      confidence: 0,
      lock: 0,
      msPerBeat: Math.exp(this.anchorLogS),
      enteredAt: 0,
      kind: NoteKind.Unfollowed,
      move: MoveKind.Lost,
      note: -1,
    };
  }

  /** Forget the current position. The next notes locate the player afresh. */
  reset(hint: PositionHint | null = null): void {
    for (const j of this.active) this.cost[j] = INF;
    this.active = [];
    this.costLost = 0;
    this.fresh = true;
    this.hint = hint;
    if (hint) this.anchor = Math.max(0, Math.min(this.M - 1, hint.fromEvent));
    this.anchorTentative = true;
    this.best = -1;
    this.bestIsLost = true;
    this.state = { ...this.emptyState(), event: hint ? this.anchor : -1 };
  }

  /** How much each hand is currently taking part, 0..1 for upper and lower staff. */
  get handPresence(): [number, number] {
    if (this.bestIsLost || this.best < 0) return [1, 1];
    return [this.pres0[this.best], this.pres1[this.best]];
  }

  /** How costly the best explanation of the playing so far is; lower fits better. */
  get totalCost(): number {
    return this.total;
  }

  get current(): FollowerState {
    return this.state;
  }

  /** The leading hypotheses, cheapest first (for diagnostics). */
  top(k = 5): Array<{ event: number; cost: number; msPerBeat: number; lock: number }> {
    const list = this.active.map((j) => ({ event: j, cost: this.cost[j], msPerBeat: Math.exp(this.logS[j]), lock: this.run[j] }));
    if (this.costLost < INF) list.push({ event: -1, cost: this.costLost, msPerBeat: 0, lock: 0 });
    return list.sort((a, b) => a.cost - b.cost).slice(0, k);
  }

  /** The best explanation of everything heard so far, oldest first. */
  bestPath(): PathNode[] {
    const out: PathNode[] = [];
    let n: PathNode | null = this.bestIsLost ? this.nodeLost : this.best >= 0 ? this.node[this.best] : null;
    while (n) {
      out.push(n);
      n = n.prev;
    }
    return out.reverse();
  }

  /**
   * Estimated position in beats at time `t`, moving forward at the current
   * tempo between notes but never past the next event the player has to play.
   */
  beatAt(t: number): number {
    const s = this.state;
    if (s.event < 0) return 0;
    const b = this.beat[s.event];
    if (s.lost) return b;
    const ahead = (t - s.enteredAt) / s.msPerBeat;
    return b + Math.max(0, Math.min(ahead, this.gapBeats[s.event] * 0.98));
  }

  private omitCost(j: number, mask: number, p0: number, p1: number): number {
    const p = this.params;
    const staff = this.evStaff[j];
    const grace = this.evGrace[j];
    let c = 0;
    for (let k = 0; k < staff.length; k++) {
      if (mask & (1 << k)) continue;
      c += (grace[k] ? p.omitGrace : p.omit) * (staff[k] === 0 ? p0 : p1) * (this.evShadow[j][k] ? p.shadowOmit : 1);
    }
    return c;
  }

  private skipCost(j: number, p0: number, p1: number): number {
    const has = this.evHasStaff[j];
    const pres = Math.max(has[0] ? p0 : 0, has[1] ? p1 : 0);
    return this.omitCost(j, 0, p0, p1) + this.params.skipEvent * pres * (this.score.events[j].grace ? 0.2 : 1);
  }

  /** Presence of one staff after an event where `mask` was played. */
  private observed(j: number, mask: number, s: number, pres: number): number {
    const staff = this.evStaff[j];
    let n = 0;
    let played = 0;
    for (let k = 0; k < staff.length; k++) {
      if (staff[k] !== s) continue;
      n++;
      if (mask & (1 << k)) played++;
    }
    if (n === 0) return pres;
    const v = pres + this.params.presenceRate * (played / n - pres);
    return Math.max(this.params.presenceFloor, Math.min(1, v));
  }

  private chordWindow(j: number, logS: number): number {
    const p = this.params;
    const msPerBeat = Math.exp(logS);
    if (this.evArpeggio[j]) return Math.max(p.chordWindowMs, 0.9 * msPerBeat);
    const gapMs = this.gapBeats[j] * msPerBeat;
    return Math.max(45, Math.min(p.chordWindowMs + 40, Math.max(p.chordWindowMs * 0.6, 0.45 * gapMs)));
  }

  private relax(
    j: number,
    c: number,
    tau: number,
    logS: number,
    nUpd: number,
    mask: number,
    prevEv: number,
    prevMask: number,
    run: number,
    prevNode: PathNode | null,
    kind: NoteKind,
    move: MoveKind,
    note: number,
    p0: number,
    p1: number,
  ): void {
    if (c >= this.cost2[j]) return;
    if (this.cost2[j] === INF) this.touched.push(j);
    this.cost2[j] = c;
    this.tau2[j] = tau;
    this.logS2[j] = logS;
    this.nUpd2[j] = nUpd;
    this.mask2[j] = mask;
    this.prevEv2[j] = prevEv;
    this.prevMask2[j] = prevMask;
    this.run2[j] = run;
    this.candPrev[j] = prevNode;
    this.candKind[j] = kind;
    this.candMove[j] = move;
    this.candNote[j] = note;
    this.pres0b[j] = p0;
    this.pres1b[j] = p1;
  }

  /**
   * Try to enter event j with pitch `pitch` coming from event i.
   * `beats` is the notated distance travelled.
   */
  private enter(i: number, j: number, base: number, beats: number, move: MoveKind, pitch: number, t: number, p0: number, p1: number): void {
    const p = this.params;
    const pitches = this.evPitches[j];
    let k = -1;
    let emit = 0;
    let kind = NoteKind.Match;
    for (let q = 0; q < pitches.length; q++) {
      if (pitches[q] === pitch) {
        k = q;
        break;
      }
    }
    if (k < 0) {
      // Entering with a wrong note standing in for one of the event's notes.
      let bestD = 99;
      for (let q = 0; q < pitches.length; q++) {
        const d = Math.abs(pitches[q] - pitch);
        const dd = d === 12 ? 2.5 : d;
        if (dd < bestD) {
          bestD = dd;
          k = q;
        }
      }
      if (bestD > 2.5) return;
      emit = bestD === 2.5 ? p.subOctave : p.subNear;
      kind = NoteKind.Wrong;
    }

    let ct = 0;
    let logS = this.logS[i];
    let nUpd = this.nUpd[i];
    const graceInvolved = this.score.events[j].grace || this.score.events[i].grace;
    if (beats > 0.05 && !graceInvolved) {
      const expected = beats * Math.exp(logS);
      const actual = Math.max(1, t - this.tau[i]);
      const r = Math.log(actual / expected);
      // A hypothesis that does not know the tempo yet tolerates more, and pays
      // for that tolerance so it gains no advantage over one that does know.
      const widen = 1 + 2 * Math.exp(-nUpd / 1.5);
      const sigma = p.timingSigma * widen;
      const z = (r * r) / (2 * sigma * sigma);
      ct = (r > 0 ? Math.min(p.timingCapSlow, z * p.timingSlowWeight) : Math.min(p.timingCapFast, z)) + Math.log(widen);
      // Follow the tempo, ignoring hesitations and anything implausible.
      if (r < 0.6 && r > -0.8 && move !== MoveKind.Structural) {
        const gain = Math.max(0.12, Math.min(0.5, 0.6 / (1 + 0.5 * nUpd))) * Math.min(1, 0.4 + beats);
        logS += gain * Math.max(-0.4, Math.min(0.4, r));
        nUpd = Math.min(50, nUpd + 1);
      }
      if (logS < 5.0) logS = 5.0; // 148 ms per beat
      if (logS > 8.3) logS = 8.3; // 4 s per beat
    }
    const matched = kind === NoteKind.Match ? 1 : 0;
    this.relax(
      j,
      base + ct + emit,
      t,
      logS,
      nUpd,
      1 << k,
      i,
      this.mask[i],
      this.run[i] * 0.85 + 0.15 * matched,
      this.node[i],
      kind,
      move,
      this.evNotes[j][k],
      p0,
      p1,
    );
  }

  /** How plausible it is to restart at event j, relative to the last position. */
  private jumpPrior(j: number): number {
    const back = this.measureOf[this.anchor] - this.measureOf[j];
    let c = 0;
    if (!this.isMeasureStart[j]) c += back >= 0 && back <= 1 ? 0.7 : 1.6;
    // Restarts usually go back a little: the nearer, the likelier. Carrying on
    // from the next measure after giving up on this one is common too.
    if (back >= 0 && back <= 4) c -= 2.0 - 0.25 * back;
    else if (back > 4 && back <= 16) c -= 0.8 - 0.04 * (back - 5);
    else if (back === -1) c -= 1.5;
    else if (back === -2) c -= 0.8;
    else c += 1.5; // far away: needs clear evidence, since passages often recur note for note
    if (this.isSectionStart[j]) c -= 1.0;
    if (this.hint && j >= this.hint.fromEvent && j < this.hint.toEvent) c -= 2.5;
    return c;
  }

  /** Where playing most likely begins when nothing has been heard yet. */
  private startPrior(j: number): number {
    if (this.hint) {
      if (j >= this.hint.fromEvent && j < this.hint.toEvent) return this.isMeasureStart[j] ? 0 : 0.8;
      return this.isMeasureStart[j] ? 3.5 : 5;
    }
    if (j === 0) return 0;
    if (this.isSectionStart[j]) return 2;
    return this.isMeasureStart[j] ? 2.8 : 4.6;
  }

  /** Feed one played note. Notes must arrive in time order. */
  onNote(pitch: number, t: number): FollowerState {
    const p = this.params;
    const step = this.stepCount++;
    const M = this.M;
    if (M === 0) return this.state;

    const dtPrev = this.lastT < 0 ? 0 : Math.max(0, t - this.lastT);
    this.lastT = t;
    this.touched.length = 0;
    let costLost2 = INF;
    let lostPrev: PathNode | null = null;

    const candidates = this.pitchEvents.get(pitch);

    // 1. Continue each hypothesis.
    for (const i of this.active) {
      const base = this.cost[i];
      const pitches = this.evPitches[i];
      const mask = this.mask[i];
      const dt = t - this.tau[i];

      // Stay: another note of the same chord.
      let k = -1;
      let played = false;
      for (let q = 0; q < pitches.length; q++) {
        if (pitches[q] === pitch) {
          if (mask & (1 << q)) played = true;
          else {
            k = q;
            break;
          }
        }
      }
      if (k >= 0) {
        const w = this.chordWindow(i, this.logS[i]);
        const lateness = dt <= w ? 0 : Math.min(3, (1.5 * (dt - w)) / w);
        this.relax(i, base + lateness, this.tau[i], this.logS[i], this.nUpd[i], mask | (1 << k), this.prevEv[i], this.prevMask[i],
          this.run[i] * 0.85 + 0.15, this.node[i], NoteKind.Match, MoveKind.Stay, this.evNotes[i][k], this.pres0[i], this.pres1[i]);
      } else {
        // A note of the event just left, arriving late.
        const pe = this.prevEv[i];
        let handled = false;
        if (pe >= 0) {
          const pp = this.evPitches[pe];
          const pm = this.prevMask[i];
          for (let q = 0; q < pp.length; q++) {
            if (pp[q] === pitch && !(pm & (1 << q))) {
              const refund = (this.evGrace[pe][q] ? p.omitGrace : p.omit) * (this.evStaff[pe][q] === 0 ? this.pres0[i] : this.pres1[i]);
              this.relax(i, base + p.late - refund, this.tau[i], this.logS[i], this.nUpd[i], mask, pe, pm | (1 << q),
                this.run[i] * 0.85 + 0.15, this.node[i], NoteKind.Late, MoveKind.Stay, this.evNotes[pe][q], this.pres0[i], this.pres1[i]);
              handled = true;
              break;
            }
          }
        }
        if (!handled) {
          // A wrong note standing in for an unplayed note of this chord.
          let subK = -1;
          let subD = 99;
          for (let q = 0; q < pitches.length; q++) {
            if (mask & (1 << q)) continue;
            const d = Math.abs(pitches[q] - pitch);
            const dd = d === 12 ? 2.5 : d;
            if (dd < subD) {
              subD = dd;
              subK = q;
            }
          }
          const w = this.chordWindow(i, this.logS[i]);
          if (subK >= 0 && subD <= 2.5 && dt <= 2.5 * w) {
            this.relax(i, base + (subD === 2.5 ? p.subOctave : p.subNear), this.tau[i], this.logS[i], this.nUpd[i],
              mask | (1 << subK), this.prevEv[i], this.prevMask[i], this.run[i] * 0.85, this.node[i],
              NoteKind.Wrong, MoveKind.Stay, this.evNotes[i][subK], this.pres0[i], this.pres1[i]);
          }
          // An extra note.
          let cExtra = played ? p.restrike : p.extra;
          if (p.ghostExtra < cExtra) {
            for (let q = 0; q < pitches.length; q++) {
              const d = pitch - pitches[q];
              if (d === 12 || d === 19 || d === 24 || d === 28 || d === 31 || d === 34 || d === 36 || d === 38 || d === 40 || d === 43) cExtra = p.ghostExtra;
            }
            // A note of the previous chord heard again: its strings are still ringing.
            if (pe >= 0 && cExtra > p.restrike) {
              const pp = this.evPitches[pe];
              for (let q = 0; q < pp.length; q++) if (pp[q] === pitch) cExtra = p.restrike;
            }
          }
          if (this.evOrnament[i]) {
            for (let q = 0; q < pitches.length; q++) {
              if (Math.abs(pitches[q] - pitch) <= 2) cExtra = p.extraOrnament;
            }
          }
          this.relax(i, base + cExtra, this.tau[i], this.logS[i], this.nUpd[i], mask, this.prevEv[i], this.prevMask[i],
            this.run[i] * 0.85, this.node[i], NoteKind.Extra, MoveKind.Stay, -1, this.pres0[i], this.pres1[i]);
        }
      }

      // Advance to a later event, possibly skipping some.
      const leave = this.omitCost(i, mask, this.pres0[i], this.pres1[i]);
      // Presence after leaving this event; it keeps fading over skipped events,
      // so a hand that has stopped playing costs less and less to skip.
      const q0 = this.observed(i, mask, 0, this.pres0[i]);
      const q1 = this.observed(i, mask, 1, this.pres1[i]);
      let a0 = q0;
      let a1 = q1;
      let skip = 0;
      const limit = Math.min(M, i + 1 + p.maxSpan);
      for (let j = i + 1; j < limit; j++) {
        this.enter(i, j, base + leave + skip, this.beat[j] - this.beat[i], MoveKind.Advance, pitch, t, a0, a1);
        skip += this.skipCost(j, a0, a1);
        if (skip > p.maxSkip) break;
        a0 = this.observed(j, 0, 0, a0);
        a1 = this.observed(j, 0, 1, a1);
      }

      // Follow a repeat sign or an ending.
      const targets = this.jumpsFrom.get(this.measureOf[i]);
      if (targets) {
        const mm = this.score.measures[this.measureOf[i]];
        let tail = 0;
        for (let j = i + 1; j < mm.endEvent && tail <= p.maxSkip; j++) tail += this.skipCost(j, q0, q1);
        if (tail <= p.maxSkip) {
          const toEnd = mm.startBeat + mm.durBeats - this.beat[i];
          for (const tm of targets) {
            const target = this.score.measures[tm];
            let skip2 = 0;
            for (let j = target.firstEvent; j < Math.min(M, target.firstEvent + p.maxSpan); j++) {
              this.enter(i, j, base + leave + tail + skip2 + p.structural, toEnd + (this.beat[j] - target.startBeat),
                MoveKind.Structural, pitch, t, q0, q1);
              skip2 += this.skipCost(j, q0, q1);
              if (skip2 > p.maxSkip) break;
            }
          }
        }
      }

      // Give up following for now.
      const cl = base + p.toLost + p.lost;
      if (cl < costLost2) {
        costLost2 = cl;
        lostPrev = this.node[i];
      }
    }

    // 2. While lost: stay lost, or pick the score up again.
    const pauseBeats = dtPrev / Math.exp(this.anchorLogS);
    const pauseBonus = pauseBeats > 1.5 ? Math.min(5, 1 + 2.2 * Math.log(pauseBeats / 1.5)) : 0;
    const longPause = dtPrev > 6000;

    if (this.costLost < INF) {
      const cl = this.costLost + p.lost;
      if (cl < costLost2) {
        costLost2 = cl;
        lostPrev = this.nodeLost;
      }
      if (candidates) {
        for (const j of candidates) {
          const c = this.fresh
            ? this.costLost + this.startPrior(j)
            : this.costLost + Math.max(0.5, p.fromLost - 0.5 * pauseBonus) + this.jumpPrior(j);
          this.locate(j, c, pitch, t, this.nodeLost, MoveKind.Locate);
        }
      }
    }

    // 3. Jump straight from the best hypothesis (restart, skip to another place).
    if (!this.bestIsLost && this.best >= 0 && candidates) {
      const base = this.cost[this.best];
      const jumpCost = longPause ? p.jumpMin - 0.5 : Math.max(p.jumpMin, p.jump - pauseBonus);
      for (const j of candidates) {
        this.locate(j, base + jumpCost + this.jumpPrior(j), pitch, t, this.node[this.best], MoveKind.Jump);
      }
    }

    // 4. Keep the plausible hypotheses and normalise.
    let bestCost = costLost2;
    let best = -1;
    for (const j of this.touched) {
      if (this.cost2[j] < bestCost) {
        bestCost = this.cost2[j];
        best = j;
      }
    }
    for (const i of this.active) this.cost[i] = INF;
    const nextActive: number[] = [];
    if (Number.isFinite(bestCost)) this.total += bestCost;
    const limitCost = bestCost + p.beam;
    for (const j of this.touched) {
      const c = this.cost2[j];
      this.cost2[j] = INF;
      if (c > limitCost) continue;
      this.cost[j] = c - bestCost;
      this.tau[j] = this.tau2[j];
      this.logS[j] = this.logS2[j];
      this.nUpd[j] = this.nUpd2[j];
      this.mask[j] = this.mask2[j];
      this.prevEv[j] = this.prevEv2[j];
      this.prevMask[j] = this.prevMask2[j];
      this.run[j] = this.run2[j];
      this.pres0[j] = this.pres0b[j];
      this.pres1[j] = this.pres1b[j];
      this.node[j] = {
        prev: this.candPrev[j],
        step,
        event: j,
        kind: this.candKind[j] as NoteKind,
        move: this.candMove[j] as MoveKind,
        note: this.candNote[j],
      };
      this.candPrev[j] = null;
      nextActive.push(j);
    }
    for (const i of this.active) {
      if (this.cost[i] === INF) this.node[i] = null;
    }
    this.active = nextActive;
    if (costLost2 <= limitCost) {
      this.costLost = costLost2 - bestCost;
      this.nodeLost = { prev: lostPrev, step, event: -1, kind: NoteKind.Unfollowed, move: MoveKind.Lost, note: -1 };
    } else {
      this.costLost = INF;
      this.nodeLost = null;
    }
    this.fresh = false;

    // 5. Report.
    this.bestIsLost = best < 0;
    if (best >= 0) {
      this.best = best;
      const n = this.node[best]!;
      // Restart priors are measured from the last place the follower was sure of.
      if (this.run[best] >= 0.5 || this.anchorTentative) {
        this.anchor = best;
        this.anchorLogS = this.logS[best];
        this.anchorTentative = this.run[best] < 0.5;
      }
      if (this.hint && this.run[best] > 0.4) this.hint = null;

      // Share of belief near the best position versus everywhere else.
      let near = 0;
      let total = this.costLost < INF ? Math.exp(-this.costLost) : 0;
      const m = this.measureOf[best];
      for (const j of this.active) {
        const w = Math.exp(-this.cost[j]);
        total += w;
        if (Math.abs(this.measureOf[j] - m) <= 1) near += w;
      }
      this.state = {
        step: step + 1,
        event: best,
        lost: false,
        confidence: total > 0 ? near / total : 0,
        lock: this.run[best],
        msPerBeat: Math.exp(this.logS[best]),
        enteredAt: this.tau[best],
        kind: n.kind,
        move: n.move,
        note: n.note,
      };
    } else {
      this.state = {
        ...this.state,
        step: step + 1,
        lost: true,
        confidence: 0,
        lock: 0,
        kind: NoteKind.Unfollowed,
        move: MoveKind.Lost,
        note: -1,
      };
    }
    return this.state;
  }

  /** Start a fresh hypothesis at event j, which must contain the pitch. */
  private locate(j: number, c: number, pitch: number, t: number, prevNode: PathNode | null, move: MoveKind): void {
    if (c >= this.cost2[j]) return;
    const pitches = this.evPitches[j];
    let k = -1;
    for (let q = 0; q < pitches.length; q++) {
      if (pitches[q] === pitch) {
        k = q;
        break;
      }
    }
    if (k < 0) return;
    // The hand that played is taking part; the other one is an open question,
    // unless this is a jump by a hypothesis that already knows.
    let p0 = 0.5;
    let p1 = 0.5;
    let nUpd = 1;
    if (move === MoveKind.Jump && this.best >= 0) {
      p0 = this.pres0[this.best];
      p1 = this.pres1[this.best];
      // After a restart the tempo is usually close to what it was.
      nUpd = Math.min(3, this.nUpd[this.best]);
    }
    if (this.evStaff[j][k] === 0) p0 = Math.max(p0, 0.8);
    else p1 = Math.max(p1, 0.8);
    this.relax(j, c, t, this.anchorLogS, this.fresh ? 0 : nUpd, 1 << k, -1, 0, 0.15, prevNode, NoteKind.Match, move, this.evNotes[j][k], p0, p1);
  }
}
