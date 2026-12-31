// Browser side of the engraving toolkit: loads a score, extracts the model the
// follower uses, and cuts the engraving into single lines of music that the
// sheet view can show a few at a time.

import { buildScoreModel, normalizeMei } from '../core/extract';
import type { ScoreModel } from '../core/types';

type Toolkit = import('verovio/esm').VerovioToolkit;

let toolkitPromise: Promise<Toolkit> | null = null;

async function toolkit(): Promise<Toolkit> {
  toolkitPromise ??= (async () => {
    const [{ default: createVerovioModule }, { VerovioToolkit }] = await Promise.all([import('verovio/wasm'), import('verovio/esm')]);
    const mod = await createVerovioModule();
    return new VerovioToolkit(mod);
  })();
  return toolkitPromise;
}

export type ScoreData = string | ArrayBuffer;

function isZip(data: ScoreData): data is ArrayBuffer {
  if (typeof data === 'string') return false;
  const b = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  return b[0] === 0x50 && b[1] === 0x4b;
}

let loadedKey: string | null = null;

async function ensureLoaded(key: string, mei: string): Promise<Toolkit> {
  const tk = await toolkit();
  if (loadedKey === key) return tk;
  tk.setOptions({ xmlIdSeed: 1, header: 'none', footer: 'none' });
  if (!tk.loadData(mei)) {
    loadedKey = null;
    throw new Error('This score could not be opened.');
  }
  loadedKey = key;
  return tk;
}

/**
 * Reads a score file (MusicXML, zipped MusicXML or MEI). Returns the tidied
 * score document to store, and the model used for following and analysis.
 */
export async function readScore(key: string, data: ScoreData, fallbackTitle: string): Promise<{ mei: string; model: ScoreModel }> {
  const tk = await toolkit();
  loadedKey = null;
  tk.setOptions({ xmlIdSeed: 1, header: 'none', footer: 'none' });
  const ok = isZip(data) ? tk.loadZipDataBuffer(data) : tk.loadData(typeof data === 'string' ? data : new TextDecoder().decode(data));
  if (!ok) throw new Error('This file could not be read as sheet music.');
  const mei = normalizeMei(tk.getMEI());
  const tk2 = await ensureLoaded(key, mei);
  return { mei, model: buildScoreModel(tk2 as never, fallbackTitle) };
}

export interface EngravedLine {
  index: number;
  /** Inclusive measure index range. */
  firstMeasure: number;
  lastMeasure: number;
  /** Markup of one system as a standalone <svg>. */
  html: string;
  width: number;
  height: number;
}

export interface Engraving {
  lines: EngravedLine[];
  /** Height most lines fit in, in CSS pixels (taller ones are scaled down). */
  lineHeight: number;
  width: number;
  /** For each measure index, the line it is on. */
  lineOfMeasure: Int32Array;
}

const DEFS_ID = 'engraving-glyphs';

function glyphStore(): SVGDefsElement {
  let svg = document.getElementById(DEFS_ID) as SVGSVGElement | null;
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = DEFS_ID;
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    svg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'defs'));
    document.body.appendChild(svg);
  }
  return svg.querySelector('defs')!;
}

let fontInstalled = false;

/**
 * Lays the loaded score out for a display `widthPx` wide at the given note
 * size (percent), and returns it cut into lines.
 */
export async function engrave(key: string, mei: string, model: ScoreModel, widthPx: number, scale: number): Promise<Engraving> {
  const tk = await ensureLoaded(key, mei);
  const margin = 40;
  tk.setOptions({
    pageWidth: Math.max(600, Math.round((widthPx * 100) / scale)),
    pageHeight: 60000,
    pageMarginLeft: margin,
    pageMarginRight: margin,
    pageMarginTop: margin,
    pageMarginBottom: margin,
    scale,
    breaks: 'auto',
    adjustPageHeight: true,
    header: 'none',
    footer: 'none',
    xmlIdSeed: 1,
    svgViewBox: false,
    minLastJustification: 0.5,
  });
  tk.redoLayout();

  const measureIndex = new Map<string, number>();
  model.measures.forEach((m) => measureIndex.set(m.id, m.index));

  const stage = document.createElement('div');
  stage.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none';
  document.body.appendChild(stage);
  const defs = glyphStore();
  const known = new Set<string>();
  defs.querySelectorAll('[id]').forEach((el) => known.add(el.id));

  interface Raw { el: SVGGElement; box: DOMRect; first: number; last: number }
  const raw: Raw[] = [];
  const pxPerUnit = scale / 1000;
  const pages = tk.getPageCount();
  for (let page = 1; page <= pages; page++) {
    const holder = document.createElement('div');
    holder.innerHTML = tk.renderToSVG(page);
    stage.appendChild(holder);
    const svg = holder.querySelector('svg');
    if (!svg) continue;
    // The music font for dynamics is the same on every page: keep one copy.
    svg.querySelectorAll('style').forEach((st) => {
      if (st.textContent?.includes('@font-face')) {
        if (!fontInstalled) {
          document.head.appendChild(st.cloneNode(true));
          fontInstalled = true;
        }
      }
      st.remove();
    });
    svg.querySelectorAll('defs > *').forEach((g) => {
      if (g.id && !known.has(g.id)) {
        known.add(g.id);
        defs.appendChild(g.cloneNode(true));
      }
    });
    // Layout helpers that are not part of the music.
    svg.querySelectorAll('.placeholder, g.label, g.labelAbbr').forEach((n) => n.remove());
    svg.querySelectorAll<SVGGElement>('g.system').forEach((system) => {
      let first = Infinity;
      let last = -1;
      system.querySelectorAll('g.measure').forEach((m) => {
        const idx = measureIndex.get(m.id);
        if (idx === undefined) return;
        if (idx < first) first = idx;
        if (idx > last) last = idx;
      });
      if (last < 0) return;
      // Height follows the staves and what sits close to them. Marks the
      // engraver pushed far away (a stray hairpin, a high ending bracket) are
      // still drawn but do not make every line of the display taller.
      let full = system.getBBox();
      let top = Infinity;
      let bottom = -Infinity;
      let right = -Infinity;
      system.querySelectorAll<SVGGElement>('g.staff').forEach((st) => {
        const b = st.getBBox();
        if (b.height === 0) return;
        if (b.y < top) top = b.y;
        if (b.y + b.height > bottom) bottom = b.y + b.height;
        if (b.x + b.width > right) right = b.x + b.width;
      });
      if (top === Infinity) {
        top = full.y;
        bottom = full.y + full.height;
        right = full.x + full.width;
      }
      // Words that run past the end of the line (a long instruction over a short
      // line) are shrunk to fit, so they do not make every line of music smaller.
      system.querySelectorAll<SVGGElement>('g.dir, g.tempo, g.harm, g.reh').forEach((words) => {
        const b = words.getBBox();
        if (b.width === 0 || b.x + b.width <= right + 40) return;
        const k = Math.max(0.45, (right - b.x) / b.width);
        const ox = b.x;
        const oy = b.y + b.height;
        words.setAttribute('transform', `translate(${ox} ${oy}) scale(${k.toFixed(3)}) translate(${-ox} ${-oy})`);
      });
      full = system.getBBox();
      // The line is as wide as its staves; anything still sticking out is cut off at the edge.
      full = new DOMRect(full.x, full.y, Math.min(full.x + full.width, right + 40) - full.x, full.height);
      const y0 = Math.max(full.y, top - 560);
      const y1 = Math.min(full.y + full.height, bottom + 380);
      raw.push({ el: system, box: new DOMRect(full.x, y0, full.width, y1 - y0), first, last });
    });
  }

  let x0 = Infinity;
  let x1 = -Infinity;
  for (const r of raw) {
    if (r.box.x < x0) x0 = r.box.x;
    if (r.box.x + r.box.width > x1) x1 = r.box.x + r.box.width;
  }
  const padX = 60;
  const padY = 60;
  const lines: EngravedLine[] = [];
  const lineOfMeasure = new Int32Array(model.measures.length).fill(-1);
  let maxHeight = 0;
  const viewWidth = x1 - x0 + 2 * padX;
  for (const r of raw) {
    const h = r.box.height + 2 * padY;
    const width = viewWidth * pxPerUnit;
    const height = h * pxPerUnit;
    const html =
      `<svg xmlns="http://www.w3.org/2000/svg" class="sheet-line" viewBox="${x0 - padX} ${r.box.y - padY} ${viewWidth} ${h}" ` +
      `width="${width.toFixed(1)}" height="${height.toFixed(1)}" preserveAspectRatio="xMinYMid meet">${r.el.outerHTML}</svg>`;
    for (let m = r.first; m <= r.last; m++) lineOfMeasure[m] = lines.length;
    lines.push({ index: lines.length, firstMeasure: r.first, lastMeasure: r.last, html, width, height });
    if (height > maxHeight) maxHeight = height;
  }
  // Measures the engraving did not report inherit the line before them.
  for (let m = 0, lastLine = 0; m < lineOfMeasure.length; m++) {
    if (lineOfMeasure[m] < 0) lineOfMeasure[m] = lastLine;
    else lastLine = lineOfMeasure[m];
  }
  stage.remove();
  const heights = lines.map((l) => l.height).sort((a, b) => a - b);
  const lineHeight = heights.length ? heights[Math.min(heights.length - 1, Math.floor(heights.length * 0.8))] : maxHeight;
  return { lines, lineHeight, width: viewWidth * pxPerUnit, lineOfMeasure };
}
