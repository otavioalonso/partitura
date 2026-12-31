// Prepares the built-in library: reads every source score, extracts its model,
// and writes one JSON file per piece plus an index into public/library. The app
// then installs pieces by downloading these, without engraving anything.
//   tsx scripts/build-library.ts
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_VERSION } from '../src/core/extract';
import { HANON_COMPOSER, HANON_COUNT, HANON_FOLDER, HANON_KEYS, hanonId, hanonMusicXml, hanonTitle } from '../src/core/hanon';
import { loadScoreData } from './toolkit';

interface CatalogEntry {
  id: string;
  title: string;
  composer: string;
  folder?: string;
  source: string;
}

export interface LibraryIndexEntry {
  id: string;
  title: string;
  composer: string;
  folder: string | null;
  order: number;
  measures: number;
  /** Changes whenever the piece's content or the extraction changes. */
  hash: string;
  /** Hanon exercise number, for pieces that can be generated in any key. */
  hanon?: number;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'public/library');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const catalog: CatalogEntry[] = JSON.parse(fs.readFileSync(path.join(root, 'library/catalog.json'), 'utf8'));
const index: LibraryIndexEntry[] = [];
let bytes = 0;

async function add(entry: Omit<LibraryIndexEntry, 'measures' | 'hash' | 'order'>, data: string | Buffer): Promise<void> {
  const { mei, model } = await loadScoreData(data, entry.id);
  model.title = entry.title;
  model.composer = entry.composer;
  if (!model.events.length) throw new Error(`${entry.id} has no notes`);
  const hash = createHash('sha256').update(mei).update(String(MODEL_VERSION)).digest('hex').slice(0, 12);
  const body = JSON.stringify({ id: entry.id, mei, model, modelVersion: MODEL_VERSION });
  fs.writeFileSync(path.join(outDir, `${entry.id}.json`), body);
  bytes += body.length;
  index.push({ ...entry, order: index.length, measures: model.measures.length, hash });
  console.log(`${entry.id.padEnd(30)} ${String(model.measures.length).padStart(4)} measures ${String(model.notes.length).padStart(5)} notes`);
}

for (const c of catalog) {
  await add({ id: c.id, title: c.title, composer: c.composer, folder: c.folder ?? null }, fs.readFileSync(path.join(root, 'library/sources', c.source)));
}
const cMajor = HANON_KEYS[0];
for (let n = 1; n <= HANON_COUNT; n++) {
  await add({ id: hanonId(n, 'C'), title: hanonTitle(n, cMajor), composer: HANON_COMPOSER, folder: HANON_FOLDER, hanon: n }, hanonMusicXml(n, cMajor));
}
fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index));
console.log(`${index.length} pieces, ${(bytes / 1048576).toFixed(1)} MB`);
