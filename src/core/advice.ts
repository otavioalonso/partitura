// Builds the brief a language model needs to give practice advice: the computed
// findings with their uncertainty, and the notes of the passages they concern.
// The model interprets; it is never asked to count.

import type { Summary } from './analysis';
import type { PieceHistory } from './history';
import type { ScoreModel } from './types';

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const name = (p: number) => `${NAMES[((p % 12) + 12) % 12]}${Math.floor(p / 12) - 1}`;

/** The notes of one measure in plain text, one line per staff. */
export function describeMeasure(score: ScoreModel, measure: number): string {
  const mm = score.measures[measure];
  const lines: string[] = [];
  for (const staff of [1, 2]) {
    const parts: string[] = [];
    for (let e = mm.firstEvent; e < mm.endEvent; e++) {
      const ev = score.events[e];
      const pitches = ev.notes.map((i) => score.notes[i]).filter((n) => (n.staff <= 1 ? 1 : 2) === staff).map((n) => name(n.pitch));
      if (pitches.length) parts.push(`${(ev.beat - mm.startBeat + 1).toFixed(2).replace(/\.00$/, '')}:${pitches.join('+')}`);
    }
    if (parts.length) lines.push(`    ${staff === 1 ? 'RH' : 'LH'} (beat:notes) ${parts.join(' ')}`);
  }
  return lines.join('\n');
}

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

export function buildAdviceBrief(score: ScoreModel, latest: Summary, history: PieceHistory | null): string {
  const out: string[] = [];
  out.push('You are helping a pianist decide what to practise next. Below are measurements from their practice, taken from MIDI recordings aligned to the score.');
  out.push('Rules: base every suggestion on a finding below and cite it. The data has no fingering, hand position, tone or tension, so say when a suggestion about those is a guess. Small samples are marked; do not build on them. Keep it to the three to five most useful suggestions, each with a concrete way to practise it.');
  out.push('');
  out.push(`PIECE: ${score.title}${score.composer ? ` by ${score.composer}` : ''}. ${score.measures.length} measures. Marked tempo: ${score.tempoQpm ? `${Math.round(score.tempoQpm)} quarter notes per minute` : 'none'}.`);
  out.push('');
  out.push('LATEST SESSION');
  out.push(`  Played for ${Math.round(latest.durationMs / 60000)} min in ${latest.passes.length} run(s); covered ${latest.measuresCovered} of ${latest.measuresTotal} measures.`);
  out.push(`  Typical tempo ${Math.round(latest.tempo.medianQpm)} qpm. Hesitations: ${latest.tempo.hesitations}. Timing unevenness: ${Number.isFinite(latest.tempo.unevennessMs) ? `${Math.round(latest.tempo.unevennessMs)} ms per note` : 'not enough data'}.`);
  if (latest.tempo.slowsWhenDense !== null) out.push(`  Correlation between note density and slowing down: ${latest.tempo.slowsWhenDense.toFixed(2)} (positive means slower where the music is denser).`);
  out.push(`  Notes: ${latest.errors.wrong} wrong, ${latest.errors.missed} missed, ${latest.errors.extra} extra, out of ${latest.errors.chances} expected (${pct(latest.errors.rate)} wrong or missed).`);
  out.push(`  Share of each hand's notes played: right ${pct(latest.hands.played[0])}, left ${pct(latest.hands.played[1])}.`);
  if (latest.hands.asyncMs !== null) out.push(`  Hands together: left lands ${Math.round(latest.hands.asyncMs)} ms after right on average (negative means before), spread ${Math.round(latest.hands.asyncSpreadMs ?? 0)} ms.`);
  const v = latest.touch.velocity;
  if (v[0] !== null && v[1] !== null) out.push(`  Loudness (key velocity 1-127): right ${Math.round(v[0])}, left ${Math.round(v[1])}.`);
  const o = latest.touch.overlap;
  if (o[0] !== null) out.push(`  Right-hand legato overlap: ${o[0].toFixed(2)} of the note spacing (positive is overlapping, negative is detached).`);
  out.push('');

  const trouble = (history?.trouble.length ? history.trouble : latest.trouble).slice(0, 5);
  if (trouble.length) {
    out.push(`TROUBLE SPOTS (${history ? 'all sessions pooled' : 'latest session'}; rate is wrong or missed notes per expected note, with a 90% interval; "clear" means worse than the piece average beyond doubt)`);
    for (const t of trouble) {
      out.push(`  Measure ${t.label}: ${t.errors} of ${t.chances} notes, estimated ${pct(t.rate)} (${pct(t.lower)}-${pct(t.upper)}), played ${t.plays} time(s), ${t.clear ? 'clear' : 'uncertain, small sample'}.`);
      out.push(describeMeasure(score, t.measure));
    }
    out.push('');
  }
  const consistent = history?.consistent.length ? history.consistent : latest.consistent;
  if (consistent.length) {
    out.push('WRONG NOTES PLAYED THE SAME WAY REPEATEDLY (a misreading, a learned error, or a mistake in the score)');
    for (const c of consistent.slice(0, 8)) out.push(`  Measure ${c.label}: plays ${name(c.played)} where the score has ${name(c.expected)}, ${c.times} time(s).`);
    out.push('');
  }
  if (history && history.points.length > 1) {
    out.push('PROGRESS OVER SESSIONS (oldest first)');
    for (const p of history.points.slice(-8)) {
      out.push(`  ${new Date(p.at).toISOString().slice(0, 10)}: ${Math.round(p.durationMs / 60000)} min, tempo ${Math.round(p.qpm)} qpm, error rate ${pct(p.rate)} (${pct(p.lower)}-${pct(p.upper)})${p.coldRate !== null ? `, first run ${pct(p.coldRate)}` : ''}.`);
    }
    out.push('');
  }
  if (history?.cleanTempo.length) {
    out.push('TEMPO EACH PASSAGE STAYS CLEAN AT (model estimate from sessions at different tempos; lowest first)');
    for (const c of history.cleanTempo.slice(0, 6)) {
      out.push(`  Measure ${c.label}: clean up to about ${Math.round(c.cleanQpm)} qpm (tried ${Math.round(c.slowest)}-${Math.round(c.fastest)} qpm over ${c.visits} plays)${c.beyondTried ? ', clean at every tempo tried' : ''}.`);
    }
    out.push('');
  }
  out.push('Please suggest what to practise next and how.');
  return out.join('\n');
}
