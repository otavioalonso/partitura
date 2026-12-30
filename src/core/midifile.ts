// Standard MIDI file reading and writing. Recordings are stored as type-0 files
// with a fixed tempo and a tick of 0.1 ms, so tick counts are wall-clock time.

import type { PerfControl, PerfNote } from './types';

export interface Recording {
  notes: PerfNote[];
  controls: PerfControl[];
  durationMs: number;
}

/** Raw event as it came from the keyboard. Times in ms from the session start. */
export interface RawEvent {
  t: number;
  /** Status byte without channel: 0x90 note on, 0x80 note off, 0xB0 controller. */
  type: number;
  a: number;
  b: number;
}

const TICKS_PER_QUARTER = 5000;
const US_PER_QUARTER = 500000; // 120 bpm, so one tick is 0.1 ms
const TICK_MS = US_PER_QUARTER / 1000 / TICKS_PER_QUARTER;

function varLen(value: number, out: number[]): void {
  let v = Math.max(0, Math.round(value));
  const bytes = [v & 0x7f];
  while ((v = Math.floor(v / 128)) > 0) bytes.unshift((v & 0x7f) | 0x80);
  out.push(...bytes);
}

export function writeMidi(events: RawEvent[]): Uint8Array {
  const sorted = [...events].sort((x, y) => x.t - y.t);
  const track: number[] = [];
  track.push(0x00, 0xff, 0x51, 0x03, (US_PER_QUARTER >> 16) & 0xff, (US_PER_QUARTER >> 8) & 0xff, US_PER_QUARTER & 0xff);
  let lastTick = 0;
  for (const e of sorted) {
    const tick = Math.max(lastTick, Math.round(e.t / TICK_MS));
    varLen(tick - lastTick, track);
    lastTick = tick;
    track.push(e.type & 0xf0, e.a & 0x7f, e.b & 0x7f);
  }
  track.push(0x00, 0xff, 0x2f, 0x00);
  const out = new Uint8Array(14 + 8 + track.length);
  const view = new DataView(out.buffer);
  out.set([0x4d, 0x54, 0x68, 0x64], 0);
  view.setUint32(4, 6);
  view.setUint16(8, 0);
  view.setUint16(10, 1);
  view.setUint16(12, TICKS_PER_QUARTER);
  out.set([0x4d, 0x54, 0x72, 0x6b], 14);
  view.setUint32(18, track.length);
  out.set(track, 22);
  return out;
}

/** Reads any standard MIDI file (types 0 and 1), honouring tempo changes. */
export function readMidiEvents(data: Uint8Array): RawEvent[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = (o: number) => String.fromCharCode(data[o], data[o + 1], data[o + 2], data[o + 3]);
  if (data.length < 14 || tag(0) !== 'MThd') throw new Error('Not a MIDI file');
  const headerLen = view.getUint32(4);
  const nTracks = view.getUint16(10);
  const division = view.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported');

  interface Timed { tick: number; kind: 'tempo' | 'event'; us?: number; ev?: Omit<RawEvent, 't'>; order: number }
  const all: Timed[] = [];
  let order = 0;
  let offset = 8 + headerLen;
  for (let tr = 0; tr < nTracks && offset + 8 <= data.length; tr++) {
    if (tag(offset) !== 'MTrk') break;
    const len = view.getUint32(offset + 4);
    let p = offset + 8;
    const end = Math.min(data.length, p + len);
    let tick = 0;
    let running = 0;
    while (p < end) {
      let delta = 0;
      let byte: number;
      do {
        byte = data[p++];
        delta = delta * 128 + (byte & 0x7f);
      } while (byte & 0x80 && p < end);
      tick += delta;
      let status = data[p];
      if (status < 0x80) status = running;
      else p++;
      if (status === 0xff) {
        const type = data[p++];
        let l = 0;
        do {
          byte = data[p++];
          l = l * 128 + (byte & 0x7f);
        } while (byte & 0x80 && p < end);
        if (type === 0x51 && l === 3) {
          all.push({ tick, kind: 'tempo', us: (data[p] << 16) | (data[p + 1] << 8) | data[p + 2], order: order++ });
        }
        p += l;
      } else if (status === 0xf0 || status === 0xf7) {
        let l = 0;
        do {
          byte = data[p++];
          l = l * 128 + (byte & 0x7f);
        } while (byte & 0x80 && p < end);
        p += l;
      } else {
        running = status;
        const type = status & 0xf0;
        const a = data[p++];
        const b = type === 0xc0 || type === 0xd0 ? 0 : data[p++];
        if (type === 0x90 || type === 0x80 || type === 0xb0) all.push({ tick, kind: 'event', ev: { type, a, b }, order: order++ });
      }
    }
    offset = end;
  }
  all.sort((x, y) => x.tick - y.tick || x.order - y.order);
  const events: RawEvent[] = [];
  let us = 500000;
  let lastTick = 0;
  let ms = 0;
  for (const e of all) {
    ms += ((e.tick - lastTick) * us) / division / 1000;
    lastTick = e.tick;
    if (e.kind === 'tempo') us = e.us!;
    else events.push({ t: ms, ...e.ev! });
  }
  return events;
}

/** Pairs note-ons with their releases. */
export function eventsToRecording(events: RawEvent[]): Recording {
  const notes: PerfNote[] = [];
  const controls: PerfControl[] = [];
  const open = new Map<number, PerfNote[]>();
  let last = 0;
  for (const e of events) {
    if (e.t > last) last = e.t;
    if (e.type === 0x90 && e.b > 0) {
      const n: PerfNote = { t: e.t, pitch: e.a, vel: e.b };
      notes.push(n);
      const list = open.get(e.a);
      if (list) list.push(n);
      else open.set(e.a, [n]);
    } else if (e.type === 0x80 || (e.type === 0x90 && e.b === 0)) {
      const n = open.get(e.a)?.shift();
      if (n) n.dur = Math.max(0, e.t - n.t);
    } else if (e.type === 0xb0) {
      controls.push({ t: e.t, controller: e.a, value: e.b });
    }
  }
  notes.sort((x, y) => x.t - y.t);
  return { notes, controls, durationMs: last };
}

export function readMidi(data: Uint8Array): Recording {
  return eventsToRecording(readMidiEvents(data));
}

/** Turns a list of played notes back into raw events (used by the simulator). */
export function notesToEvents(notes: PerfNote[], defaultDurMs = 200): RawEvent[] {
  const events: RawEvent[] = [];
  for (const n of notes) {
    events.push({ t: n.t, type: 0x90, a: n.pitch, b: n.vel });
    events.push({ t: n.t + (n.dur ?? defaultDurMs), type: 0x80, a: n.pitch, b: 0 });
  }
  return events.sort((x, y) => x.t - y.t);
}
