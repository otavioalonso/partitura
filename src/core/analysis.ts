// Hindsight analysis of a recording against a score: which played note was
// which score note, what was wrong, missed or extra, and the statistics built
// on top (tempo, evenness, trouble spots, hands, touch).

import { Follower, MoveKind, NoteKind, type FollowerParams } from './follower';
import { correlation, mean, median, robustSd, shrunkRate } from './mathx';
import type { PerfNote, ScoreModel } from './types';

/** Bump when the analysis changes so stored summaries are regenerated. */
export const ANALYSIS_VERSION = 1;

export interface NoteLabel {
  /** Score event the player was at, -1 while not following. */
  event: number;
  kind: NoteKind;
  /** Score note this played note corresponds to, or -1. */
  note: number;
  /** Which run through the music this belongs to, -1 while not following. */
  pass: number;
}

export interface Pass {
  index: number;
  firstStep: number;
  lastStep: number;
  startT: number;
  endT: number;
  firstMeasure: number;
  lastMeasure: number;
  /** Distinct measures touched. */
  measures: number;
}

export interface MissedNote {
  pass: number;
  note: number;
  t: number;
}

interface Visit {
  pass: number;
  event: number;
  t: number;
  move: MoveKind;
  /** score note -> index of the played note. */
  matched: Map<number, number>;
  wrong: Map<number, number>;
  extras: number[];
}

export interface Alignment {
  labels: NoteLabel[];
  passes: Pass[];
  missed: MissedNote[];
  /** Share of played notes that were followed in the score. */
  followed: number;
  visits: Visit[];
  /** Per pass and traversed event: notes that counted as chances (hand taking part). */
  chances: Array<{ pass: number; event: number; note: number; outcome: 'ok' | 'wrong' | 'missed' }>;
}

export function align(score: ScoreModel, notes: PerfNote[], params: Partial<FollowerParams> = {}, hintMsPerBeat?: number): Alignment {
  const follower = new Follower(score, params, hintMsPerBeat);
  for (const n of notes) follower.onNote(n.pitch, n.t);
  const path = follower.bestPath();

  const labels: NoteLabel[] = new Array(notes.length);
  const passes: Pass[] = [];
  const visits: Visit[] = [];
  let pass: Pass | null = null;
  let visit: Visit | null = null;
  let followed = 0;

  for (const node of path) {
    const t = notes[node.step].t;
    if (node.event < 0) {
      labels[node.step] = { event: -1, kind: NoteKind.Unfollowed, note: -1, pass: -1 };
      pass = null;
      visit = null;
      continue;
    }
    followed++;
    const m = score.events[node.event].measure;
    if (!pass || node.move === MoveKind.Jump || node.move === MoveKind.Locate) {
      pass = { index: passes.length, firstStep: node.step, lastStep: node.step, startT: t, endT: t, firstMeasure: m, lastMeasure: m, measures: 0 };
      passes.push(pass);
      visit = null;
    }
    pass.lastStep = node.step;
    pass.endT = t;
    if (m > pass.lastMeasure) pass.lastMeasure = m;
    if (m < pass.firstMeasure) pass.firstMeasure = m;
    labels[node.step] = { event: node.event, kind: node.kind, note: node.note, pass: pass.index };

    if (!visit || visit.event !== node.event || node.move === MoveKind.Structural || (node.move === MoveKind.Advance && visit.event !== node.event)) {
      visit = { pass: pass.index, event: node.event, t, move: node.move, matched: new Map(), wrong: new Map(), extras: [] };
      visits.push(visit);
    }
    if (node.kind === NoteKind.Match) visit.matched.set(node.note, node.step);
    else if (node.kind === NoteKind.Wrong) visit.wrong.set(node.note, node.step);
    else if (node.kind === NoteKind.Extra) visit.extras.push(node.step);
    else if (node.kind === NoteKind.Late) {
      // Credit the event the note belongs to, most recent visit first.
      const ev = score.notes[node.note].event;
      for (let v = visits.length - 1; v >= 0 && visits[v].pass === pass.index; v--) {
        if (visits[v].event === ev) {
          visits[v].matched.set(node.note, node.step);
          break;
        }
      }
    }
  }

  // What each pass traversed, including events skipped over.
  interface Traversed { pass: number; event: number; visit: Visit | null; t: number }
  const traversed: Traversed[] = [];
  for (let v = 0; v < visits.length; v++) {
    const cur = visits[v];
    const prev = v > 0 && visits[v - 1].pass === cur.pass ? visits[v - 1] : null;
    if (prev && cur.move === MoveKind.Advance && cur.event > prev.event + 1) {
      for (let e = prev.event + 1; e < cur.event; e++) traversed.push({ pass: cur.pass, event: e, visit: null, t: (prev.t + cur.t) / 2 });
    } else if (prev && cur.move === MoveKind.Structural) {
      const endOfMeasure = score.measures[score.events[prev.event].measure].endEvent;
      for (let e = prev.event + 1; e < endOfMeasure; e++) traversed.push({ pass: cur.pass, event: e, visit: null, t: prev.t });
      const startOfTarget = score.measures[score.events[cur.event].measure].firstEvent;
      for (let e = startOfTarget; e < cur.event; e++) traversed.push({ pass: cur.pass, event: e, visit: null, t: cur.t });
    }
    traversed.push({ pass: cur.pass, event: cur.event, visit: cur, t: cur.t });
  }

  // A note counts as missed only where its hand is taking part nearby.
  const chances: Alignment['chances'] = [];
  const missed: MissedNote[] = [];
  const measuresSeen = new Map<number, Set<number>>();
  for (let s = 1; s <= 2; s++) {
    let start = 0;
    while (start < traversed.length) {
      let end = start;
      while (end < traversed.length && traversed[end].pass === traversed[start].pass) end++;
      // Entries of this pass where the staff has notes, with the share played.
      const idx: number[] = [];
      const share: number[] = [];
      for (let i = start; i < end; i++) {
        const tr = traversed[i];
        const staffNotes = score.events[tr.event].notes.filter((ni) => (score.notes[ni].staff <= 1 ? 1 : 2) === s);
        if (!staffNotes.length) continue;
        const played = tr.visit ? staffNotes.filter((ni) => tr.visit!.matched.has(ni) || tr.visit!.wrong.has(ni)).length : 0;
        idx.push(i);
        share.push(played / staffNotes.length);
      }
      const overall = share.length ? mean(share) : 0;
      for (let k = 0; k < idx.length; k++) {
        let sum = 0;
        let cnt = 0;
        for (let d = -4; d <= 4; d++) {
          if (d === 0 || k + d < 0 || k + d >= idx.length) continue;
          sum += share[k + d];
          cnt++;
        }
        const around = cnt ? sum / cnt : overall;
        const present = around >= 0.34 || share[k] > 0;
        const tr = traversed[idx[k]];
        for (const ni of score.events[tr.event].notes) {
          if ((score.notes[ni].staff <= 1 ? 1 : 2) !== s) continue;
          if (tr.visit?.matched.has(ni)) chances.push({ pass: tr.pass, event: tr.event, note: ni, outcome: 'ok' });
          else if (tr.visit?.wrong.has(ni)) chances.push({ pass: tr.pass, event: tr.event, note: ni, outcome: 'wrong' });
          else if (present && around >= 0.34 && !score.notes[ni].grace) {
            chances.push({ pass: tr.pass, event: tr.event, note: ni, outcome: 'missed' });
            missed.push({ pass: tr.pass, note: ni, t: tr.t });
          }
        }
      }
      start = end;
    }
  }
  for (const tr of traversed) {
    if (!tr.visit) continue;
    let set = measuresSeen.get(tr.pass);
    if (!set) measuresSeen.set(tr.pass, (set = new Set()));
    set.add(score.events[tr.event].measure);
  }
  for (const p of passes) p.measures = measuresSeen.get(p.index)?.size ?? 0;

  return { labels, passes, missed, followed: notes.length ? followed / notes.length : 0, visits, chances };
}

// ---------------------------------------------------------------------------

export interface MeasureStat {
  measure: number;
  /** Times the measure was played through. */
  plays: number;
  /** Notes that should have been played, over all plays. */
  chances: number;
  wrong: number;
  missed: number;
  extra: number;
  hesitations: number;
  /** Typical tempo in quarter notes per minute, 0 when unknown. */
  qpm: number;
}

export interface TroubleSpot {
  measure: number;
  label: string;
  plays: number;
  errors: number;
  chances: number;
  rate: number;
  lower: number;
  upper: number;
  /** True when the measure is worse than the piece average beyond doubt. */
  clear: boolean;
}

export interface ConsistentError {
  note: number;
  measure: number;
  label: string;
  expected: number;
  played: number;
  times: number;
  attempts: number;
}

/** One play of one measure, kept for comparisons across sessions. */
export interface MeasureVisit {
  measure: number;
  pass: number;
  qpm: number;
  chances: number;
  errors: number;
}

export interface Summary {
  version: number;
  durationMs: number;
  notesPlayed: number;
  followed: number;
  passes: Array<{ firstMeasure: number; lastMeasure: number; measures: number; startT: number; endT: number }>;
  measuresCovered: number;
  measuresTotal: number;
  errors: { wrong: number; missed: number; extra: number; chances: number; rate: number };
  tempo: {
    medianQpm: number;
    /** Smoothed tempo per measure and pass. */
    curve: Array<{ pass: number; measure: number; qpm: number }>;
    /** Typical timing error per note once the tempo curve is removed, in ms. */
    unevennessMs: number;
    /** The same as a share of the note length. */
    unevennessRel: number;
    /** Correlation of note density with slowing down, or null when unknown. */
    slowsWhenDense: number | null;
    hesitations: number;
  };
  measures: MeasureStat[];
  trouble: TroubleSpot[];
  consistent: ConsistentError[];
  hands: {
    /** Share of each staff's notes that were played. */
    played: [number, number];
    /** Lower staff minus upper staff onset, ms (positive: left hand late). */
    asyncMs: number | null;
    asyncSpreadMs: number | null;
  };
  touch: {
    velocity: [number | null, number | null];
    velocitySpread: [number | null, number | null];
    /** Overlap between consecutive notes as a share of their spacing; positive is legato. */
    overlap: [number | null, number | null];
  };
  visits: MeasureVisit[];
  /** Labelled notes for drawing on the score: [score note, outcome]. */
  marks: Array<{ note: number; outcome: 'wrong' | 'missed'; times: number }>;
}

interface Interval {
  pass: number;
  measure: number;
  beat: number;
  dBeat: number;
  dT: number;
  log: number;
  smooth: number;
  hesitation: boolean;
}

export function summarize(score: ScoreModel, notes: PerfNote[], a: Alignment): Summary {
  const beatsPerMeasure = median(score.measures.map((m) => m.durBeats)) || 4;

  // --- Tempo ---------------------------------------------------------------
  const intervals: Interval[] = [];
  for (let v = 1; v < a.visits.length; v++) {
    const prev = a.visits[v - 1];
    const cur = a.visits[v];
    if (cur.pass !== prev.pass || cur.move !== MoveKind.Advance || cur.event <= prev.event) continue;
    if (score.events[cur.event].grace || score.events[prev.event].grace) continue;
    const dBeat = score.events[cur.event].beat - score.events[prev.event].beat;
    const dT = cur.t - prev.t;
    if (dBeat < 0.1 || dT <= 5 || dBeat > beatsPerMeasure * 2) continue;
    intervals.push({
      pass: cur.pass,
      measure: score.events[cur.event].measure,
      beat: score.events[cur.event].beat,
      dBeat,
      dT,
      log: Math.log(dT / dBeat),
      smooth: 0,
      hesitation: false,
    });
  }
  const h = beatsPerMeasure * 0.75;
  const smoothPass = () => {
    let start = 0;
    for (let i = 0; i < intervals.length; i++) {
      const it = intervals[i];
      while (start < i && (intervals[start].pass !== it.pass || it.beat - intervals[start].beat > 3 * h)) start++;
      let sw = 0;
      let sx = 0;
      for (let k = start; k < intervals.length; k++) {
        const o = intervals[k];
        if (o.pass !== it.pass) {
          if (k > i) break;
          continue;
        }
        const d = o.beat - it.beat;
        if (d > 3 * h) break;
        if (o.hesitation) continue;
        const w = Math.exp(-(d * d) / (2 * h * h)) * Math.min(1, o.dBeat);
        sw += w;
        sx += w * o.log;
      }
      it.smooth = sw > 0 ? sx / sw : it.log;
    }
  };
  smoothPass();
  for (const it of intervals) {
    const expected = it.dBeat * Math.exp(it.smooth);
    it.hesitation = it.dT > 1.6 * expected && it.dT - expected > 150;
  }
  smoothPass();
  for (const it of intervals) {
    const expected = it.dBeat * Math.exp(it.smooth);
    it.hesitation = it.dT > 1.6 * expected && it.dT - expected > 150;
  }
  const residuals: number[] = [];
  const relResiduals: number[] = [];
  for (const it of intervals) {
    if (it.hesitation || it.dBeat > 1.5) continue;
    const expected = it.dBeat * Math.exp(it.smooth);
    residuals.push(it.dT - expected);
    relResiduals.push((it.dT - expected) / expected);
  }

  const curveMap = new Map<string, { pass: number; measure: number; logs: number[] }>();
  for (const it of intervals) {
    const key = `${it.pass}:${it.measure}`;
    let c = curveMap.get(key);
    if (!c) curveMap.set(key, (c = { pass: it.pass, measure: it.measure, logs: [] }));
    c.logs.push(it.smooth);
  }
  const curve = [...curveMap.values()].map((c) => ({ pass: c.pass, measure: c.measure, qpm: 60000 / Math.exp(mean(c.logs)) }));
  const steady = intervals.filter((it) => !it.hesitation);
  const medianQpm = steady.length ? 60000 / Math.exp(median(steady.map((it) => it.smooth))) : 0;

  // --- Per measure ---------------------------------------------------------
  const stats: MeasureStat[] = score.measures.map((m) => ({ measure: m.index, plays: 0, chances: 0, wrong: 0, missed: 0, extra: 0, hesitations: 0, qpm: 0 }));
  const visitStats = new Map<string, MeasureVisit>();
  const visitOf = (pass: number, measure: number) => {
    const key = `${pass}:${measure}`;
    let v = visitStats.get(key);
    if (!v) visitStats.set(key, (v = { measure, pass, qpm: 0, chances: 0, errors: 0 }));
    return v;
  };
  let wrong = 0;
  let missedCount = 0;
  let chancesTotal = 0;
  for (const c of a.chances) {
    const m = score.events[c.event].measure;
    stats[m].chances++;
    chancesTotal++;
    const mv = visitOf(c.pass, m);
    mv.chances++;
    if (c.outcome === 'wrong') {
      stats[m].wrong++;
      wrong++;
      mv.errors++;
    } else if (c.outcome === 'missed') {
      stats[m].missed++;
      missedCount++;
      mv.errors++;
    }
  }
  let extra = 0;
  const eventsVisited = new Map<string, Set<number>>();
  for (const v of a.visits) {
    const m = score.events[v.event].measure;
    stats[m].extra += v.extras.length;
    extra += v.extras.length;
    const key = `${v.pass}:${m}`;
    let set = eventsVisited.get(key);
    if (!set) eventsVisited.set(key, (set = new Set()));
    set.add(v.event);
  }
  for (const [key, set] of eventsVisited) {
    const m = Number(key.split(':')[1]);
    const mm = score.measures[m];
    if (set.size >= Math.max(1, Math.ceil((mm.endEvent - mm.firstEvent) / 2))) stats[m].plays++;
  }
  for (const it of intervals) if (it.hesitation) stats[it.measure].hesitations++;
  for (const c of curve) {
    const mv = visitStats.get(`${c.pass}:${c.measure}`);
    if (mv) mv.qpm = c.qpm;
  }
  for (const s of stats) {
    const q = curve.filter((c) => c.measure === s.measure).map((c) => c.qpm);
    s.qpm = q.length ? median(q) : 0;
  }

  // --- Trouble spots -------------------------------------------------------
  const overallRate = chancesTotal ? (wrong + missedCount) / chancesTotal : 0;
  const trouble: TroubleSpot[] = stats
    .filter((s) => s.chances > 0)
    .map((s) => {
      const errors = s.wrong + s.missed;
      const est = shrunkRate(errors, s.chances, overallRate);
      return {
        measure: s.measure,
        label: score.measures[s.measure].label,
        plays: s.plays,
        errors,
        chances: s.chances,
        rate: est.rate,
        lower: est.lower,
        upper: est.upper,
        clear: est.lower > overallRate && errors >= 2,
      };
    })
    .filter((t) => t.errors > 0)
    .sort((x, y) => y.lower - x.lower)
    .slice(0, 8);

  // --- Consistent wrong notes ---------------------------------------------
  const attempts = new Map<number, number>();
  const wrongPitch = new Map<number, Map<number, number>>();
  const markCount = new Map<string, number>();
  for (const c of a.chances) {
    attempts.set(c.note, (attempts.get(c.note) ?? 0) + 1);
    if (c.outcome !== 'ok') {
      const key = `${c.note}:${c.outcome}`;
      markCount.set(key, (markCount.get(key) ?? 0) + 1);
    }
  }
  for (const v of a.visits) {
    for (const [ni, step] of v.wrong) {
      let m = wrongPitch.get(ni);
      if (!m) wrongPitch.set(ni, (m = new Map()));
      const p = notes[step].pitch;
      m.set(p, (m.get(p) ?? 0) + 1);
    }
  }
  const consistent: ConsistentError[] = [];
  for (const [ni, pitches] of wrongPitch) {
    const n = attempts.get(ni) ?? 0;
    for (const [pitch, times] of pitches) {
      if (times >= 2 && times / Math.max(1, n) >= 0.5) {
        const sn = score.notes[ni];
        consistent.push({ note: ni, measure: sn.measure, label: score.measures[sn.measure].label, expected: sn.pitch, played: pitch, times, attempts: n });
      }
    }
  }
  consistent.sort((x, y) => y.times - x.times);

  // --- Hands and touch -----------------------------------------------------
  const staffOf = (ni: number) => (score.notes[ni].staff <= 1 ? 0 : 1);
  const asyncs: number[] = [];
  const vel: [number[], number[]] = [[], []];
  const overlaps: [number[], number[]] = [[], []];
  const lastSingle: Array<{ pass: number; step: number } | null> = [null, null];
  for (const v of a.visits) {
    const first: [number, number] = [Infinity, Infinity];
    const count: [number, number] = [0, 0];
    let only: [number, number] = [-1, -1];
    for (const [ni, step] of v.matched) {
      const s = staffOf(ni);
      vel[s].push(notes[step].vel);
      if (notes[step].t < first[s]) first[s] = notes[step].t;
      count[s]++;
      only[s] = step;
    }
    if (!score.events[v.event].arpeggio && first[0] < Infinity && first[1] < Infinity && Math.abs(first[1] - first[0]) < 250) {
      asyncs.push(first[1] - first[0]);
    }
    for (let s = 0; s < 2; s++) {
      const staffNotesHere = score.events[v.event].notes.filter((ni) => staffOf(ni) === s).length;
      if (staffNotesHere === 0) continue;
      const prev = lastSingle[s];
      if (count[s] === 1 && staffNotesHere === 1) {
        if (prev && prev.pass === v.pass) {
          const pa = notes[prev.step];
          const pb = notes[only[s]];
          const ioi = pb.t - pa.t;
          if (pa.dur !== undefined && ioi > 30 && ioi < 2000) overlaps[s].push((pa.t + pa.dur - pb.t) / ioi);
        }
        lastSingle[s] = { pass: v.pass, step: only[s] };
      } else lastSingle[s] = null;
    }
  }
  const staffTotals: [number, number] = [0, 0];
  const staffPlayed: [number, number] = [0, 0];
  for (const tr of a.visits) {
    for (const ni of score.events[tr.event].notes) {
      staffTotals[staffOf(ni)]++;
      if (tr.matched.has(ni) || tr.wrong.has(ni)) staffPlayed[staffOf(ni)]++;
    }
  }
  const orNull = (x: number) => (Number.isFinite(x) ? x : null);

  const marks = [...markCount].map(([key, times]) => {
    const [ni, outcome] = key.split(':');
    return { note: Number(ni), outcome: outcome as 'wrong' | 'missed', times };
  });

  const dens: number[] = [];
  const slow: number[] = [];
  for (const s of stats) {
    if (!(s.qpm > 0)) continue;
    const mm = score.measures[s.measure];
    dens.push((mm.endEvent - mm.firstEvent) / mm.durBeats);
    slow.push(-Math.log(s.qpm));
  }
  const r = dens.length >= 6 ? correlation(dens, slow) : NaN;

  const covered = new Set(a.visits.map((v) => score.events[v.event].measure)).size;
  return {
    version: ANALYSIS_VERSION,
    durationMs: notes.length ? notes[notes.length - 1].t - notes[0].t : 0,
    notesPlayed: notes.length,
    followed: a.followed,
    passes: a.passes.map((p) => ({ firstMeasure: p.firstMeasure, lastMeasure: p.lastMeasure, measures: p.measures, startT: p.startT, endT: p.endT })),
    measuresCovered: covered,
    measuresTotal: score.measures.length,
    errors: { wrong, missed: missedCount, extra, chances: chancesTotal, rate: overallRate },
    tempo: {
      medianQpm,
      curve,
      unevennessMs: residuals.length >= 8 ? robustSd(residuals) : NaN,
      unevennessRel: relResiduals.length >= 8 ? robustSd(relResiduals) : NaN,
      slowsWhenDense: Number.isFinite(r) ? r : null,
      hesitations: intervals.filter((it) => it.hesitation).length,
    },
    measures: stats,
    trouble,
    consistent,
    hands: {
      played: [staffTotals[0] ? staffPlayed[0] / staffTotals[0] : 0, staffTotals[1] ? staffPlayed[1] / staffTotals[1] : 0],
      asyncMs: asyncs.length >= 5 ? median(asyncs) : null,
      asyncSpreadMs: asyncs.length >= 5 ? orNull(robustSd(asyncs)) : null,
    },
    touch: {
      velocity: [vel[0].length ? mean(vel[0]) : null, vel[1].length ? mean(vel[1]) : null],
      velocitySpread: [vel[0].length > 4 ? orNull(robustSd(vel[0])) : null, vel[1].length > 4 ? orNull(robustSd(vel[1])) : null],
      overlap: [overlaps[0].length > 4 ? median(overlaps[0]) : null, overlaps[1].length > 4 ? median(overlaps[1]) : null],
    },
    visits: [...visitStats.values()],
    marks,
  };
}

/** Convenience: align and summarise in one go. */
export function analyze(score: ScoreModel, notes: PerfNote[], hintMsPerBeat?: number, params: Partial<FollowerParams> = {}): { alignment: Alignment; summary: Summary } {
  const alignment = align(score, notes, params, hintMsPerBeat);
  return { alignment, summary: summarize(score, notes, alignment) };
}
