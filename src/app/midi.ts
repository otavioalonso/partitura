// Keyboard input. Real keyboards arrive through the browser's MIDI interface;
// the demo pianist and the tests feed the same stream through `inject`.

import type { RawEvent } from '../core/midifile';
import { Store } from './store';

export type MidiStatus = 'unsupported' | 'idle' | 'asking' | 'denied' | 'no-device' | 'connected';

export interface InputState {
  status: MidiStatus;
  devices: string[];
  /** Notes heard since the app started. */
  notes: number;
  lastPitch: number | null;
  demo: boolean;
  /** Notes are coming from the microphone, so they are approximate. */
  mic: boolean;
  error: string | null;
}

type Listener = (e: RawEvent) => void;

class Input {
  readonly state = new Store<InputState>({
    status: typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator ? 'idle' : 'unsupported',
    devices: [],
    notes: 0,
    lastPitch: null,
    demo: false,
    mic: false,
    error: null,
  });
  private listeners = new Set<Listener>();
  private access: MIDIAccess | null = null;

  onEvent(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Feed an event as if it came from a keyboard. `t` is in performance.now() time. */
  inject(e: RawEvent): void {
    if (e.type === 0x90 && e.b > 0) {
      const s = this.state.get();
      this.state.set({ ...s, notes: s.notes + 1, lastPitch: e.a });
    }
    for (const l of this.listeners) l(e);
  }

  /** Connect silently when the browser already has permission. */
  async autoConnect(): Promise<void> {
    if (this.state.get().status !== 'idle') return;
    try {
      const perm = await navigator.permissions.query({ name: 'midi' as PermissionName });
      if (perm.state === 'granted') await this.connect();
    } catch {
      /* permission query not supported: wait for the player to tap Connect */
    }
  }

  async connect(): Promise<void> {
    if (!('requestMIDIAccess' in navigator)) {
      this.state.update({ status: 'unsupported' });
      return;
    }
    this.state.update({ status: 'asking', error: null });
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
    } catch (err) {
      this.state.update({ status: 'denied', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.access.onstatechange = () => this.refresh();
    this.refresh();
  }

  private refresh(): void {
    if (!this.access) return;
    const names: string[] = [];
    this.access.inputs.forEach((port) => {
      if (port.state === 'disconnected') return;
      names.push(port.name || 'MIDI device');
      port.onmidimessage = (ev) => this.onMessage(ev);
    });
    this.state.update({ status: names.length ? 'connected' : 'no-device', devices: names });
  }

  private onMessage(ev: MIDIMessageEvent): void {
    const d = ev.data;
    if (!d || d.length < 2) return;
    const type = d[0] & 0xf0;
    if (type !== 0x90 && type !== 0x80 && type !== 0xb0) return;
    // Device timestamps are steadier than the time the event reached the page.
    const t = ev.timeStamp > 0 ? ev.timeStamp : performance.now();
    this.inject({ t, type, a: d[1], b: d[2] ?? 0 });
  }
}

export const input = new Input();
