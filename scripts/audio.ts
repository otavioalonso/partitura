// Test audio for the microphone path: renders a played recording through a
// sampled piano (FluidSynth) and reads the result back as samples.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { notesToEvents, writeMidi } from '../src/core/midifile';
import type { PerfNote } from '../src/core/types';

const SOUNDFONT = process.env.SOUNDFONT ?? '/usr/share/sounds/sf2/FluidR3_GM.sf2';

export function haveSynth(): boolean {
  try {
    execFileSync('fluidsynth', ['--version'], { stdio: 'ignore' });
    return fs.existsSync(SOUNDFONT);
  } catch {
    return false;
  }
}

export function readWav(file: string): { sampleRate: number; samples: Float32Array } {
  const b = fs.readFileSync(file);
  let p = 12;
  let sampleRate = 44100;
  let channels = 2;
  let bits = 16;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') {
      channels = b.readUInt16LE(p + 10);
      sampleRate = b.readUInt32LE(p + 12);
      bits = b.readUInt16LE(p + 22);
    } else if (id === 'data') {
      const bytes = bits / 8;
      const n = Math.floor(Math.min(size, b.length - p - 8) / (bytes * channels));
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < channels; c++) s += b.readInt16LE(p + 8 + (i * channels + c) * bytes);
        samples[i] = s / channels / 32768;
      }
      return { sampleRate, samples };
    }
    p += 8 + size + (size & 1);
  }
  throw new Error(`No audio data in ${file}`);
}

export function writeWav(file: string, samples: Float32Array, sampleRate: number): void {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(file, b);
}

export interface RenderOptions {
  sampleRate?: number;
  /** A small phone microphone: little below 200 Hz. */
  phoneMic?: boolean;
  /** Background noise, in dB below the music's peak (for example 35). */
  noiseDb?: number;
  seed?: number;
}

/** Sustains each note until the next one in its hand, as a pianist playing legato would. */
export function withDurations<T extends PerfNote>(notes: T[], staffOf: (n: T) => number): T[] {
  const last = new Map<number, T[]>();
  for (const n of notes) {
    const s = staffOf(n);
    const prev = last.get(s);
    if (prev && n.t - prev[0].t > 25) {
      for (const p of prev) p.dur = Math.max(60, Math.min(1500, n.t - p.t + 30));
      last.set(s, [n]);
    } else if (prev) prev.push(n);
    else last.set(s, [n]);
  }
  for (const group of last.values()) for (const p of group) p.dur ??= 600;
  for (const n of notes) n.dur ??= 300;
  return notes;
}

export function renderPiano(notes: PerfNote[], options: RenderOptions = {}): { sampleRate: number; samples: Float32Array } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'partitura-audio-'));
  const mid = path.join(dir, 'in.mid');
  const wav = path.join(dir, 'out.wav');
  const sampleRate = options.sampleRate ?? 48000;
  fs.writeFileSync(mid, writeMidi(notesToEvents(notes)));
  execFileSync('fluidsynth', ['-ni', '-g', '0.8', '-r', String(sampleRate), '-F', wav, SOUNDFONT, mid], { stdio: 'ignore' });
  const audio = readWav(wav);
  fs.rmSync(dir, { recursive: true, force: true });
  const x = audio.samples;
  if (options.phoneMic) {
    // Two first-order high-pass stages at 200 Hz.
    const a = Math.exp((-2 * Math.PI * 200) / audio.sampleRate);
    for (let stage = 0; stage < 2; stage++) {
      let prevIn = 0;
      let prevOut = 0;
      for (let i = 0; i < x.length; i++) {
        const y = a * (prevOut + x[i] - prevIn);
        prevIn = x[i];
        prevOut = y;
        x[i] = y;
      }
    }
  }
  if (options.noiseDb !== undefined) {
    let peak = 0;
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > peak) peak = Math.abs(x[i]);
    const amp = peak * Math.pow(10, -options.noiseDb / 20);
    let seed = (options.seed ?? 1) >>> 0;
    for (let i = 0; i < x.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      x[i] += amp * ((seed / 4294967296) * 2 - 1);
    }
  }
  return audio;
}
