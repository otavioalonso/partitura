// Measures the microphone path on test audio: how many struck notes are heard,
// how many heard notes are real, and how well the follower keeps its place.
// Usage: tsx scripts/mic-harness.ts [runs]
import { DEFAULT_PARAMS, Follower, type FollowerParams } from '../src/core/follower';
import { HARMONIC_INTERVALS, OnsetDetector, type DetectedNote } from '../src/core/onsets';
import { SIM_PROFILES, simulate, type SimNote, type SimOptions } from '../src/core/simulate';
import type { ScoreModel } from '../src/core/types';
import { renderPiano, withDurations, type RenderOptions } from './audio';
import { loadScoreFile } from './toolkit';

export function detect(samples: Float32Array, sampleRate: number): DetectedNote[] {
  const d = new OnsetDetector(sampleRate);
  const out: DetectedNote[] = [];
  for (let i = 0; i < samples.length; i += 2048) out.push(...d.process(samples.subarray(i, Math.min(samples.length, i + 2048))));
  return out.sort((a, b) => a.t - b.t || a.pitch - b.pitch);
}

export interface MicResult {
  truth: number;
  heard: number;
  hit: number;
  ghosts: number;
  offsetMs: number;
  followOk: number;
  followN: number;
}

export function evaluateMic(score: ScoreModel, sim: SimNote[], heard: DetectedNote[], params: Partial<FollowerParams>): MicResult {
  // Match heard notes to struck notes of the same pitch within 80 ms.
  const used = new Uint8Array(sim.length);
  let hit = 0;
  let ghosts = 0;
  let offset = 0;
  let j0 = 0;
  const truthEvent: number[] = [];
  for (const h of heard) {
    while (j0 < sim.length && sim[j0].t < h.t - 300) j0++;
    let best = -1;
    let nearest = -1;
    for (let j = j0; j < sim.length && sim[j].t < h.t + 300; j++) {
      if (nearest < 0 || Math.abs(sim[j].t - h.t) < Math.abs(sim[nearest].t - h.t)) nearest = j;
      if (used[j] || sim[j].pitch !== h.pitch || Math.abs(sim[j].t - h.t) > 80) continue;
      if (best < 0 || Math.abs(sim[j].t - h.t) < Math.abs(sim[best].t - h.t)) best = j;
    }
    if (best >= 0) {
      used[best] = 1;
      hit++;
      offset += h.t - sim[best].t;
    } else if (nearest >= 0) {
      let kind = 'other';
      for (let j = j0; j < sim.length && sim[j].t < h.t + 120; j++) {
        if (Math.abs(sim[j].t - h.t) < 120 && HARMONIC_INTERVALS.includes(h.pitch - sim[j].pitch)) kind = 'ghost';
      }
      if (kind === 'other') {
        for (let j = Math.max(0, j0 - 40); j < sim.length && sim[j].t < h.t + 120; j++) {
          if (sim[j].pitch === h.pitch && h.t - sim[j].t < 1500 && h.t - sim[j].t > -120) kind = 'again';
        }
      }
      if (kind === 'ghost') ghosts++;
    }
    truthEvent.push(nearest >= 0 ? sim[nearest].truthEvent : -1);
  }
  const f = new Follower(score, params);
  let ok = 0;
  let n = 0;
  heard.forEach((h, i) => {
    const st = f.onNote(h.pitch, h.t);
    if (truthEvent[i] < 0) return;
    n++;
    if (!st.lost && st.event >= 0 && score.events[st.event].measure === score.events[truthEvent[i]].measure) ok++;
  });
  return { truth: sim.length, heard: heard.length, hit, ghosts, offsetMs: hit ? offset / hit : 0, followOk: ok, followN: n };
}

export function micRun(score: ScoreModel, sim: Partial<SimOptions>, render: RenderOptions, params: Partial<FollowerParams>): MicResult {
  const s = simulate(score, sim);
  withDurations(s.notes, (n) => (n.truthNote >= 0 ? score.notes[n.truthNote].staff : 1));
  const audio = renderPiano(s.notes, render);
  return evaluateMic(score, s.notes, detect(audio.samples, audio.sampleRate), params);
}

const SCORES = ['tests/fixtures/clementi-sonatina-op36-no1-i.musicxml', 'library/sources/bach-prelude-c-bwv846.musicxml', 'tests/fixtures/schumann-wild-horseman-op68-no8.mxl', 'library/sources/chopin-op28-no4-prelude.krn', 'library/sources/beethoven-sonata14-1.krn'];

async function main() {
  const { MIC_PARAMS } = await import('../src/core/follower');
  const runs = Number(process.argv[2] ?? 1);
  console.log('piece        profile     audio      struck heard  recall precis ghosts offset  follow(mic) follow(plain)');
  const all = { ok: 0, n: 0 };
  const pct = (a: number, b: number) => (b ? ((100 * a) / b).toFixed(1) : '–').padStart(5);
  for (const file of SCORES) {
    const score = await loadScoreFile(file);
    for (const profile of ['clean', 'typical']) {
      for (const [label, render] of [['studio', {}], ['phone+noise', { phoneMic: true, noiseDb: 35 }]] as Array<[string, RenderOptions]>) {
        const tot = { truth: 0, heard: 0, hit: 0, ghosts: 0, off: 0, ok: 0, n: 0, ok2: 0, n2: 0 };
        for (let seed = 1; seed <= runs; seed++) {
          const s = simulate(score, { ...SIM_PROFILES[profile], seed, maxMeasures: 40 });
          withDurations(s.notes, (n) => (n.truthNote >= 0 ? score.notes[n.truthNote].staff : 1));
          const audio = renderPiano(s.notes, { ...render, seed });
          const heard = detect(audio.samples, audio.sampleRate);
          const a = evaluateMic(score, s.notes, heard, MIC_PARAMS);
          const b = evaluateMic(score, s.notes, heard, DEFAULT_PARAMS);
          tot.truth += a.truth; tot.heard += a.heard; tot.hit += a.hit; tot.ghosts += a.ghosts; tot.off += a.offsetMs; tot.ok += a.followOk; tot.n += a.followN; tot.ok2 += b.followOk; tot.n2 += b.followN;
        }
        all.ok += tot.ok;
        all.n += tot.n;
        console.log(`${score.composer.split(/[ ,]/)[0].slice(0, 10).padEnd(12)} ${profile.padEnd(10)} ${label.padEnd(11)} ${String(tot.truth).padStart(5)} ${String(tot.heard).padStart(5)}  ${pct(tot.hit, tot.truth)}  ${pct(tot.hit, tot.heard)} ${String(tot.ghosts).padStart(5)}  ${(tot.off / runs).toFixed(0).padStart(4)}ms   ${pct(tot.ok, tot.n)}       ${pct(tot.ok2, tot.n2)}`);
      }
    }
  }
  console.log(`\nheard notes placed in the right measure, all cases: ${pct(all.ok, all.n)}%`);
}

if (process.argv[1]?.endsWith('mic-harness.ts')) await main();
