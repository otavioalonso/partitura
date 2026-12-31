// Hanon, The Virtuoso Pianist, Part I (exercises 1 to 20), generated in any
// major key. Each exercise is stored as scale steps from the tonic, the same in
// both hands an octave apart, so moving it to another key is exact.

import data from './hanon-part1.json';

interface Exercise {
  n: number;
  /** Sixteenth notes as scale steps above the starting tonic. */
  steps: number[];
  /** Notes of the closing chord, per hand. */
  rhEnd: number[];
  lhEnd: number[];
  /** Fingering per sixteenth, '0' where the edition gives none. */
  rhF: string;
  lhF: string;
}

const EXERCISES = data as Exercise[];

export const HANON_FOLDER = 'Hanon: The Virtuoso Pianist, Part I';
export const HANON_COMPOSER = 'Charles-Louis Hanon';
export const HANON_COUNT = EXERCISES.length;

export interface HanonKey {
  /** Used in score ids. */
  id: string;
  name: string;
  /** Sharps (positive) or flats (negative) in the key signature. */
  fifths: number;
  /** Letter of the tonic, 0 = C … 6 = B. */
  letter: number;
  /** Octave of the right hand's starting tonic. */
  octave: number;
}

/** The twelve major keys, in the order of the circle of fifths. */
export const HANON_KEYS: HanonKey[] = [
  { id: 'C', name: 'C major', fifths: 0, letter: 0, octave: 3 },
  { id: 'G', name: 'G major', fifths: 1, letter: 4, octave: 2 },
  { id: 'D', name: 'D major', fifths: 2, letter: 1, octave: 3 },
  { id: 'A', name: 'A major', fifths: 3, letter: 5, octave: 2 },
  { id: 'E', name: 'E major', fifths: 4, letter: 2, octave: 3 },
  { id: 'B', name: 'B major', fifths: 5, letter: 6, octave: 2 },
  { id: 'Fs', name: 'F♯ major', fifths: 6, letter: 3, octave: 3 },
  { id: 'Db', name: 'D♭ major', fifths: -5, letter: 1, octave: 3 },
  { id: 'Ab', name: 'A♭ major', fifths: -4, letter: 5, octave: 2 },
  { id: 'Eb', name: 'E♭ major', fifths: -3, letter: 2, octave: 3 },
  { id: 'Bb', name: 'B♭ major', fifths: -2, letter: 6, octave: 2 },
  { id: 'F', name: 'F major', fifths: -1, letter: 3, octave: 3 },
];

const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const SEMITONES = [0, 2, 4, 5, 7, 9, 11];
const SHARP_ORDER = [3, 0, 4, 1, 5, 2, 6]; // F C G D A E B
const FLAT_ORDER = [6, 2, 5, 1, 4, 0, 3]; // B E A D G C F

export function hanonId(n: number, key: string): string {
  const base = `hanon-${String(n).padStart(2, '0')}`;
  return key === 'C' ? base : `${base}@${key}`;
}

/** Reads an id made by hanonId. */
export function parseHanonId(id: string): { n: number; key: HanonKey } | null {
  const m = /^hanon-(\d\d)(?:@(\w+))?$/.exec(id);
  if (!m) return null;
  const key = HANON_KEYS.find((k) => k.id === (m[2] ?? 'C'));
  const n = Number(m[1]);
  return key && n >= 1 && n <= HANON_COUNT ? { n, key } : null;
}

export function hanonTitle(n: number, key: HanonKey): string {
  return key.id === 'C' ? `Hanon: Exercise ${n}` : `Hanon: Exercise ${n} in ${key.name}`;
}

interface Pitch {
  letter: number;
  octave: number;
  alter: number;
  midi: number;
}

function pitchOf(key: HanonKey, step: number, octaveShift: number): Pitch {
  const diatonic = 7 * (key.octave + octaveShift) + key.letter + step;
  const letter = ((diatonic % 7) + 7) % 7;
  const octave = Math.floor(diatonic / 7);
  let alter = 0;
  if (key.fifths > 0 && SHARP_ORDER.slice(0, key.fifths).includes(letter)) alter = 1;
  if (key.fifths < 0 && FLAT_ORDER.slice(0, -key.fifths).includes(letter)) alter = -1;
  return { letter, octave, alter, midi: 12 * (octave + 1) + SEMITONES[letter] + alter };
}

/** The pitches of an exercise as MIDI numbers: sixteenths, then the closing chord. */
export function hanonPitches(n: number, key: HanonKey): { rh: number[]; lh: number[]; rhEnd: number[]; lhEnd: number[] } {
  const ex = EXERCISES[n - 1];
  return {
    rh: ex.steps.map((s) => pitchOf(key, s, 0).midi),
    lh: ex.steps.map((s) => pitchOf(key, s, -1).midi),
    rhEnd: ex.rhEnd.map((s) => pitchOf(key, s, 0).midi),
    lhEnd: ex.lhEnd.map((s) => pitchOf(key, s, -1).midi),
  };
}

function noteXml(p: Pitch, opts: { duration: number; type: string; staff: number; voice: number; chord?: boolean; beams?: string[]; finger?: string }): string {
  const beams = (opts.beams ?? []).map((b, i) => `<beam number="${i + 1}">${b}</beam>`).join('');
  const fingering = opts.finger && opts.finger !== '0' ? `<notations><technical><fingering>${opts.finger}</fingering></technical></notations>` : '';
  return (
    `<note>${opts.chord ? '<chord/>' : ''}<pitch><step>${LETTERS[p.letter]}</step>${p.alter ? `<alter>${p.alter}</alter>` : ''}<octave>${p.octave}</octave></pitch>` +
    `<duration>${opts.duration}</duration><voice>${opts.voice}</voice><type>${opts.type}</type><staff>${opts.staff}</staff>${beams}${fingering}</note>`
  );
}

/** Bass or treble clef for a staff in one measure, changing only when the notes have clearly moved. */
function clefFor(mean: number, current: 'G' | 'F'): 'G' | 'F' {
  if (current === 'F' && mean >= 61) return 'G';
  if (current === 'G' && mean <= 55) return 'F';
  return current;
}

function clefXml(staff: number, clef: 'G' | 'F'): string {
  return `<clef number="${staff}"><sign>${clef}</sign><line>${clef === 'G' ? 2 : 4}</line></clef>`;
}

/** The exercise as a MusicXML document for the given key. */
export function hanonMusicXml(n: number, key: HanonKey): string {
  const ex = EXERCISES[n - 1];
  if (!ex) throw new Error(`There is no Hanon exercise ${n}.`);
  const measures = ex.steps.length / 8;
  const out: string[] = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<score-partwise version="3.1">');
  out.push(`<work><work-title>${hanonTitle(n, key)}</work-title></work>`);
  out.push(`<identification><creator type="composer">${HANON_COMPOSER}</creator></identification>`);
  out.push('<part-list><score-part id="P1"><part-name></part-name></score-part></part-list>');
  out.push('<part id="P1">');
  const clefs: ['G' | 'F', 'G' | 'F'] = ['F', 'F'];
  for (let m = 0; m <= measures; m++) {
    const last = m === measures;
    const steps = last ? [] : ex.steps.slice(m * 8, m * 8 + 8);
    const rh = last ? ex.rhEnd.map((s) => pitchOf(key, s, 0)) : steps.map((s) => pitchOf(key, s, 0));
    const lh = last ? ex.lhEnd.map((s) => pitchOf(key, s, -1)) : steps.map((s) => pitchOf(key, s, -1));
    const mean = (ps: Pitch[]) => ps.reduce((a, p) => a + p.midi, 0) / ps.length;
    const want: ['G' | 'F', 'G' | 'F'] = [clefFor(mean(rh), clefs[0]), clefFor(mean(lh), clefs[1])];

    out.push(`<measure number="${m + 1}">`);
    if (m === 0) {
      // The right hand starts low, so its staff opens in the clef that suits it.
      want[0] = mean(rh) >= 58 ? 'G' : 'F';
      want[1] = mean(lh) >= 58 ? 'G' : 'F';
      out.push(
        `<attributes><divisions>4</divisions><key><fifths>${key.fifths}</fifths><mode>major</mode></key>` +
          `<time><beats>2</beats><beat-type>4</beat-type></time><staves>2</staves>${clefXml(1, want[0])}${clefXml(2, want[1])}</attributes>`,
      );
      out.push('<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>');
      out.push('<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>60</per-minute></metronome></direction-type><staff>1</staff><sound tempo="60"/></direction>');
    } else if (want[0] !== clefs[0] || want[1] !== clefs[1]) {
      out.push(`<attributes>${want[0] !== clefs[0] ? clefXml(1, want[0]) : ''}${want[1] !== clefs[1] ? clefXml(2, want[1]) : ''}</attributes>`);
    }
    clefs[0] = want[0];
    clefs[1] = want[1];

    const hand = (ps: Pitch[], staff: number, voice: number, fingers: string) => {
      if (last) {
        ps.forEach((p, i) => out.push(noteXml(p, { duration: 8, type: 'half', staff, voice, chord: i > 0 })));
        return;
      }
      ps.forEach((p, i) => {
        const pos = i % 4;
        const beam = pos === 0 ? 'begin' : pos === 3 ? 'end' : 'continue';
        out.push(noteXml(p, { duration: 1, type: '16th', staff, voice, beams: [beam, beam], finger: fingers[m * 8 + i] }));
      });
    };
    hand(rh, 1, 1, ex.rhF);
    out.push('<backup><duration>8</duration></backup>');
    hand(lh, 2, 5, ex.lhF);
    if (m === measures - 1) out.push('<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>');
    if (last) out.push('<barline location="right"><bar-style>light-heavy</bar-style></barline>');
    out.push('</measure>');
  }
  out.push('</part></score-partwise>');
  return out.join('\n');
}
