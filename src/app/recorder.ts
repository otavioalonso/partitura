// Records every note the keyboard sends, whether or not a sheet is open.
// Events are saved to the device every few seconds, so closing the tab or a
// crash loses almost nothing. A session ends after a few minutes of silence.

import { writeMidi, type RawEvent } from '../core/midifile';
import { db, MIC_DEVICE, newId, requestPersistence, type SessionEvent, type SessionRecord } from './db';
import { input } from './midi';
import { analyseSession, touchData } from './pipeline';
import { Store } from './store';

const FLUSH_MS = 4000;
const IDLE_END_MS = 3 * 60 * 1000;

export interface RecorderState {
  recording: boolean;
  sessionId: string | null;
  notes: number;
  startedAt: number | null;
}

class Recorder {
  readonly state = new Store<RecorderState>({ recording: false, sessionId: null, notes: 0, startedAt: null });
  private t0 = 0;
  private seq = 0;
  private pending: RawEvent[] = [];
  private pendingApp: SessionEvent[] = [];
  private lastEventAt = 0;
  private flushTimer = 0;
  private idleTimer = 0;
  private openSheet: string | null = null;
  private writing: Promise<void> = Promise.resolve();
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    input.onEvent((e) => this.onEvent(e));
    const save = () => void this.flush();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') save();
    });
    window.addEventListener('pagehide', save);
  }

  /** Time in the current recording, or null when not recording. */
  now(): number | null {
    return this.state.get().recording ? performance.now() - this.t0 : null;
  }

  /** Converts an input timestamp to recording time. */
  toSessionTime(t: number): number {
    return t - this.t0;
  }

  /** Note which sheet is on screen; it is evidence for identifying the piece later. */
  setOpenSheet(scoreId: string | null): void {
    if (scoreId === this.openSheet) return;
    this.openSheet = scoreId;
    this.logApp({ type: scoreId ? 'sheet-open' : 'sheet-close', scoreId: scoreId ?? undefined });
  }

  logApp(e: Omit<SessionEvent, 't'>): void {
    if (!this.state.get().recording) return;
    this.pendingApp.push({ ...e, t: performance.now() - this.t0 });
  }

  private onEvent(e: RawEvent): void {
    const isNoteOn = e.type === 0x90 && e.b > 0;
    if (!this.state.get().recording) {
      if (!isNoteOn) return;
      this.begin(e.t);
    }
    this.pending.push({ ...e, t: Math.max(0, e.t - this.t0) });
    this.lastEventAt = performance.now();
    if (isNoteOn) {
      const s = this.state.get();
      this.state.set({ ...s, notes: s.notes + 1 });
      window.clearTimeout(this.idleTimer);
      this.idleTimer = window.setTimeout(() => void this.end(), IDLE_END_MS);
    }
  }

  private begin(t: number): void {
    const id = newId();
    this.t0 = t;
    this.seq = 0;
    this.pending = [];
    this.pendingApp = this.openSheet ? [{ t: 0, type: 'sheet-open', scoreId: this.openSheet }] : [];
    const startedAt = Date.now() - Math.max(0, performance.now() - t);
    this.state.set({ recording: true, sessionId: id, notes: 0, startedAt });
    const record: SessionRecord = {
      id,
      startedAt,
      durationMs: 0,
      noteCount: 0,
      device: input.state.get().demo ? 'Demo pianist' : input.state.get().mic ? MIC_DEVICE : input.state.get().devices.join(', ') || 'Keyboard',
      midi: null,
      events: [],
      complete: false,
      analysed: 0,
      updatedAt: Date.now(),
    };
    this.writing = this.writing.then(async () => {
      await (await db()).put('sessions', record);
    });
    void requestPersistence();
    this.flushTimer = window.setInterval(() => void this.flush(), FLUSH_MS);
  }

  /** Write what has been played since the last save. */
  flush(): Promise<void> {
    const id = this.state.get().sessionId;
    if (!id || (!this.pending.length && !this.pendingApp.length)) return this.writing;
    const chunk = { sessionId: id, seq: this.seq++, events: this.pending, appEvents: this.pendingApp };
    this.pending = [];
    this.pendingApp = [];
    this.writing = this.writing
      .then(async () => {
        await (await db()).put('chunks', chunk);
      })
      .catch((err) => console.error('Could not save recording chunk', err));
    return this.writing;
  }

  /** Close the current recording and analyse it. Returns the session id. */
  async end(): Promise<string | null> {
    const id = this.state.get().sessionId;
    if (!id) return null;
    window.clearInterval(this.flushTimer);
    window.clearTimeout(this.idleTimer);
    await this.flush();
    this.state.set({ recording: false, sessionId: null, notes: 0, startedAt: null });
    await assemble(id);
    await analyseSession(id);
    return id;
  }
}

/** Builds the stored recording from its saved chunks. */
async function assemble(sessionId: string): Promise<void> {
  const d = await db();
  const session = await d.get('sessions', sessionId);
  if (!session) return;
  const chunks = (await d.getAllFromIndex('chunks', 'sessionId', sessionId)).sort((a, b) => a.seq - b.seq);
  const events: RawEvent[] = [];
  const appEvents: SessionEvent[] = [];
  for (const c of chunks) {
    events.push(...c.events);
    appEvents.push(...c.appEvents);
  }
  const noteCount = events.filter((e) => e.type === 0x90 && e.b > 0).length;
  if (noteCount === 0) {
    await d.delete('sessions', sessionId);
  } else {
    session.midi = writeMidi(events);
    session.events = appEvents.sort((a, b) => a.t - b.t);
    session.noteCount = noteCount;
    session.durationMs = events[events.length - 1].t;
    session.complete = true;
    session.updatedAt = Date.now();
    await d.put('sessions', session);
  }
  const tx = d.transaction('chunks', 'readwrite');
  for (const c of chunks) await tx.store.delete([c.sessionId, c.seq]);
  await tx.done;
  touchData();
}

/** Finish recordings that were cut short by the app closing. */
export async function recoverSessions(): Promise<void> {
  const d = await db();
  const open = (await d.getAll('sessions')).filter((s) => !s.complete);
  const current = recorder.state.get().sessionId;
  for (const s of open) {
    if (s.id === current) continue;
    await assemble(s.id);
    await analyseSession(s.id);
  }
}

export const recorder = new Recorder();
