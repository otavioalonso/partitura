// Core data types shared by the follower, the analysis and the app.
// Everything in src/core is free of browser APIs so it runs in tests and workers.

/** One notated note that produces an onset (tied continuations are excluded). */
export interface ScoreNote {
  /** Index into ScoreModel.notes. */
  index: number;
  /** Element id in the engraving, used to locate the note on the page. */
  id: string;
  pitch: number;
  /** 1 = upper staff (usually right hand), 2 = lower staff. */
  staff: number;
  event: number;
  measure: number;
  grace: boolean;
  /** Carries a trill, mordent or turn: extra neighbour notes are expected. */
  ornament: boolean;
}

/** All notes that start at the same notated moment, across both staves. */
export interface ScoreEvent {
  index: number;
  /** Notated position in quarter notes from the start, repeats not expanded. */
  beat: number;
  measure: number;
  /** Indices into ScoreModel.notes. */
  notes: number[];
  /** Rolled chord: notes may spread widely in time. */
  arpeggio: boolean;
  /** True when every note of the event is a grace note. */
  grace: boolean;
}

export interface Measure {
  index: number;
  id: string;
  /** Printed measure number. */
  label: string;
  startBeat: number;
  durBeats: number;
  /** First event index at or after the start of this measure. */
  firstEvent: number;
  /** One past the last event of this measure. */
  endEvent: number;
  repeatStart: boolean;
  repeatEnd: boolean;
  /** Volta number when the measure sits inside a first/second ending. */
  ending: number | null;
}

/** A place where the music may legitimately continue somewhere else (repeats, endings). */
export interface StructuralJump {
  /** After the last event of this measure... */
  fromMeasure: number;
  /** ...playing may continue at the start of this measure. */
  toMeasure: number;
}

export interface ScoreModel {
  title: string;
  composer: string;
  notes: ScoreNote[];
  events: ScoreEvent[];
  measures: Measure[];
  jumps: StructuralJump[];
  /** Notated tempo in quarter notes per minute, when the score gives one. */
  tempoQpm: number;
  staves: number;
}

/** A played note. Times are milliseconds from the start of the recording. */
export interface PerfNote {
  t: number;
  pitch: number;
  vel: number;
  /** Duration in ms, when the release is known. */
  dur?: number;
}

/** Raw controller event (pedal). */
export interface PerfControl {
  t: number;
  controller: number;
  value: number;
}
