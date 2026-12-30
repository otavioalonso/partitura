// Statistics across sessions of one piece: progress over time, trouble spots
// pooled over all sessions, wrong notes that keep coming back, and how the
// error rate of each passage rises with tempo.

import type { ConsistentError, Summary, TroubleSpot } from './analysis';
import { mean, shrunkRate } from './mathx';
import type { ScoreModel } from './types';

export interface SessionPoint {
  at: number;
  durationMs: number;
  qpm: number;
  errors: number;
  chances: number;
  rate: number;
  lower: number;
  upper: number;
  /** Error rate of the first run of the session, the honest measure of what stuck. */
  coldRate: number | null;
  coldChances: number;
  measuresCovered: number;
}

export interface CleanTempo {
  measure: number;
  label: string;
  /** Tempo up to which the passage is expected to stay under the target error rate. */
  cleanQpm: number;
  visits: number;
  slowest: number;
  fastest: number;
  /** True when the estimate lies above every tempo tried so far. */
  beyondTried: boolean;
}

export interface PieceHistory {
  points: SessionPoint[];
  totalMs: number;
  trouble: TroubleSpot[];
  consistent: ConsistentError[];
  /** How strongly errors rise with tempo (log-odds per doubling of tempo), or null when unknown. */
  tempoEffect: number | null;
  cleanTempo: CleanTempo[];
}

const TARGET_RATE = 0.05;

export function pieceHistory(score: ScoreModel, records: Array<{ at: number; summary: Summary }>): PieceHistory {
  const sorted = [...records].sort((a, b) => a.at - b.at);
  const totalErrors = sorted.reduce((a, r) => a + r.summary.errors.wrong + r.summary.errors.missed, 0);
  const totalChances = sorted.reduce((a, r) => a + r.summary.errors.chances, 0);
  const overall = totalChances ? totalErrors / totalChances : 0;

  const points: SessionPoint[] = sorted.map(({ at, summary }) => {
    const errors = summary.errors.wrong + summary.errors.missed;
    const est = shrunkRate(errors, summary.errors.chances, overall, 2);
    const firstPass = summary.visits.length ? Math.min(...summary.visits.map((v) => v.pass)) : -1;
    const cold = summary.visits.filter((v) => v.pass === firstPass);
    const coldChances = cold.reduce((a, v) => a + v.chances, 0);
    const coldErrors = cold.reduce((a, v) => a + v.errors, 0);
    return {
      at,
      durationMs: summary.durationMs,
      qpm: summary.tempo.medianQpm,
      errors,
      chances: summary.errors.chances,
      rate: est.rate,
      lower: est.lower,
      upper: est.upper,
      coldRate: cold.length >= 4 && coldChances >= 20 ? coldErrors / coldChances : null,
      coldChances,
      measuresCovered: summary.measuresCovered,
    };
  });

  // Trouble spots pooled over every session.
  const perMeasure = score.measures.map(() => ({ chances: 0, errors: 0, plays: 0 }));
  for (const { summary } of sorted) {
    for (const m of summary.measures) {
      const t = perMeasure[m.measure];
      if (!t) continue;
      t.chances += m.chances;
      t.errors += m.wrong + m.missed;
      t.plays += m.plays;
    }
  }
  const trouble: TroubleSpot[] = perMeasure
    .map((t, measure) => ({ t, measure }))
    .filter(({ t }) => t.errors > 0)
    .map(({ t, measure }) => {
      const est = shrunkRate(t.errors, t.chances, overall);
      return {
        measure,
        label: score.measures[measure].label,
        plays: t.plays,
        errors: t.errors,
        chances: t.chances,
        rate: est.rate,
        lower: est.lower,
        upper: est.upper,
        clear: est.lower > overall && t.errors >= 2,
      };
    })
    .sort((a, b) => b.lower - a.lower)
    .slice(0, 10);

  // Wrong notes that recur across sessions.
  const pooled = new Map<string, ConsistentError>();
  const attempts = new Map<number, number>();
  for (const { summary } of sorted) {
    const seen = new Set<number>();
    for (const c of summary.consistent) {
      const key = `${c.note}:${c.played}`;
      const p = pooled.get(key);
      if (p) p.times += c.times;
      else pooled.set(key, { ...c, attempts: 0 });
      if (!seen.has(c.note)) {
        seen.add(c.note);
        attempts.set(c.note, (attempts.get(c.note) ?? 0) + c.attempts);
      }
    }
  }
  const consistent = [...pooled.values()]
    .map((c) => ({ ...c, attempts: attempts.get(c.note) ?? c.times }))
    .filter((c) => c.times >= 2)
    .sort((a, b) => b.times - a.times);

  const fit = fitTempoEffect(score, sorted.map((r) => r.summary));
  return { points, totalMs: sorted.reduce((a, r) => a + r.summary.durationMs, 0), trouble, consistent, ...fit };
}

/**
 * Logistic model of the error rate: each measure has its own difficulty and all
 * share one effect of tempo. Measures with little data are pulled toward the
 * piece average.
 */
function fitTempoEffect(score: ScoreModel, summaries: Summary[]): { tempoEffect: number | null; cleanTempo: CleanTempo[] } {
  const rows: Array<{ m: number; x: number; e: number; n: number; qpm: number }> = [];
  for (const s of summaries) {
    for (const v of s.visits) {
      if (v.qpm > 0 && v.chances > 0) rows.push({ m: v.measure, x: Math.log(v.qpm), e: Math.min(v.errors, v.chances), n: v.chances, qpm: v.qpm });
    }
  }
  if (rows.length < 30) return { tempoEffect: null, cleanTempo: [] };
  const mx = mean(rows.map((r) => r.x));
  for (const r of rows) r.x -= mx;
  const spread = Math.sqrt(mean(rows.map((r) => r.x * r.x)));
  const totalErrors = rows.reduce((a, r) => a + r.e, 0);
  // Without a range of tempos, or without errors, there is nothing to learn.
  if (spread < 0.08 || totalErrors < 8) return { tempoEffect: null, cleanTempo: [] };

  const u = new Float64Array(score.measures.length);
  let b0 = Math.log((totalErrors + 1) / (rows.reduce((a, r) => a + r.n, 0) - totalErrors + 1));
  let b1 = 0;
  const lambda = 1.5;
  const sig = (z: number) => 1 / (1 + Math.exp(-z));
  for (let sweep = 0; sweep < 40; sweep++) {
    // Newton step for the shared intercept and tempo effect.
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (const r of rows) {
      const p = sig(b0 + u[r.m] + b1 * r.x);
      const w = r.n * p * (1 - p);
      g0 += r.e - r.n * p;
      g1 += (r.e - r.n * p) * r.x;
      h00 += w;
      h01 += w * r.x;
      h11 += w * r.x * r.x;
    }
    h00 += 1e-6;
    h11 += 0.5; // mild pull of the tempo effect toward zero
    g1 -= 0.5 * b1;
    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) > 1e-9) {
      b0 += Math.max(-2, Math.min(2, (h11 * g0 - h01 * g1) / det));
      b1 += Math.max(-2, Math.min(2, (h00 * g1 - h01 * g0) / det));
    }
    // Newton step for each measure's own difficulty.
    const g = new Float64Array(u.length);
    const h = new Float64Array(u.length);
    for (const r of rows) {
      const p = sig(b0 + u[r.m] + b1 * r.x);
      g[r.m] += r.e - r.n * p;
      h[r.m] += r.n * p * (1 - p);
    }
    for (let m = 0; m < u.length; m++) {
      if (h[m] === 0) continue;
      u[m] += Math.max(-1.5, Math.min(1.5, (g[m] - lambda * u[m]) / (h[m] + lambda)));
    }
  }
  if (!(b1 > 0.4)) return { tempoEffect: b1 * Math.LN2, cleanTempo: [] };

  const byMeasure = new Map<number, number[]>();
  for (const r of rows) {
    const list = byMeasure.get(r.m);
    if (list) list.push(r.qpm);
    else byMeasure.set(r.m, [r.qpm]);
  }
  const target = Math.log(TARGET_RATE / (1 - TARGET_RATE));
  const cleanTempo: CleanTempo[] = [];
  for (const [m, qpms] of byMeasure) {
    if (qpms.length < 3) continue;
    const slowest = Math.min(...qpms);
    const fastest = Math.max(...qpms);
    const raw = Math.exp(mx + (target - b0 - u[m]) / b1);
    cleanTempo.push({
      measure: m,
      label: score.measures[m].label,
      cleanQpm: Math.max(slowest * 0.5, Math.min(fastest * 1.3, raw)),
      visits: qpms.length,
      slowest,
      fastest,
      beyondTried: raw > fastest,
    });
  }
  cleanTempo.sort((a, b) => a.cleanQpm - b.cleanQpm);
  return { tempoEffect: b1 * Math.LN2, cleanTempo };
}
