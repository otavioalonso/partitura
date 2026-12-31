// Loads the engraving toolkit in Node for scripts and tests.
// The build with Humdrum support, so scripts can also read **kern sources.
import createVerovioModule from 'verovio/wasm-hum';
import { VerovioToolkit } from 'verovio/esm';
import fs from 'node:fs';
import { buildScoreModel, normalizeMei } from '../src/core/extract';
import type { ScoreModel } from '../src/core/types';

let modulePromise: Promise<unknown> | null = null;

export async function newToolkit(): Promise<VerovioToolkit> {
  modulePromise ??= createVerovioModule();
  const tk = new VerovioToolkit((await modulePromise) as never);
  tk.setOptions({ xmlIdSeed: 1, footer: 'none', header: 'none' });
  return tk;
}

/** Reads a score from text or bytes: the tidied document the app stores, and its model. */
export async function loadScoreData(data: string | Buffer, name = ''): Promise<{ mei: string; model: ScoreModel }> {
  const tk = await newToolkit();
  const zipped = typeof data !== 'string' && data[0] === 0x50 && data[1] === 0x4b;
  const ok = zipped
    ? tk.loadZipDataBuffer((data as Buffer).buffer.slice((data as Buffer).byteOffset, (data as Buffer).byteOffset + (data as Buffer).byteLength) as ArrayBuffer)
    : tk.loadData(typeof data === 'string' ? data : data.toString('utf8'));
  if (!ok) throw new Error(`Could not load ${name || 'score'}`);
  // Same clean-up the app applies when a score is added.
  const mei = normalizeMei(tk.getMEI());
  if (!tk.loadData(mei)) throw new Error(`Could not reload ${name || 'score'}`);
  const model = buildScoreModel(tk as never, name.split('/').pop() ?? '');
  tk.destroy?.();
  return { mei, model };
}

export async function loadScoreFile(path: string): Promise<ScoreModel> {
  return (await loadScoreData(fs.readFileSync(path), path)).model;
}
