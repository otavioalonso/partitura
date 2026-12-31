// Listening through the microphone when there is no MIDI connection. Detected
// notes go into the same input stream as keyboard notes, marked as coming from
// the microphone so the follower and the reports treat them as approximate.

import type { DetectedNote } from '../core/onsets';
import { input } from './midi';
import { Store } from './store';

export type MicStatus = 'off' | 'asking' | 'listening' | 'denied' | 'unsupported' | 'failed';

export interface MicState {
  status: MicStatus;
  /** Input level, 0 to 1. */
  level: number;
  error: string | null;
}

const KEY = 'partitura.mic';

class Mic {
  readonly state = new Store<MicState>({
    status: typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof AudioWorkletNode !== 'undefined' ? 'off' : 'unsupported',
    level: 0,
    error: null,
  });
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private worker: Worker | null = null;
  /** performance.now() at the first sample of the stream. */
  private base = Infinity;
  private received = 0;
  private offs: Array<{ t: number; pitch: number }> = [];

  get on(): boolean {
    return this.state.get().status === 'listening';
  }

  /** Start again on launch if it was on last time and permission still stands. */
  async resume(): Promise<void> {
    if (localStorage.getItem(KEY) !== 'on' || this.state.get().status !== 'off') return;
    try {
      const perm = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      if (perm.state === 'granted') await this.start();
    } catch {
      /* cannot tell: wait for the player to switch it on */
    }
  }

  async start(): Promise<void> {
    if (this.on || this.state.get().status === 'unsupported') return;
    this.state.update({ status: 'asking', error: null });
    try {
      // The browser's speech processing would mangle a piano.
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (err) {
      this.state.update({ status: 'denied', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    try {
      const context = new AudioContext({ latencyHint: 'interactive' });
      this.context = context;
      await context.audioWorklet.addModule(new URL('mic-worklet.js', document.baseURI).href);
      const worker = new Worker(new URL('./mic-worker.ts', import.meta.url), { type: 'module' });
      this.worker = worker;
      worker.postMessage({ type: 'start', sampleRate: context.sampleRate });
      this.base = Infinity;
      this.received = 0;
      worker.onmessage = (e: MessageEvent<{ level: number; notes: DetectedNote[] }>) => this.onDetected(e.data.level, e.data.notes);
      const node = new AudioWorkletNode(context, 'capture', { numberOfInputs: 1, numberOfOutputs: 0 });
      node.port.onmessage = (e: MessageEvent<Float32Array>) => {
        const samples = e.data;
        this.received += samples.length;
        // The stream's clock, expressed in page time. The earliest estimate has the least delay in it.
        const start = performance.now() - (this.received / context.sampleRate) * 1000;
        if (start < this.base) this.base = start;
        worker.postMessage({ type: 'audio', samples }, [samples.buffer]);
      };
      context.createMediaStreamSource(this.stream).connect(node);
      if (context.state === 'suspended') await context.resume();
      input.state.update({ mic: true });
      this.state.update({ status: 'listening', level: 0 });
      localStorage.setItem(KEY, 'on');
    } catch (err) {
      this.teardown();
      this.state.update({ status: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  }

  stop(): void {
    this.teardown();
    localStorage.setItem(KEY, 'off');
    if (this.state.get().status !== 'unsupported') this.state.update({ status: 'off', level: 0 });
  }

  private teardown(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.context?.close().catch(() => {});
    this.context = null;
    this.worker?.terminate();
    this.worker = null;
    for (const o of this.offs) input.inject({ t: performance.now(), type: 0x80, a: o.pitch, b: 0 });
    this.offs = [];
    input.state.update({ mic: false });
  }

  private onDetected(level: number, notes: DetectedNote[]): void {
    const now = performance.now();
    // Releases are not heard: each note is given a nominal length.
    while (this.offs.length && this.offs[0].t <= now) {
      const o = this.offs.shift()!;
      input.inject({ t: o.t, type: 0x80, a: o.pitch, b: 0 });
    }
    for (const n of notes) {
      const t = this.base + n.t;
      input.inject({ t, type: 0x90, a: n.pitch, b: n.vel });
      this.offs.push({ t: t + 300, pitch: n.pitch });
    }
    const shown = Math.min(1, level * 6);
    if (Math.abs(shown - this.state.get().level) > 0.03) this.state.update({ level: shown });
  }
}

export const mic = new Mic();
