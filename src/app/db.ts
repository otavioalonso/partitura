// Local storage. Everything is written on the device first; the shapes mirror
// the cloud tables so that syncing is a straight copy.

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Summary } from '../core/analysis';
import type { RawEvent } from '../core/midifile';
import type { ScoreModel } from '../core/types';

/** Who or what produced a piece of derived information. */
export interface Provenance {
  by: 'you' | 'analysis' | 'model';
  /** 0..1 */
  confidence: number;
  at: number;
}

export interface ScoreRecord {
  id: string;
  title: string;
  composer: string;
  /** Where the score came from. */
  origin: 'builtin' | 'import';
  format: string;
  /** The score as a tidied MEI document. */
  data: string;
  /** Extracted model, cached so analysis does not need the engraver. */
  model: ScoreModel;
  /** Version of the extraction that built the model. */
  modelVersion?: number;
  /** For built-in pieces: which prepared version this is. */
  sourceHash?: string;
  addedAt: number;
  updatedAt: number;
}

/** Things the app noted while recording, alongside the notes. */
export interface SessionEvent {
  t: number;
  type: 'sheet-open' | 'sheet-close' | 'line' | 'metronome' | 'hint';
  scoreId?: string;
  value?: number;
}

export interface SessionRecord {
  id: string;
  startedAt: number;
  durationMs: number;
  noteCount: number;
  device: string;
  /** The recording as a standard MIDI file. Null while still being recorded. */
  midi: Uint8Array | null;
  events: SessionEvent[];
  /** False until the recording is closed and assembled. */
  complete: boolean;
  /** Version of the analysis that produced the segments, 0 when not analysed. */
  analysed: number;
  updatedAt: number;
  /** True once the recording is safely in the cloud. */
  cloud?: boolean;
}

export interface ChunkRecord {
  sessionId: string;
  seq: number;
  events: RawEvent[];
  appEvents: SessionEvent[];
}

export interface SegmentRecord {
  id: string;
  sessionId: string;
  startedAt: number;
  startMs: number;
  endMs: number;
  noteCount: number;
  kind: 'piece' | 'unknown';
  scoreId: string | null;
  provenance: Provenance;
  /** Target tempo the player set, if any. */
  targetQpm: number | null;
  tags: string[];
  comment: string;
  updatedAt: number;
}

export interface SummaryRecord {
  segmentId: string;
  scoreId: string;
  sessionId: string;
  startedAt: number;
  version: number;
  summary: Summary;
  /** Analysis version of the copy in the cloud, if any. */
  cloudVersion?: number;
}

export interface CorrectionRecord {
  id: string;
  scoreId: string;
  /** Score note index the correction is about. */
  note: number;
  kind: 'score-is-wrong' | 'intended';
  /** The pitch that should be treated as correct. */
  pitch: number;
  comment: string;
  at: number;
}

export interface AdviceRecord {
  id: string;
  scoreId: string | null;
  sessionId: string | null;
  at: number;
  text: string;
  /** The findings the advice was based on. */
  evidence: string;
  provenance: Provenance;
}

interface Schema extends DBSchema {
  scores: { key: string; value: ScoreRecord };
  sessions: { key: string; value: SessionRecord; indexes: { startedAt: number } };
  chunks: { key: [string, number]; value: ChunkRecord; indexes: { sessionId: string } };
  segments: { key: string; value: SegmentRecord; indexes: { sessionId: string; scoreId: string } };
  summaries: { key: string; value: SummaryRecord; indexes: { scoreId: string; sessionId: string } };
  corrections: { key: string; value: CorrectionRecord; indexes: { scoreId: string } };
  advice: { key: string; value: AdviceRecord; indexes: { scoreId: string } };
  settings: { key: string; value: unknown };
}

let dbPromise: Promise<IDBPDatabase<Schema>> | null = null;

/** Forget the open connection (tests switch between pretend devices). */
export function resetDbConnection(): void {
  dbPromise = null;
}

export function db(): Promise<IDBPDatabase<Schema>> {
  dbPromise ??= openDB<Schema>('partitura', 1, {
    upgrade(d) {
      d.createObjectStore('scores', { keyPath: 'id' });
      d.createObjectStore('sessions', { keyPath: 'id' }).createIndex('startedAt', 'startedAt');
      d.createObjectStore('chunks', { keyPath: ['sessionId', 'seq'] }).createIndex('sessionId', 'sessionId');
      const seg = d.createObjectStore('segments', { keyPath: 'id' });
      seg.createIndex('sessionId', 'sessionId');
      seg.createIndex('scoreId', 'scoreId');
      const sum = d.createObjectStore('summaries', { keyPath: 'segmentId' });
      sum.createIndex('scoreId', 'scoreId');
      sum.createIndex('sessionId', 'sessionId');
      d.createObjectStore('corrections', { keyPath: 'id' }).createIndex('scoreId', 'scoreId');
      d.createObjectStore('advice', { keyPath: 'id' }).createIndex('scoreId', 'scoreId');
      d.createObjectStore('settings');
    },
  });
  return dbPromise;
}

/** Device name of sessions heard through the microphone; their notes are approximate. */
export const MIC_DEVICE = 'Microphone';

export function newId(): string {
  return crypto.randomUUID();
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const v = await (await db()).get('settings', key);
  return v === undefined ? fallback : (v as T);
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await (await db()).put('settings', value, key);
}

/** Ask the browser not to clear our data when storage runs low. */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch {
    /* not available */
  }
  return false;
}
