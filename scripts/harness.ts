// Measures the follower on simulated practice.
// Usage: tsx scripts/harness.ts [runs] [--debug profile piece seed]
import { Follower, NoteKind, type FollowerParams } from '../src/core/follower';
import { SIM_PROFILES, simulate, type SimOptions } from '../src/core/simulate';
import type { ScoreModel } from '../src/core/types';
import { loadScoreFile } from './toolkit';

export interface Counts {
  notes: number;
  /** Notes where the live estimate was in the right measure. */
  measureOk: number;
  /** Within one measure. */
  nearOk: number;
  lost: number;
  /** Notes needed to find the place again after each restart. */
  relock: number[];
  /** Hindsight: notes attributed to the right score note, out of `aligned`. */
  alignOk: number;
  aligned: number;
  wrongTP: number;
  wrongFP: number;
  wrongFN: number;
  ms: number;
  /** Calibration: [sum of stated confidence, times actually right, count] per decile. */
  calib: Array<[number, number, number]>;
}

export function emptyCounts(): Counts {
  return {
    notes: 0, measureOk: 0, nearOk: 0, lost: 0, relock: [], alignOk: 0, aligned: 0, wrongTP: 0, wrongFP: 0, wrongFN: 0, ms: 0,
    calib: Array.from({ length: 10 }, () => [0, 0, 0] as [number, number, number]),
  };
}

export function add(a: Counts, b: Counts): Counts {
  a.notes += b.notes; a.measureOk += b.measureOk; a.nearOk += b.nearOk; a.lost += b.lost;
  a.relock.push(...b.relock); a.alignOk += b.alignOk; a.aligned += b.aligned;
  a.wrongTP += b.wrongTP; a.wrongFP += b.wrongFP; a.wrongFN += b.wrongFN; a.ms += b.ms;
  for (let i = 0; i < 10; i++) for (let k = 0; k < 3; k++) a.calib[i][k] += b.calib[i][k];
  return a;
}

export function evaluate(score: ScoreModel, opts: Partial<SimOptions>, params: Partial<FollowerParams> = {}, debug = false): Counts {
  const sim = simulate(score, opts);
  const f = new Follower(score, params);
  const c = emptyCounts();
  c.notes = sim.notes.length;
  const t0 = performance.now();
  let pending = -1;
  let streak = 0;
  const offBy = new Map<number, number>();
  for (let n = 0; n < sim.notes.length; n++) {
    const note = sim.notes[n];
    const st = f.onNote(note.pitch, note.t);
    const trueMeasure = score.events[note.truthEvent].measure;
    const estMeasure = st.event >= 0 ? score.events[st.event].measure : -99;
    const good = !st.lost && estMeasure === trueMeasure;
    if (good) c.measureOk++;
    if (!st.lost && Math.abs(estMeasure - trueMeasure) <= 1) c.nearOk++;
    if (st.lost) c.lost++;
    const near = !st.lost && Math.abs(estMeasure - trueMeasure) <= 1;
    const bin = Math.min(9, Math.floor(st.confidence * 10));
    c.calib[bin][0] += st.confidence;
    c.calib[bin][1] += near ? 1 : 0;
    c.calib[bin][2] += 1;
    if (debug) {
      const d = st.lost ? 999 : estMeasure - trueMeasure;
      offBy.set(d, (offBy.get(d) ?? 0) + 1);
      if (!good) {
        console.log(`  n=${n} t=${note.t.toFixed(0)} p=${note.pitch} ${note.truth}${note.afterJump ? ' JUMP' : ''}${note.stutter ? ' stutter' : ''} true m${trueMeasure} e${note.truthEvent} | est ${st.lost ? 'LOST' : `m${estMeasure} e${st.event}`} conf ${st.confidence.toFixed(2)} lock ${st.lock.toFixed(2)} kind ${st.kind} move ${st.move} pres ${f.handPresence.map((x) => x.toFixed(2))}`);
      }
    }
    if (note.afterJump) {
      if (pending >= 0) c.relock.push(n - pending);
      pending = n;
      streak = 0;
    }
    if (pending >= 0) {
      streak = good ? streak + 1 : 0;
      if (streak >= 3) {
        c.relock.push(n - 2 - pending);
        pending = -1;
      }
    }
  }
  c.ms = performance.now() - t0;
  if (debug) console.log('  measure offsets', JSON.stringify([...offBy].sort((a, b) => b[1] - a[1]).slice(0, 12)));

  // Hindsight labels against the truth.
  for (const node of f.bestPath()) {
    const truth = sim.notes[node.step];
    if (truth.stutter) continue;
    const labelNote = node.kind === NoteKind.Extra || node.kind === NoteKind.Unfollowed ? -1 : node.note;
    const truthNote = truth.truth === 'extra' ? -1 : truth.truthNote;
    c.aligned++;
    if (labelNote === truthNote) c.alignOk++;
    const flagged = node.kind === NoteKind.Wrong || node.kind === NoteKind.Extra;
    const isWrong = truth.truth !== 'ok';
    if (flagged && isWrong) c.wrongTP++;
    else if (flagged) c.wrongFP++;
    else if (isWrong) c.wrongFN++;
  }
  return c;
}

const pct = (a: number, b: number) => (b > 0 ? ((100 * a) / b).toFixed(1) : '  –  ').padStart(5);

export function line(label: string, c: Counts): string {
  const r = [...c.relock].sort((a, b) => a - b);
  const q = (p: number) => (r.length ? r[Math.min(r.length - 1, Math.floor(p * r.length))] : 0);
  return `${label.padEnd(24)} ${String(c.notes).padStart(7)}  ${pct(c.measureOk, c.notes)}   ${pct(c.nearOk, c.notes)}  ${pct(c.lost, c.notes)}   ${String(q(0.5)).padStart(3)} /${String(q(0.9)).padStart(3)}     ${pct(c.alignOk, c.aligned)}  ${pct(c.wrongTP, c.wrongTP + c.wrongFP)}  ${pct(c.wrongTP, c.wrongTP + c.wrongFN)}  ${(c.ms / Math.max(1, c.notes)).toFixed(3)}`;
}

export const HEADER = 'case                       notes  measure  ±1meas   lost  relock med/p90  align  wrongP wrongR  ms/note';

export const SCORES = [
  'library/sources/bach-prelude-c-bwv846.musicxml',
  'library/sources/clementi-sonatina-op36-no1-i.musicxml',
  'library/sources/joplin-the-entertainer.musicxml',
  'library/sources/schumann-wild-horseman-op68-no8.mxl',
];

export function runAll(scores: ScoreModel[], runs: number, params: Partial<FollowerParams> = {}, print = true): Counts {
  const total = emptyCounts();
  for (const [name, profile] of Object.entries(SIM_PROFILES)) {
    for (const score of scores) {
      const c = emptyCounts();
      for (let seed = 1; seed <= runs; seed++) add(c, evaluate(score, { ...profile, seed, playRepeats: seed % 2 === 0 }, params));
      if (print) console.log(line(`${name} ${score.composer.split(' ').pop()}`, c));
      add(total, c);
    }
  }
  return total;
}

async function main() {
  const args = process.argv.slice(2);
  const scores = await Promise.all(SCORES.map(loadScoreFile));
  const di = args.indexOf('--debug');
  if (di >= 0) {
    const [profile, piece, seed] = args.slice(di + 1);
    const score = scores.find((s) => s.composer.toLowerCase().includes(piece.toLowerCase()))!;
    const c = evaluate(score, { ...SIM_PROFILES[profile], seed: Number(seed ?? 1), playRepeats: Number(seed ?? 1) % 2 === 0 }, {}, true);
    console.log(HEADER + '\n' + line(`${profile} ${piece}`, c));
    return;
  }
  const runs = Number(args[0] ?? 6);
  console.log(HEADER);
  const total = runAll(scores, runs);
  console.log('\n' + line('OVERALL', total));
  console.log('\nconfidence calibration (stated → actually within one measure):');
  for (const [sum, right, n] of total.calib) {
    if (n > 0) console.log(`  ${(sum / n).toFixed(2)} → ${(right / n).toFixed(2)}   (${n} notes)`);
  }
}

if (process.argv[1]?.endsWith('harness.ts')) await main();
