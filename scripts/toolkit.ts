// Loads the engraving toolkit in Node for scripts and tests.
import createVerovioModule from 'verovio/wasm';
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

export async function loadScoreFile(path: string): Promise<ScoreModel> {
  const tk = await newToolkit();
  const buf = fs.readFileSync(path);
  const zipped = buf[0] === 0x50 && buf[1] === 0x4b;
  const ok = zipped
    ? tk.loadZipDataBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)
    : tk.loadData(buf.toString('utf8'));
  if (!ok) throw new Error(`Could not load ${path}`);
  // Same clean-up the app applies when a score is added.
  if (!tk.loadData(normalizeMei(tk.getMEI()))) throw new Error(`Could not reload ${path}`);
  const model = buildScoreModel(tk as never, path.split('/').pop() ?? '');
  tk.destroy?.();
  return model;
}
