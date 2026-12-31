import { beforeAll, describe, expect, it } from 'vitest';
import { buildAdviceBrief } from '../src/core/advice';
import { analyze } from '../src/core/analysis';
import { LineTracker, leapfrogSlots } from '../src/core/display';
import { Follower, MIC_PARAMS, NoteKind } from '../src/core/follower';
import { HANON_COUNT, HANON_KEYS, hanonId, hanonMusicXml, hanonPitches, parseHanonId } from '../src/core/hanon';
import { pieceHistory } from '../src/core/history';
import { identify, splitStretches } from '../src/core/identify';
import { betaQuantile, shrunkRate } from '../src/core/mathx';
import { HARMONIC_INTERVALS, OnsetDetector } from '../src/core/onsets';
import { eventsToRecording, notesToEvents, readMidi, writeMidi } from '../src/core/midifile';
import { SIM_PROFILES, simulate } from '../src/core/simulate';
import type { ScoreModel } from '../src/core/types';
import { haveSynth } from '../scripts/audio';
import { add, emptyCounts, evaluate, SCORES } from '../scripts/harness';
import { micRun } from '../scripts/mic-harness';
import { loadScoreData, loadScoreFile } from '../scripts/toolkit';

let scores: ScoreModel[];
let bach: ScoreModel;
let clementi: ScoreModel;
let joplin: ScoreModel;
let schumann: ScoreModel;

beforeAll(async () => {
  scores = await Promise.all(SCORES.map(loadScoreFile));
  [bach, clementi, joplin, schumann] = scores;
}, 60000);

describe('score model', () => {
  it('reads the four built-in pieces', () => {
    expect(bach.measures.length).toBe(35);
    expect(clementi.measures.length).toBe(38);
    expect(joplin.measures.length).toBe(92);
    expect(schumann.measures.length).toBe(27);
    for (const s of scores) {
      expect(s.events.length).toBeGreaterThan(100);
      expect(s.staves).toBe(2);
      for (let i = 1; i < s.events.length; i++) expect(s.events[i].beat).toBeGreaterThan(s.events[i - 1].beat - 1e-9);
      for (const m of s.measures) expect(m.durBeats).toBeGreaterThan(0);
    }
  });

  it('finds repeats and endings', () => {
    expect(clementi.jumps).toEqual([
      { fromMeasure: 14, toMeasure: 0 },
      { fromMeasure: 37, toMeasure: 15 },
    ]);
    expect(joplin.jumps.length).toBe(8);
  });

  it('opens the Clementi with C in both hands', () => {
    const first = clementi.events[0].notes.map((i) => clementi.notes[i]);
    expect(first.map((n) => n.pitch).sort()).toEqual([48, 72]);
    expect(first.find((n) => n.pitch === 72)!.staff).toBe(1);
    expect(first.find((n) => n.pitch === 48)!.staff).toBe(2);
  });
});

describe('follower', () => {
  it('follows a clean performance note for note', () => {
    for (const s of scores) {
      const c = evaluate(s, { seed: 7 });
      expect(c.measureOk / c.notes).toBeGreaterThan(0.995);
      expect(c.alignOk / c.aligned).toBeGreaterThan(0.995);
    }
  });

  it('keeps its place through typical practice', () => {
    const total = emptyCounts();
    for (const s of scores) for (let seed = 1; seed <= 3; seed++) add(total, evaluate(s, { ...SIM_PROFILES.typical, seed }));
    expect(total.measureOk / total.notes).toBeGreaterThan(0.93);
    expect(total.alignOk / total.aligned).toBeGreaterThan(0.96);
    expect(total.wrongTP / (total.wrongTP + total.wrongFP)).toBeGreaterThan(0.9);
    expect(total.wrongTP / (total.wrongTP + total.wrongFN)).toBeGreaterThan(0.9);
  });

  it('follows one hand alone', () => {
    const total = emptyCounts();
    for (const s of scores) {
      add(total, evaluate(s, { ...SIM_PROFILES.rightHand, seed: 2 }));
      add(total, evaluate(s, { ...SIM_PROFILES.leftHand, seed: 2 }));
    }
    expect(total.measureOk / total.notes).toBeGreaterThan(0.9);
  });

  it('flags a single wrong note and carries on', () => {
    const sim = simulate(clementi, { seed: 1, jitterMs: 0, chordSpreadMs: 0, handAsyncMs: 0, tempoDrift: 0 });
    const target = 40;
    sim.notes[target].pitch += 1;
    const f = new Follower(clementi);
    let last = f.current;
    for (const n of sim.notes.slice(0, 80)) last = f.onNote(n.pitch, n.t);
    const path = f.bestPath();
    expect(path[target].kind).toBe(NoteKind.Wrong);
    expect(path[target].note).toBe(sim.notes[target].truthNote);
    expect(path.filter((n) => n.kind !== NoteKind.Match).length).toBe(1);
    expect(last.event).toBe(sim.notes[79].truthEvent);
    expect(last.lost).toBe(false);
  });

  it('finds the place when starting in the middle', () => {
    const sim = simulate(bach, { seed: 4, startMeasure: 20 });
    const f = new Follower(bach);
    let st = f.current;
    for (const n of sim.notes.slice(0, 12)) st = f.onNote(n.pitch, n.t);
    expect(bach.events[st.event].measure).toBe(20);
  });

  it('honours a hint about where the player is looking', () => {
    // Measures 1 and 19 of the Schumann are identical; the hint decides.
    const sim = simulate(schumann, { seed: 4, startMeasure: 19 });
    const f = new Follower(schumann);
    const m = schumann.measures[19];
    f.reset({ fromEvent: m.firstEvent, toEvent: schumann.measures[21].endEvent });
    let st = f.current;
    for (const n of sim.notes.slice(0, 10)) st = f.onNote(n.pitch, n.t);
    expect(schumann.events[st.event].measure).toBeGreaterThanOrEqual(19);
  });

  it('reports being lost on unrelated playing', () => {
    const f = new Follower(clementi);
    let lost = 0;
    const other = simulate(joplin, { seed: 2, startMeasure: 40 });
    for (const n of other.notes.slice(0, 120)) if (f.onNote(n.pitch, n.t).lost || f.current.lock < 0.5) lost++;
    expect(lost).toBeGreaterThan(80);
  });

  it('runs fast enough for a phone', () => {
    const c = evaluate(joplin, { ...SIM_PROFILES.rough, seed: 1 });
    expect(c.ms / c.notes).toBeLessThan(2);
  });
});

describe('analysis', () => {
  it('summarises a clean run', () => {
    const sim = simulate(clementi, { seed: 3 });
    const { summary } = analyze(clementi, sim.notes);
    expect(summary.errors.wrong + summary.errors.missed + summary.errors.extra).toBe(0);
    expect(summary.measuresCovered).toBe(38);
    expect(summary.passes.length).toBe(1);
    expect(summary.tempo.medianQpm).toBeGreaterThan(130);
    expect(summary.tempo.medianQpm).toBeLessThan(170);
    expect(summary.hands.played[0]).toBeGreaterThan(0.99);
    expect(summary.hands.played[1]).toBeGreaterThan(0.99);
  });

  it('counts errors close to the truth', () => {
    const sim = simulate(clementi, { ...SIM_PROFILES.typical, seed: 3, stutterRate: 0 });
    const { summary } = analyze(clementi, sim.notes);
    const truthWrong = sim.notes.filter((n) => n.truth === 'wrong').length;
    expect(Math.abs(summary.errors.wrong - truthWrong)).toBeLessThanOrEqual(3);
    expect(Math.abs(summary.errors.missed - sim.omitted.length)).toBeLessThanOrEqual(4);
    expect(summary.passes.length).toBeGreaterThan(1);
    expect(summary.tempo.hesitations).toBeGreaterThan(0);
  });

  it('does not count the silent hand as missed notes', () => {
    const sim = simulate(clementi, { ...SIM_PROFILES.rightHand, seed: 3, wrongRate: 0, omitRate: 0 });
    const { summary } = analyze(clementi, sim.notes);
    expect(summary.errors.missed).toBeLessThanOrEqual(3);
    expect(summary.hands.played[0]).toBeGreaterThan(0.95);
    expect(summary.hands.played[1]).toBeLessThan(0.1);
  });

  it('spots a wrong note that is played the same way every time', () => {
    const base = simulate(clementi, { seed: 5, restartRate: 0 });
    const firstPass = base.notes.filter((n) => clementi.events[n.truthEvent].measure < 4);
    const target = firstPass.find((n) => clementi.events[n.truthEvent].measure === 2)!.truthNote;
    const notes = [];
    let offset = 0;
    for (let rep = 0; rep < 3; rep++) {
      for (const n of firstPass) notes.push({ ...n, t: n.t + offset, pitch: n.truthNote === target ? n.pitch + 2 : n.pitch });
      offset = notes[notes.length - 1].t + 3000;
    }
    const { summary } = analyze(clementi, notes);
    expect(summary.consistent.length).toBe(1);
    expect(summary.consistent[0].note).toBe(target);
    expect(summary.consistent[0].times).toBe(3);
  });
});

describe('identification', () => {
  it('tells the pieces apart', () => {
    const candidates = scores.map((score, i) => ({ id: String(i), score }));
    scores.forEach((s, i) => {
      const sim = simulate(s, { ...SIM_PROFILES.typical, seed: 9, startMeasure: 4 });
      const result = identify(sim.notes, candidates);
      expect(result.id).toBe(String(i));
    });
  });

  it('says so when nothing fits', () => {
    const candidates = [bach, clementi].map((score, i) => ({ id: String(i), score }));
    const sim = simulate(joplin, { seed: 9 });
    expect(identify(sim.notes, candidates).id).toBeNull();
  });

  it('splits a recording at long silences', () => {
    const a = simulate(bach, { seed: 1, maxMeasures: 4 }).notes;
    const b = simulate(clementi, { seed: 1, maxMeasures: 4 }).notes.map((n) => ({ ...n, t: n.t + a[a.length - 1].t + 30000 }));
    const stretches = splitStretches([...a, ...b]);
    expect(stretches.length).toBe(2);
    expect(stretches[0].to).toBe(a.length);
  });
});

describe('midi files', () => {
  it('round-trips a recording to within a tenth of a millisecond', () => {
    const sim = simulate(clementi, { seed: 2, maxMeasures: 8 });
    for (const n of sim.notes) n.dur = 150;
    const bytes = writeMidi(notesToEvents(sim.notes));
    const back = readMidi(bytes);
    expect(back.notes.length).toBe(sim.notes.length);
    back.notes.forEach((n, i) => {
      expect(Math.abs(n.t - sim.notes[i].t)).toBeLessThan(0.11);
      expect(n.pitch).toBe(sim.notes[i].pitch);
    });
    expect(eventsToRecording(notesToEvents(sim.notes)).notes[3].dur).toBeCloseTo(150, 5);
  });
});

describe('statistics', () => {
  it('pulls small samples toward the average', () => {
    const few = shrunkRate(1, 3, 0.05);
    const many = shrunkRate(100, 300, 0.05);
    expect(few.rate).toBeLessThan(0.15);
    expect(many.rate).toBeGreaterThan(0.3);
    expect(few.upper - few.lower).toBeGreaterThan(many.upper - many.lower);
    expect(betaQuantile(0.5, 2, 2)).toBeCloseTo(0.5, 4);
  });
});


describe('display', () => {
  it('replaces only the finished line', () => {
    expect(leapfrogSlots(0, 2, 10)).toEqual([0, 1]);
    expect(leapfrogSlots(1, 2, 10)).toEqual([2, 1]);
    expect(leapfrogSlots(2, 2, 10)).toEqual([2, 3]);
    expect(leapfrogSlots(4, 3, 10)).toEqual([6, 4, 5]);
    expect(leapfrogSlots(9, 2, 10)).toEqual([-1, 9]);
  });

  it('keeps the right line on screen through typical practice without flicker', () => {
    // Four measures per line.
    for (const s of scores) {
      const lineOfMeasure = s.measures.map((m) => Math.floor(m.index / 4));
      const measureOfEvent = s.events.map((e) => e.measure);
      let right = 0;
      let total = 0;
      let changes = 0;
      let trueChanges = 0;
      for (let seed = 1; seed <= 3; seed++) {
        const sim = simulate(s, { ...SIM_PROFILES.typical, seed });
        const f = new Follower(s);
        const tracker = new LineTracker(lineOfMeasure, measureOfEvent);
        let prevTrue = 0;
        for (const n of sim.notes) {
          const before = tracker.line;
          const line = tracker.update(f.onNote(n.pitch, n.t));
          if (line !== before) changes++;
          const trueLine = lineOfMeasure[s.events[n.truthEvent].measure];
          if (trueLine !== prevTrue) trueChanges++;
          prevTrue = trueLine;
          total++;
          if (line === trueLine) right++;
        }
      }
      // The repetitive pieces are the hard ones: a restart can land on an identical passage.
      expect(right / total).toBeGreaterThan(0.9);
      // Not many more line changes than the pianist actually made.
      expect(changes).toBeLessThan(trueChanges * 1.5 + 4);
    }
  });
});

describe('history', () => {
  it('learns that errors rise with tempo and where the limit is', () => {
    const records = [];
    let at = Date.UTC(2026, 0, 1);
    for (const tempoScale of [0.5, 0.6, 0.7, 0.8, 0.9, 1.0]) {
      for (let seed = 1; seed <= 2; seed++) {
        const sim = simulate(clementi, { seed: seed + tempoScale * 100, tempoScale, wrongRate: 0.002 + 0.12 * Math.pow(tempoScale, 4) });
        records.push({ at, summary: analyze(clementi, sim.notes).summary });
        at += 86400000;
      }
    }
    const h = pieceHistory(clementi, records);
    expect(h.points.length).toBe(12);
    expect(h.tempoEffect).not.toBeNull();
    expect(h.tempoEffect!).toBeGreaterThan(0.5);
    expect(h.cleanTempo.length).toBeGreaterThan(10);
    const marked = clementi.tempoQpm;
    const typical = h.cleanTempo[Math.floor(h.cleanTempo.length / 2)].cleanQpm;
    expect(typical).toBeGreaterThan(marked * 0.5);
    expect(typical).toBeLessThan(marked * 1.05);
    // Early slow sessions are cleaner than late fast ones.
    expect(h.points[0].rate).toBeLessThan(h.points[11].rate);
  });

  it('writes a brief that names the trouble measures and their notes', () => {
    const sim = simulate(clementi, { ...SIM_PROFILES.typical, seed: 3 });
    const { summary } = analyze(clementi, sim.notes);
    const brief = buildAdviceBrief(clementi, summary, null);
    expect(brief).toContain('TROUBLE SPOTS');
    expect(brief).toMatch(/Measure \d+: \d+ of \d+ notes/);
    expect(brief).toMatch(/RH \(beat:notes\)/);
  });
});

describe('hanon', () => {
  const key = (id: string) => HANON_KEYS.find((k) => k.id === id)!;

  it('has the notes of exercise 1, both hands an octave apart', () => {
    const p = hanonPitches(1, key('C'));
    expect(p.rh.slice(0, 16)).toEqual([48, 52, 53, 55, 57, 55, 53, 52, 50, 53, 55, 57, 59, 57, 55, 53]);
    expect(p.lh.slice(0, 8)).toEqual([36, 40, 41, 43, 45, 43, 41, 40]);
    expect(p.rh.length).toBe(29 * 8);
    expect(p.rhEnd).toEqual([48]);
    // The descent starts from the G two octaves up.
    expect(p.rh.slice(14 * 8, 14 * 8 + 8)).toEqual([79, 76, 74, 72, 71, 72, 74, 76]);
  });

  it('moves every exercise to every key by an exact interval', () => {
    const offsets: Record<string, number> = { C: 0, G: -5, D: 2, A: -3, E: 4, B: -1, Fs: 6, Db: 1, Ab: -4, Eb: 3, Bb: -2, F: 5 };
    for (let n = 1; n <= HANON_COUNT; n++) {
      const c = hanonPitches(n, key('C'));
      for (const k of HANON_KEYS) {
        const t = hanonPitches(n, k);
        expect(t.rh.every((p, i) => p - c.rh[i] === offsets[k.id])).toBe(true);
        expect(t.lh.every((p, i) => p - c.lh[i] === offsets[k.id])).toBe(true);
      }
    }
  });

  it('round-trips its ids', () => {
    expect(hanonId(7, 'C')).toBe('hanon-07');
    expect(hanonId(7, 'Eb')).toBe('hanon-07@Eb');
    expect(parseHanonId('hanon-07@Eb')).toEqual({ n: 7, key: key('Eb') });
    expect(parseHanonId('hanon-07')?.key.id).toBe('C');
    expect(parseHanonId('hanon-99')).toBeNull();
    expect(parseHanonId('builtin-bach-bwv846')).toBeNull();
  });

  it('engraves as a two-staff score with the same notes, in a sharp and a flat key', async () => {
    for (const k of ['Fs', 'Db']) {
      const { model } = await loadScoreData(hanonMusicXml(3, key(k)), 'hanon');
      const want = hanonPitches(3, key(k));
      expect(model.staves).toBe(2);
      expect(model.measures.length).toBe(want.rh.length / 8 + 1);
      expect(model.tempoQpm).toBe(60);
      expect(model.jumps).toEqual([{ fromMeasure: want.rh.length / 8 - 1, toMeasure: 0 }]);
      const upper = model.notes.filter((n) => n.staff === 1).map((n) => n.pitch);
      const lower = model.notes.filter((n) => n.staff === 2).map((n) => n.pitch);
      expect(upper).toEqual([...want.rh, ...want.rhEnd]);
      expect(lower).toEqual([...want.lh, ...want.lhEnd]);
    }
  });
});

describe('library sources', () => {
  it('reads the Beethoven and Chopin pieces and follows them', async () => {
    const expected: Record<string, number> = {
      'beethoven-sonata14-1.krn': 69,
      'beethoven-sonata14-2.krn': 64,
      'chopin-op28-no4-prelude.krn': 26,
      'chopin-op9-no2-nocturne.krn': 37,
    };
    for (const [file, measures] of Object.entries(expected)) {
      const s = await loadScoreFile(`library/sources/${file}`);
      expect(s.measures.length).toBe(measures);
      expect(s.staves).toBe(2);
      const c = evaluate(s, { seed: 5 });
      expect(c.measureOk / c.notes).toBeGreaterThan(0.99);
      const t = evaluate(s, { ...SIM_PROFILES.typical, seed: 5 });
      expect(t.measureOk / t.notes).toBeGreaterThan(0.9);
    }
  });

  it('tells similar exercises apart', async () => {
    const candidates = [];
    for (let n = 1; n <= 8; n++) candidates.push({ id: hanonId(n, 'C'), score: (await loadScoreData(hanonMusicXml(n, HANON_KEYS[0]), 'hanon')).model });
    candidates.push({ id: 'd', score: (await loadScoreData(hanonMusicXml(2, HANON_KEYS[2]), 'hanon')).model });
    for (const c of candidates) {
      const sim = simulate(c.score, { ...SIM_PROFILES.typical, seed: 7, startMeasure: 6, maxMeasures: 30 });
      expect(identify(sim.notes, candidates).id).toBe(c.id);
    }
  });
});

describe('microphone', () => {
  /** A plucked-string-like tone: partials that start together and die away. */
  function tones(notes: Array<{ t: number; pitch: number }>, sampleRate: number, seconds: number): Float32Array {
    const out = new Float32Array(Math.round(seconds * sampleRate));
    for (const n of notes) {
      const f0 = 440 * Math.pow(2, (n.pitch - 69) / 12);
      const start = Math.round((n.t / 1000) * sampleRate);
      for (let h = 1; h <= 8 && h * f0 < 8000; h++) {
        const w = (2 * Math.PI * h * f0) / sampleRate;
        for (let i = start; i < out.length; i++) {
          const tau = (i - start) / sampleRate;
          out[i] += (0.12 / h) * Math.min(1, tau / 0.004) * Math.exp(-tau * (1.2 + 0.5 * h)) * Math.sin(w * (i - start));
        }
      }
    }
    return out;
  }

  function hear(samples: Float32Array, sampleRate: number) {
    const d = new OnsetDetector(sampleRate);
    const heard = [];
    for (let i = 0; i < samples.length; i += 2048) heard.push(...d.process(samples.subarray(i, i + 2048)));
    return heard;
  }

  it('hears a scale note by note, at the right times', () => {
    const scale = [48, 50, 52, 53, 55, 57, 59, 60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 77, 79, 81, 83, 84];
    const notes = scale.map((pitch, i) => ({ t: 300 + i * 220, pitch }));
    for (const sampleRate of [44100, 48000]) {
      const heard = hear(tones(notes, sampleRate, 5.6), sampleRate);
      const hits = notes.filter((n) => heard.some((h) => h.pitch === n.pitch && Math.abs(h.t - n.t) < 60));
      expect(hits.length).toBeGreaterThanOrEqual(scale.length - 2);
      // Extra detections are echoes of a struck note's own partials (an octave,
      // a twelfth, … above it), which the follower expects. Anything else is rare.
      const unexplained = heard.filter((h) => !notes.some((n) => Math.abs(h.t - n.t) < 80 && (n.pitch === h.pitch || HARMONIC_INTERVALS.includes(h.pitch - n.pitch))));
      expect(unexplained.length).toBeLessThanOrEqual(6);
      expect(heard.length).toBeLessThanOrEqual(2.5 * scale.length);
    }
  });

  it('hears the notes of a chord and stays quiet in silence', () => {
    const chord = [48, 64, 67].map((pitch) => ({ t: 400, pitch }));
    const heard = hear(tones(chord, 48000, 1.6), 48000);
    expect(heard.filter((h) => h.pitch === 48).length).toBe(1);
    expect(heard.filter((h) => h.pitch === 64).length).toBe(1);
    expect(hear(new Float32Array(48000), 48000).length).toBe(0);
  });

  it('follows the Bach prelude from rendered piano audio', () => {
    if (!haveSynth()) return; // needs FluidSynth and a piano soundfont
    const r = micRun(bach, { seed: 3, maxMeasures: 16 }, { phoneMic: true, noiseDb: 35 }, MIC_PARAMS);
    expect(r.hit / r.truth).toBeGreaterThan(0.6);
    expect(r.followOk / r.followN).toBeGreaterThan(0.9);
  });
});
