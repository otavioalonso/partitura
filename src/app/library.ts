// The score library: built-in pieces plus anything the player imports.

import { MODEL_VERSION } from '../core/extract';
import { identify, type Identification } from '../core/identify';
import type { PerfNote, ScoreModel } from '../core/types';
import { db, newId, type ScoreRecord } from './db';
import { readScore, type ScoreData } from './engrave';
import { Store } from './store';
import { noteDeleted } from './sync';

const BUILTIN: Array<{ id: string; file: string; title: string; composer: string }> = [
  { id: 'builtin-clementi-op36-1', file: 'clementi-sonatina-op36-no1-i.musicxml', title: 'Sonatina in C, Op. 36 No. 1 (first movement)', composer: 'Muzio Clementi' },
  { id: 'builtin-bach-bwv846', file: 'bach-prelude-c-bwv846.musicxml', title: 'Prelude in C major, BWV 846', composer: 'Johann Sebastian Bach' },
  { id: 'builtin-schumann-op68-8', file: 'schumann-wild-horseman-op68-no8.mxl', title: 'The Wild Horseman, Op. 68 No. 8', composer: 'Robert Schumann' },
  { id: 'builtin-joplin-entertainer', file: 'joplin-the-entertainer.musicxml', title: 'The Entertainer', composer: 'Scott Joplin' },
];

export const libraryVersion = new Store(0);

function bump(): void {
  libraryVersion.set(libraryVersion.get() + 1);
}

async function fetchData(file: string): Promise<ScoreData> {
  const res = await fetch(`./scores/${file}`);
  if (!res.ok) throw new Error(`Could not load ${file}`);
  return file.endsWith('.mxl') ? res.arrayBuffer() : res.text();
}

/** Makes sure the built-in pieces are in the local library. */
export async function installBuiltins(onProgress?: (done: number, total: number) => void): Promise<void> {
  const d = await db();
  let done = 0;
  for (const b of BUILTIN) {
    const existing = await d.get('scores', b.id);
    if (!existing) {
      const { mei, model } = await readScore(b.id, await fetchData(b.file), b.title);
      model.title = b.title;
      model.composer = b.composer;
      await d.put('scores', {
        id: b.id,
        title: b.title,
        composer: b.composer,
        origin: 'builtin',
        format: b.file.split('.').pop()!,
        data: mei,
        model,
        modelVersion: MODEL_VERSION,
        addedAt: Date.now(),
        updatedAt: Date.now(),
      });
      bump();
    }
    onProgress?.(++done, BUILTIN.length);
  }
}

export async function listScores(): Promise<ScoreRecord[]> {
  const all = await (await db()).getAll('scores');
  return all.sort((a, b) => a.title.localeCompare(b.title));
}

export async function getScore(id: string): Promise<ScoreRecord | undefined> {
  return (await db()).get('scores', id);
}

/** Adds a score file the player picked. Accepts MusicXML (plain or zipped) and MEI. */
export async function importScore(file: File): Promise<ScoreRecord> {
  const name = file.name.replace(/\.[^.]+$/, '');
  const ext = (file.name.split('.').pop() ?? '').toLowerCase();
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  const zipped = head[0] === 0x50 && head[1] === 0x4b;
  if (head[0] === 0x4d && head[1] === 0x54 && head[2] === 0x68 && head[3] === 0x64) {
    throw new Error('That is a MIDI file. Scores need to be MusicXML (.musicxml, .xml, .mxl) or MEI files.');
  }
  if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
    throw new Error('PDF scores cannot be read on the device yet. Use a MusicXML (.musicxml, .xml, .mxl) or MEI file.');
  }
  const data: ScoreData = zipped ? buf : new TextDecoder().decode(buf);
  const id = newId();
  const { mei, model } = await readScore(id, data, name);
  if (!model.events.length) throw new Error('No notes were found in that file.');
  const record: ScoreRecord = {
    id,
    title: model.title || name,
    composer: model.composer,
    origin: 'import',
    format: ext,
    data: mei,
    model,
    modelVersion: MODEL_VERSION,
    addedAt: Date.now(),
    updatedAt: Date.now(),
  };
  await (await db()).put('scores', record);
  bump();
  return record;
}

export async function renameScore(id: string, title: string, composer: string): Promise<void> {
  const d = await db();
  const rec = await d.get('scores', id);
  if (!rec) return;
  rec.title = title;
  rec.composer = composer;
  rec.model.title = title;
  rec.model.composer = composer;
  rec.updatedAt = Date.now();
  await d.put('scores', rec);
  bump();
}

export async function deleteScore(id: string): Promise<void> {
  await (await db()).delete('scores', id);
  await noteDeleted('scores', id);
  bump();
}

/** Which library piece is this stretch of playing? */
export async function identifyInLibrary(notes: PerfNote[], openId: string | null): Promise<Identification> {
  const scores = await listScores();
  return identify(notes, scores.map((s) => ({ id: s.id, score: s.model as ScoreModel })), openId);
}

/**
 * The player says the score is wrong at a note: treat `pitch` as the right
 * note from now on. The correction is recorded so it can be reviewed.
 */
export async function correctScoreNote(scoreId: string, note: number, pitch: number, comment = ''): Promise<void> {
  const d = await db();
  const rec = await d.get('scores', scoreId);
  if (!rec || !rec.model.notes[note]) return;
  rec.model.notes[note].pitch = pitch;
  rec.updatedAt = Date.now();
  await d.put('scores', rec);
  await d.put('corrections', { id: newId(), scoreId, note, kind: 'score-is-wrong', pitch, comment, at: Date.now() });
  bump();
}

/**
 * Rebuilds score models made by an older version of the extraction, keeping
 * the player's corrections. Returns how many were rebuilt.
 */
export async function upgradeModels(): Promise<number> {
  const d = await db();
  let rebuilt = 0;
  for (const rec of await d.getAll('scores')) {
    if (rec.modelVersion === MODEL_VERSION) continue;
    try {
      const { mei, model } = await readScore(rec.id, rec.data, rec.title);
      model.title = rec.title;
      model.composer = rec.composer;
      for (const c of await d.getAllFromIndex('corrections', 'scoreId', rec.id)) {
        if (c.kind === 'score-is-wrong' && model.notes[c.note]) model.notes[c.note].pitch = c.pitch;
      }
      await d.put('scores', { ...rec, data: mei, model, modelVersion: MODEL_VERSION, updatedAt: Date.now() });
      rebuilt++;
    } catch (err) {
      console.error(`Could not rebuild "${rec.title}"`, err);
    }
  }
  if (rebuilt) {
    // Analysis made against the old models is out of date.
    for (const s of await d.getAll('sessions')) if (s.analysed) await d.put('sessions', { ...s, analysed: 0 });
    bump();
  }
  return rebuilt;
}
