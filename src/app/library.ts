// The score library: built-in pieces, prepared ahead of time and downloaded
// on first use, plus anything the player imports. Hanon exercises can be
// generated in any major key on the device.

import { MODEL_VERSION } from '../core/extract';
import { HANON_COMPOSER, HANON_FOLDER, hanonMusicXml, hanonTitle, parseHanonId } from '../core/hanon';
import { identify, type Identification } from '../core/identify';
import type { PerfNote, ScoreModel } from '../core/types';
import { db, newId, type ScoreRecord } from './db';
import { readScore, type ScoreData } from './engrave';
import { Store } from './store';
import { noteDeleted } from './sync';

/** One built-in piece as listed in the prepared library. */
export interface CatalogEntry {
  id: string;
  title: string;
  composer: string;
  folder: string | null;
  order: number;
  measures: number;
  hash: string;
  /** Hanon exercise number, for pieces available in any key. */
  hanon?: number;
}

export const libraryVersion = new Store(0);
export const catalog = new Store<CatalogEntry[]>([]);

let catalogLoaded: () => void = () => {};
/** Resolves once the list of built-in pieces is known. */
const catalogReady = new Promise<void>((resolve) => (catalogLoaded = resolve));

function bump(): void {
  libraryVersion.set(libraryVersion.get() + 1);
}

async function applyCorrections(model: ScoreModel, scoreId: string): Promise<void> {
  for (const c of await (await db()).getAllFromIndex('corrections', 'scoreId', scoreId)) {
    if (c.kind === 'score-is-wrong' && model.notes[c.note]) model.notes[c.note].pitch = c.pitch;
  }
}

/** Analysis made against a model that has since changed is out of date. */
async function markSessionsStale(): Promise<void> {
  const d = await db();
  for (const s of await d.getAll('sessions')) if (s.analysed) await d.put('sessions', { ...s, analysed: 0 });
}

/**
 * Makes sure the built-in pieces are in the local library, downloading the
 * ones that are missing or have changed. Works from what is already stored
 * when there is no connection.
 */
export async function installBuiltins(): Promise<void> {
  const d = await db();
  let entries: CatalogEntry[];
  try {
    const res = await fetch('./library/index.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    entries = await res.json();
    localStorage.setItem('partitura.catalog', JSON.stringify(entries));
  } catch {
    entries = JSON.parse(localStorage.getItem('partitura.catalog') ?? '[]');
  }
  catalog.set(entries);
  catalogLoaded();
  let changed = false;
  for (const e of entries) {
    try {
      if ((await installEntry(e)) === 'replaced') changed = true;
    } catch (err) {
      console.error(`Could not install "${e.title}"`, err);
    }
  }
  // Built-in pieces that have left the catalogue go, unless there are recordings of them.
  if (entries.length) {
    const known = new Set(entries.map((e) => e.id));
    for (const rec of await d.getAll('scores')) {
      if (rec.origin !== 'builtin' || known.has(rec.id) || parseHanonId(rec.id)) continue;
      if ((await d.countFromIndex('segments', 'scoreId', rec.id)) > 0) continue;
      await d.delete('scores', rec.id);
      bump();
    }
  }
  if (changed) await markSessionsStale();
}

/** Downloads one built-in piece unless the stored copy is current. */
async function installEntry(e: CatalogEntry): Promise<'current' | 'added' | 'replaced'> {
  const d = await db();
  const existing = await d.get('scores', e.id);
  if (existing && existing.sourceHash === e.hash) return 'current';
  const res = await fetch(`./library/${e.id}.json`);
  if (!res.ok) throw new Error(`Could not download "${e.title}" (${res.status}).`);
  const body: { mei: string; model: ScoreModel; modelVersion: number } = await res.json();
  await applyCorrections(body.model, e.id);
  await d.put('scores', {
    id: e.id,
    title: e.title,
    composer: e.composer,
    origin: 'builtin',
    format: 'mei',
    data: body.mei,
    model: body.model,
    modelVersion: body.modelVersion,
    sourceHash: e.hash,
    addedAt: existing?.addedAt ?? Date.now(),
    updatedAt: Date.now(),
  });
  bump();
  return existing ? 'replaced' : 'added';
}

export async function listScores(): Promise<ScoreRecord[]> {
  const all = await (await db()).getAll('scores');
  return all.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
}

export async function getScore(id: string): Promise<ScoreRecord | undefined> {
  return (await db()).get('scores', id);
}

/**
 * The score to open for an id. Hanon exercises in other keys are generated
 * the first time they are asked for.
 */
export async function openScore(id: string): Promise<ScoreRecord | undefined> {
  const existing = await getScore(id);
  if (existing) return existing;
  // A built-in piece that has not finished downloading yet.
  await catalogReady;
  const entry = catalog.get().find((c) => c.id === id);
  if (entry) {
    await installEntry(entry);
    return getScore(id);
  }
  const hanon = parseHanonId(id);
  if (!hanon) return undefined;
  const title = hanonTitle(hanon.n, hanon.key);
  const { mei, model } = await readScore(id, hanonMusicXml(hanon.n, hanon.key), title);
  model.title = title;
  model.composer = HANON_COMPOSER;
  const record: ScoreRecord = {
    id,
    title,
    composer: HANON_COMPOSER,
    origin: 'builtin',
    format: 'mei',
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

/** Folder a score is shown in, if any. */
export function folderOf(score: ScoreRecord): string | null {
  if (parseHanonId(score.id)) return HANON_FOLDER;
  return catalog.get().find((c) => c.id === score.id)?.folder ?? null;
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
 * Rebuilds score models made by an older version of the extraction (imported
 * scores, and Hanon exercises generated on the device), keeping the player's
 * corrections. Returns how many were rebuilt.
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
      await applyCorrections(model, rec.id);
      await d.put('scores', { ...rec, data: mei, model, modelVersion: MODEL_VERSION, updatedAt: Date.now() });
      rebuilt++;
    } catch (err) {
      console.error(`Could not rebuild "${rec.title}"`, err);
    }
  }
  if (rebuilt) {
    await markSessionsStale();
    bump();
  }
  return rebuilt;
}
