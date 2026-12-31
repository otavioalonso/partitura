// Runs one sheet: listens to the keyboard, follows the score, decides which
// line to show, and works out the marks to draw when playing stops.

import { analyze, type Summary } from '../core/analysis';
import { LineTracker } from '../core/display';
import { Follower, MIC_PARAMS, type FollowerState } from '../core/follower';
import type { RawEvent } from '../core/midifile';
import type { PerfNote, ScoreModel } from '../core/types';
import type { Engraving } from './engrave';
import { input } from './midi';
import { recorder } from './recorder';
import { Store } from './store';

export interface PracticeState {
  /** Line the display is on. */
  line: number;
  /** Measure index being played, -1 before the first note. */
  measure: number;
  event: number;
  heard: number;
  /** True from the first note until playing has paused for a moment. */
  playing: boolean;
  lost: boolean;
  lock: number;
  confidence: number;
  qpm: number;
  hands: [number, number];
  /** Fraction of the way through the current line, for scrolling. */
  progress: number;
  /** Marks from the playing so far: score note id -> outcome. */
  marks: Map<string, 'wrong' | 'missed'>;
  summary: Summary | null;
}

const PAUSE_MS = 1800;

export class Practice {
  readonly state: Store<PracticeState>;
  private follower: Follower;
  private tracker: LineTracker;
  private notes: PerfNote[] = [];
  private open = new Map<number, PerfNote[]>();
  private pauseTimer = 0;
  private unsubscribe: () => void;
  private measureOfEvent: Int32Array;
  private engraving: Engraving;
  /** Whether the notes come from the microphone. */
  private mic: boolean;
  private unsubscribeSource: () => void;

  constructor(
    readonly score: ScoreModel,
    engraving: Engraving,
    readonly scoreId: string,
  ) {
    this.engraving = engraving;
    this.measureOfEvent = Int32Array.from(score.events.map((e) => e.measure));
    this.mic = input.state.get().mic;
    this.follower = new Follower(score, this.mic ? MIC_PARAMS : {});
    this.tracker = new LineTracker(engraving.lineOfMeasure, this.measureOfEvent);
    this.state = new Store<PracticeState>({
      line: 0, measure: -1, event: -1, heard: 0, playing: false, lost: false, lock: 0, confidence: 0, qpm: 0,
      hands: [1, 1], progress: 0, marks: new Map(), summary: null,
    });
    this.unsubscribe = input.onEvent((e) => this.onEvent(e));
    // Switching between keyboard and microphone changes how notes are trusted.
    this.unsubscribeSource = input.state.subscribe((s) => {
      if (s.mic === this.mic) return;
      this.mic = s.mic;
      this.follower = new Follower(this.score, this.mic ? MIC_PARAMS : {});
      this.clear();
    });
  }

  dispose(): void {
    this.unsubscribe();
    this.unsubscribeSource();
    window.clearTimeout(this.pauseTimer);
  }

  /** The layout changed (rotation, note size): keep the place. */
  setEngraving(engraving: Engraving): void {
    const s = this.state.get();
    this.engraving = engraving;
    this.tracker = new LineTracker(engraving.lineOfMeasure, this.measureOfEvent);
    const measure = s.measure >= 0 ? s.measure : this.firstMeasureOfLine(Math.min(s.line, engraving.lines.length - 1));
    const line = engraving.lineOfMeasure[Math.max(0, measure)] ?? 0;
    this.tracker.setLine(line);
    this.state.update({ line });
  }

  private firstMeasureOfLine(line: number): number {
    return this.engraving.lines[Math.max(0, Math.min(this.engraving.lines.length - 1, line))]?.firstMeasure ?? 0;
  }

  /** The player turned to another line by hand: look for them there. */
  goToLine(line: number): void {
    const lines = this.engraving.lines;
    const k = Math.max(0, Math.min(lines.length - 1, line));
    const from = this.score.measures[lines[k].firstMeasure].firstEvent;
    const lastLine = lines[Math.min(lines.length - 1, k + 1)];
    const to = this.score.measures[lastLine.lastMeasure].endEvent;
    this.follower.reset({ fromEvent: from, toEvent: to });
    this.tracker.setLine(k);
    recorder.logApp({ type: 'hint', value: lines[k].firstMeasure });
    this.state.update({ line: k, measure: -1, event: -1, lost: false, lock: 0, confidence: 0, progress: 0 });
  }

  goToMeasure(measure: number): void {
    this.goToLine(this.engraving.lineOfMeasure[Math.max(0, Math.min(this.score.measures.length - 1, measure))] ?? 0);
  }

  /** Forget the marks and what was played in this sheet so far. */
  clear(): void {
    this.notes = [];
    this.open.clear();
    this.state.update({ marks: new Map(), summary: null, heard: 0 });
  }

  private onEvent(e: RawEvent): void {
    if (e.type === 0x80 || (e.type === 0x90 && e.b === 0)) {
      const n = this.open.get(e.a)?.shift();
      if (n) n.dur = Math.max(0, e.t - n.t);
      return;
    }
    if (e.type !== 0x90) return;
    const note: PerfNote = { t: e.t, pitch: e.a, vel: e.b };
    this.notes.push(note);
    const list = this.open.get(e.a);
    if (list) list.push(note);
    else this.open.set(e.a, [note]);

    const st = this.follower.onNote(e.a, e.t);
    const before = this.tracker.line;
    const line = this.tracker.update(st);
    if (line !== before) recorder.logApp({ type: 'line', value: line });
    this.publish(st, line);

    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = window.setTimeout(() => this.onPause(), PAUSE_MS);
  }

  private publish(st: FollowerState, line: number): void {
    const prev = this.state.get();
    const measure = st.event >= 0 ? this.measureOfEvent[st.event] : -1;
    let progress = prev.progress;
    if (st.event >= 0 && !st.lost && this.engraving.lineOfMeasure[measure] === line) {
      const l = this.engraving.lines[line];
      const start = this.score.measures[l.firstMeasure].startBeat;
      const lastM = this.score.measures[l.lastMeasure];
      const span = lastM.startBeat + lastM.durBeats - start;
      progress = span > 0 ? Math.max(0, Math.min(1, (this.score.events[st.event].beat - start) / span)) : 0;
    } else if (line !== prev.line) progress = 0;
    this.state.set({
      ...prev,
      line,
      measure,
      event: st.event,
      heard: prev.heard + 1,
      playing: true,
      lost: st.lost,
      lock: st.lock,
      confidence: st.confidence,
      qpm: st.msPerBeat > 0 ? 60000 / st.msPerBeat : 0,
      hands: this.follower.handPresence,
      progress,
    });
  }

  /** Playing stopped for a moment: analyse what was played and prepare the marks. */
  private onPause(): void {
    if (this.notes.length < 4) {
      this.state.update({ playing: false });
      return;
    }
    const { summary } = analyze(this.score, this.notes, undefined, this.mic ? MIC_PARAMS : {});
    const marks = new Map<string, 'wrong' | 'missed'>();
    // Through the microphone, single wrong or missed notes cannot be trusted enough to mark.
    for (const m of this.mic ? [] : summary.marks) {
      const id = this.score.notes[m.note].id;
      if (m.outcome === 'wrong' || !marks.has(id)) marks.set(id, m.outcome);
    }
    this.state.update({ playing: false, marks, summary });
  }
}
