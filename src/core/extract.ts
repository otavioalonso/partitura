// Builds the ScoreModel from the engraving toolkit's data: a timemap for note
// timing and the score document for structure (staves, repeats, ornaments).

import type { Measure, ScoreEvent, ScoreModel, ScoreNote, StructuralJump } from './types';

/** Bump when the model built from a score changes, so stored models are rebuilt. */
export const MODEL_VERSION = 2;

/** The part of the engraving toolkit this module needs. */
export interface ToolkitLike {
  renderToTimemap(options?: object): Array<{
    qstamp: number;
    tstamp: number;
    on?: string[];
    off?: string[];
    measureOn?: string;
    tempo?: number;
  }>;
  getMEI(options?: object): string;
  getMIDIValuesForElement(id: string): { pitch: number; time: number; duration: number };
}

interface MeiNote {
  id: string;
  staff: number;
  grace: boolean;
  measure: number;
  order: number;
}

interface MeiMeasure {
  id: string;
  label: string;
  repeatStart: boolean;
  repeatEnd: boolean;
  ending: number | null;
}

interface MeiScan {
  title: string;
  composer: string;
  measures: MeiMeasure[];
  notes: Map<string, MeiNote>;
  tieTargets: Set<string>;
  ornamented: Set<string>;
  arpeggiated: Set<string>;
  /** Elements rolled together by one arpeggio sign. */
  arpeggioGroups: string[][];
  chordMembers: Map<string, string[]>;
  staves: number;
}

const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
const ATTR = /([\w:.-]+)\s*=\s*"([^"]*)"/g;

function attrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  ATTR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR.exec(raw))) out[m[1]] = m[2];
  return out;
}

function stripRef(ref: string | undefined): string {
  return ref ? ref.replace(/^#/, '') : '';
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

/** Single pass over the score document collecting what the timemap lacks. */
export function scanMei(mei: string): MeiScan {
  const scan: MeiScan = {
    title: '',
    composer: '',
    measures: [],
    notes: new Map(),
    tieTargets: new Set(),
    ornamented: new Set(),
    arpeggiated: new Set(),
    arpeggioGroups: [],
    chordMembers: new Map(),
    staves: 1,
  };

  const title = /<title[^>]*>([^<]+)<\/title>/.exec(mei);
  if (title) scan.title = decodeEntities(title[1].trim());
  const composer =
    /<composer[^>]*>(?:\s*<persName[^>]*>)?([^<]+)</.exec(mei) ||
    /<persName[^>]*role="composer"[^>]*>([^<]+)</.exec(mei);
  if (composer) scan.composer = decodeEntities(composer[1].trim());

  let staff = 1;
  let inMeasure = -1;
  let order = 0;
  const endingStack: Array<number | null> = [];
  let currentEnding: number | null = null;
  const chordStack: Array<{ id: string; grace: boolean; staff: number | null }> = [];
  let pendingTieNote: string | null = null;
  // Notes with tie="i|m" per pitch key waiting for their continuation.
  const openTies = new Map<string, boolean>();

  TAG.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG.exec(mei))) {
    const closing = m[1] === '/';
    const name = m[2];
    const selfClosing = m[4] === '/';
    if (closing) {
      if (name === 'measure') inMeasure = -1;
      else if (name === 'ending') currentEnding = endingStack.pop() ?? null;
      else if (name === 'chord') chordStack.pop();
      continue;
    }
    switch (name) {
      case 'ending': {
        const a = attrs(m[3]);
        if (!selfClosing) endingStack.push(currentEnding);
        const n = parseInt(a.n ?? '', 10);
        currentEnding = Number.isFinite(n) ? n : 1;
        if (selfClosing) currentEnding = endingStack.length ? endingStack[endingStack.length - 1] : null;
        break;
      }
      case 'measure': {
        const a = attrs(m[3]);
        const left = a.left ?? '';
        const right = a.right ?? '';
        scan.measures.push({
          id: a['xml:id'] ?? `m${scan.measures.length}`,
          label: a.n ?? String(scan.measures.length + 1),
          repeatStart: left === 'rptstart' || left === 'rptboth' || right === 'rptboth',
          repeatEnd: right === 'rptend' || right === 'rptboth' || left === 'rptboth',
          ending: currentEnding,
        });
        // rptboth on the right means the *next* measure starts a repeat; handled below.
        if (right === 'rptboth') scan.measures[scan.measures.length - 1].repeatStart = false;
        if (left === 'rptboth') scan.measures[scan.measures.length - 1].repeatEnd = false;
        inMeasure = scan.measures.length - 1;
        if (left === 'rptboth' && inMeasure > 0) scan.measures[inMeasure - 1].repeatEnd = true;
        (scan.measures[inMeasure] as MeiMeasure & { _rptBothRight?: boolean })._rptBothRight = right === 'rptboth';
        break;
      }
      case 'staff': {
        const a = attrs(m[3]);
        const n = parseInt(a.n ?? '1', 10);
        staff = Number.isFinite(n) ? n : 1;
        if (staff > scan.staves) scan.staves = staff;
        break;
      }
      case 'chord': {
        const a = attrs(m[3]);
        if (!selfClosing) chordStack.push({ id: a['xml:id'] ?? '', grace: !!a.grace, staff: a.staff ? parseInt(a.staff, 10) : null });
        break;
      }
      case 'note': {
        if (inMeasure < 0) break;
        const a = attrs(m[3]);
        const id = a['xml:id'];
        if (!id) break;
        const chord = chordStack[chordStack.length - 1];
        // A note may be written on the other staff of the system.
        const noteStaff = a.staff ? parseInt(a.staff, 10) : chord?.staff ?? staff;
        scan.notes.set(id, {
          id,
          staff: noteStaff,
          grace: !!a.grace || !!chord?.grace,
          measure: inMeasure,
          order: order++,
        });
        if (chord?.id) {
          const list = scan.chordMembers.get(chord.id);
          if (list) list.push(id);
          else scan.chordMembers.set(chord.id, [id]);
        }
        if (a.tie === 'm' || a.tie === 't') scan.tieTargets.add(id);
        pendingTieNote = id;
        break;
      }
      case 'tie': {
        const a = attrs(m[3]);
        const end = stripRef(a.endid);
        if (end) scan.tieTargets.add(end);
        break;
      }
      case 'trill':
      case 'mordent':
      case 'turn': {
        const a = attrs(m[3]);
        const start = stripRef(a.startid);
        if (start) scan.ornamented.add(start);
        break;
      }
      case 'arpeg': {
        const a = attrs(m[3]);
        const refs = [stripRef(a.startid), ...(a.plist ?? '').split(/\s+/).map(stripRef)].filter(Boolean);
        for (const r of refs) scan.arpeggiated.add(r);
        if (refs.length) scan.arpeggioGroups.push(refs);
        break;
      }
      default:
        break;
    }
  }
  void pendingTieNote;
  void openTies;

  // A measure whose right barline is "repeat both" ends one repeat and the next one starts another.
  for (let i = 0; i < scan.measures.length; i++) {
    const mm = scan.measures[i] as MeiMeasure & { _rptBothRight?: boolean };
    if (mm._rptBothRight) {
      mm.repeatEnd = true;
      if (i + 1 < scan.measures.length) scan.measures[i + 1].repeatStart = true;
    }
    delete mm._rptBothRight;
  }
  return scan;
}

/**
 * Tidies the score document before it is stored: drops instrument labels,
 * which only take up room on a small screen, and repeated identical tempo
 * marks. Element ids are kept, so notes can be referred to across reloads.
 */
export function normalizeMei(mei: string): string {
  let out = mei
    .replace(/<labelAbbr\b[^>]*>[\s\S]*?<\/labelAbbr>/g, '')
    .replace(/<labelAbbr\b[^>]*\/>/g, '')
    .replace(/<label\b[^>]*>[\s\S]*?<\/label>/g, '')
    .replace(/<label\b[^>]*\/>/g, '')
    // Editors' warning signs about the source edition: useful to scholars, noise at the piano.
    .replace(/<dir\b[^>]*\btype="problem"[^>]*>[\s\S]*?<\/dir>/g, '');
  out = out.replace(/<measure\b[\s\S]*?<\/measure>/g, (measure) => {
    const seen = new Set<string>();
    return measure.replace(/<tempo\b[\s\S]*?<\/tempo>/g, (t) => {
      const key = t.replace(/\s+xml:id="[^"]*"/g, '').replace(/\s+/g, ' ');
      if (seen.has(key)) return '';
      seen.add(key);
      return t;
    });
  });
  return out;
}

const EPS = 1e-6;

export function buildScoreModel(tk: ToolkitLike, fallbackTitle = ''): ScoreModel {
  const scan = scanMei(tk.getMEI());
  const timemap = tk.renderToTimemap({ includeMeasures: true, includeRests: false });

  // The timemap may play repeats out. Keep only the first pass through each measure
  // and express every onset relative to the start of its measure.
  const measureIndex = new Map<string, number>();
  scan.measures.forEach((mm, i) => measureIndex.set(mm.id, i));

  const measureStartQ = new Map<number, number>();
  const measureDur = new Map<number, number>();
  const seenMeasure = new Set<number>();
  const onsets: Array<{ id: string; measure: number; rel: number }> = [];
  const seenNote = new Set<string>();

  let current = -1;
  let currentStart = 0;
  let currentIsFirstPass = false;
  let tempoQpm = 0;

  for (const entry of timemap) {
    if (entry.tempo && !tempoQpm) tempoQpm = entry.tempo;
    if (entry.measureOn !== undefined) {
      const idx = measureIndex.get(entry.measureOn);
      if (current >= 0 && currentIsFirstPass && !measureDur.has(current)) {
        measureDur.set(current, entry.qstamp - currentStart);
      }
      if (idx === undefined) {
        current = -1;
        continue;
      }
      current = idx;
      currentStart = entry.qstamp;
      currentIsFirstPass = !seenMeasure.has(idx);
      if (currentIsFirstPass) {
        seenMeasure.add(idx);
        measureStartQ.set(idx, entry.qstamp);
      }
    }
    if (!entry.on || current < 0 || !currentIsFirstPass) continue;
    for (const id of entry.on) {
      if (seenNote.has(id)) continue;
      const info = scan.notes.get(id);
      if (!info) continue; // rests or elements other than notes
      seenNote.add(id);
      // Trust the document for the measure a note belongs to; the timemap's
      // measure boundary and the note can disagree by rounding for pickups.
      const measure = info.measure;
      const start = measureStartQ.get(measure);
      const rel = start === undefined ? entry.qstamp - currentStart : entry.qstamp - start;
      onsets.push({ id, measure, rel: Math.max(0, rel) });
    }
  }
  // Duration of the last measure: last note off time, else its latest onset plus one beat.
  if (current >= 0 && currentIsFirstPass && !measureDur.has(current)) {
    const last = timemap[timemap.length - 1];
    const d = last ? last.qstamp - currentStart : 0;
    measureDur.set(current, d > EPS ? d : 4);
  }

  // Lay the measures out in notated order.
  const measures: Measure[] = [];
  let beat = 0;
  for (let i = 0; i < scan.measures.length; i++) {
    const mm = scan.measures[i];
    let dur = measureDur.get(i) ?? 0;
    if (!(dur > EPS)) {
      // Measure never reached by the timemap (or empty): borrow a neighbour's length.
      dur = measureDur.get(i - 1) ?? measureDur.get(i + 1) ?? 4;
    }
    measures.push({
      index: i,
      id: mm.id,
      label: mm.label,
      startBeat: beat,
      durBeats: dur,
      firstEvent: 0,
      endEvent: 0,
      repeatStart: mm.repeatStart,
      repeatEnd: mm.repeatEnd,
      ending: mm.ending,
    });
    beat += dur;
  }

  // The timemap spreads a rolled chord over time. For following it is one
  // event: every note of the roll starts where its first note does.
  const onsetOf = new Map<string, { id: string; measure: number; rel: number }>();
  for (const o of onsets) onsetOf.set(o.id, o);
  const rolled = new Set<string>();
  for (const group of scan.arpeggioGroups) {
    const ids = group.flatMap((ref) => scan.chordMembers.get(ref) ?? [ref]);
    const members = ids.map((id) => onsetOf.get(id)).filter((o): o is { id: string; measure: number; rel: number } => !!o);
    if (!members.length) continue;
    const first = members.reduce((a, b) => (measures[b.measure].startBeat + b.rel < measures[a.measure].startBeat + a.rel ? b : a));
    for (const o of members) {
      o.measure = first.measure;
      o.rel = first.rel;
      rolled.add(o.id);
    }
  }

  // Sort onsets by notated position, then group into events.
  onsets.sort((a, b) => {
    const da = measures[a.measure].startBeat + a.rel;
    const db = measures[b.measure].startBeat + b.rel;
    if (Math.abs(da - db) > EPS) return da - db;
    return scan.notes.get(a.id)!.order - scan.notes.get(b.id)!.order;
  });

  const notes: ScoreNote[] = [];
  const events: ScoreEvent[] = [];
  for (const o of onsets) {
    if (scan.tieTargets.has(o.id)) continue;
    const info = scan.notes.get(o.id)!;
    let pitch: number;
    try {
      pitch = tk.getMIDIValuesForElement(o.id).pitch;
    } catch {
      continue;
    }
    if (!Number.isFinite(pitch) || pitch <= 0) continue;
    const b = measures[o.measure].startBeat + o.rel;
    let ev = events[events.length - 1];
    if (!ev || Math.abs(ev.beat - b) > 1e-4 || ev.measure !== o.measure) {
      ev = { index: events.length, beat: b, measure: o.measure, notes: [], arpeggio: false, grace: true };
      events.push(ev);
    }
    // The same pitch written twice at the same instant (two voices in unison) is one key press.
    if (ev.notes.some((ni) => notes[ni].pitch === pitch && notes[ni].staff === info.staff)) continue;
    const note: ScoreNote = {
      index: notes.length,
      id: o.id,
      pitch,
      staff: info.staff,
      event: ev.index,
      measure: o.measure,
      grace: info.grace,
      ornament: scan.ornamented.has(o.id),
    };
    notes.push(note);
    ev.notes.push(note.index);
    if (!info.grace) ev.grace = false;
    if (rolled.has(o.id) || scan.arpeggiated.has(o.id)) ev.arpeggio = true;
  }
  // Arpeggio marks usually point at the chord element, not its notes.
  for (const [chordId, members] of scan.chordMembers) {
    if (!scan.arpeggiated.has(chordId)) continue;
    for (const id of members) {
      const n = notes.find((x) => x.id === id);
      if (n) events[n.event].arpeggio = true;
    }
  }
  // Ornaments attached to a chord apply to its notes.
  for (const [chordId, members] of scan.chordMembers) {
    if (!scan.ornamented.has(chordId)) continue;
    for (const id of members) {
      const n = notes.find((x) => x.id === id);
      if (n) n.ornament = true;
    }
  }

  // Event ranges per measure.
  let e = 0;
  for (const mm of measures) {
    while (e < events.length && events[e].measure < mm.index) e++;
    mm.firstEvent = e;
    let end = e;
    while (end < events.length && events[end].measure === mm.index) end++;
    mm.endEvent = end;
  }

  return {
    title: scan.title || fallbackTitle,
    composer: scan.composer,
    notes,
    events,
    measures,
    jumps: structuralJumps(measures),
    tempoQpm: tempoQpm || 100,
    staves: scan.staves,
  };
}

/** Repeats and first/second endings as places where playing may continue elsewhere. */
export function structuralJumps(measures: Measure[]): StructuralJump[] {
  const jumps: StructuralJump[] = [];
  let repeatStart = 0;
  for (let i = 0; i < measures.length; i++) {
    const mm = measures[i];
    if (mm.repeatStart) repeatStart = i;
    if (mm.repeatEnd) {
      jumps.push({ fromMeasure: i, toMeasure: repeatStart });
      // Second time round, a first ending is skipped: from the measure before the
      // first ending, continue at the first measure after this repeat sign.
      if (mm.ending !== null) {
        let firstOfEnding = i;
        while (firstOfEnding > 0 && measures[firstOfEnding - 1].ending === mm.ending) firstOfEnding--;
        if (firstOfEnding > 0 && i + 1 < measures.length) {
          jumps.push({ fromMeasure: firstOfEnding - 1, toMeasure: i + 1 });
        }
      }
      repeatStart = i + 1;
    }
  }
  return jumps;
}
