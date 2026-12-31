// After a recording is closed: cut it into stretches, work out which piece
// each stretch is, and analyse it. Everything produced here can be rebuilt
// from the recording, so it is safe to throw away and run again.

import { ANALYSIS_VERSION, analyze } from '../core/analysis';
import { identify, splitStretches } from '../core/identify';
import { readMidi } from '../core/midifile';
import type { PerfNote } from '../core/types';
import { MIC_PARAMS } from '../core/follower';
import { db, MIC_DEVICE, type SegmentRecord, type SessionRecord } from './db';
import { listScores } from './library';
import { Store } from './store';

/** Bumped whenever stored analysis changes, so open screens refresh. */
export const dataVersion = new Store(0);

export function touchData(): void {
  dataVersion.set(dataVersion.get() + 1);
}

function sheetAt(session: SessionRecord, t: number): string | null {
  let open: string | null = null;
  for (const e of session.events) {
    if (e.t > t) break;
    if (e.type === 'sheet-open') open = e.scoreId ?? null;
    else if (e.type === 'sheet-close') open = null;
  }
  return open;
}

export async function analyseSession(sessionId: string): Promise<void> {
  const d = await db();
  const session = await d.get('sessions', sessionId);
  if (!session || !session.midi) return;
  const recording = readMidi(session.midi);
  const scores = await listScores();
  const candidates = scores.map((s) => ({ id: s.id, score: s.model }));
  // Notes heard through the microphone are judged more leniently.
  const params = session.device === MIC_DEVICE ? MIC_PARAMS : {};

  // Stretches end at long silences and when the player opens another sheet.
  const cuts = session.events.filter((e) => e.type === 'sheet-open' && e.t > 0).map((e) => e.t);
  const stretches: Array<{ notes: PerfNote[]; startT: number; endT: number }> = [];
  for (const st of splitStretches(recording.notes)) {
    let from = st.from;
    for (let i = st.from + 1; i <= st.to; i++) {
      const boundary = i === st.to || cuts.some((c) => recording.notes[i - 1].t < c && recording.notes[i].t >= c);
      if (!boundary) continue;
      if (i - from >= 12) {
        const notes = recording.notes.slice(from, i);
        stretches.push({ notes, startT: notes[0].t, endT: notes[notes.length - 1].t });
      }
      from = i;
    }
  }

  // Keep decisions the player made by hand.
  const old = await d.getAllFromIndex('segments', 'sessionId', sessionId);
  const manual = old.filter((s) => s.provenance.by === 'you');
  const tx = d.transaction(['segments', 'summaries'], 'readwrite');
  for (const s of old) {
    await tx.objectStore('segments').delete(s.id);
    await tx.objectStore('summaries').delete(s.id);
  }
  await tx.done;

  // Work out what each stretch is, then join neighbours that are the same piece,
  // so a pause to think does not split one piece into several reports.
  interface Labelled { notes: PerfNote[]; startT: number; endT: number; scoreId: string | null; confidence: number; kept: SegmentRecord | undefined }
  const labelled: Labelled[] = [];
  for (const st of stretches) {
    const mid = (st.startT + st.endT) / 2;
    const kept = manual.find((m) => mid >= m.startMs && mid <= m.endMs);
    const open = sheetAt(session, st.startT + 1) ?? sheetAt(session, mid);
    const found = kept ? null : identify(st.notes, candidates, open, params);
    const scoreId = kept ? kept.scoreId : found!.id;
    const prev = labelled[labelled.length - 1];
    if (prev && prev.scoreId === scoreId && prev.kept === kept && st.startT - prev.endT < 5 * 60 * 1000) {
      prev.notes = prev.notes.concat(st.notes);
      prev.endT = st.endT;
      prev.confidence = Math.max(prev.confidence, found?.confidence ?? 1);
    } else labelled.push({ ...st, scoreId, confidence: found?.confidence ?? 1, kept });
    await new Promise((r) => setTimeout(r, 0));
  }

  for (const st of labelled) {
    const kept = st.kept;
    const scoreId = st.scoreId;
    const provenance: SegmentRecord['provenance'] = kept ? kept.provenance : { by: 'analysis', confidence: st.confidence, at: Date.now() };
    const segment: SegmentRecord = {
      // The same stretch gets the same id on every device and every re-analysis.
      id: kept?.id ?? `${sessionId}-${Math.round(st.startT)}`,
      sessionId,
      startedAt: session.startedAt + st.startT,
      startMs: st.startT,
      endMs: st.endT,
      noteCount: st.notes.length,
      kind: scoreId ? 'piece' : 'unknown',
      scoreId,
      provenance,
      targetQpm: kept?.targetQpm ?? null,
      tags: kept?.tags ?? [],
      comment: kept?.comment ?? '',
      updatedAt: Date.now(),
    };
    await d.put('segments', segment);
    const score = scoreId ? scores.find((s) => s.id === scoreId) : undefined;
    if (score) {
      const { summary } = analyze(score.model, st.notes, undefined, params);
      await d.put('summaries', { segmentId: segment.id, scoreId: score.id, sessionId, startedAt: segment.startedAt, version: ANALYSIS_VERSION, summary });
    }
    // Let the interface breathe between stretches.
    await new Promise((r) => setTimeout(r, 0));
  }
  session.analysed = ANALYSIS_VERSION;
  session.updatedAt = Date.now();
  await d.put('sessions', session);
  touchData();
}

/** The player says which piece a stretch is (or that it is none of them). */
export async function assignSegment(segmentId: string, scoreId: string | null): Promise<void> {
  const d = await db();
  const seg = await d.get('segments', segmentId);
  if (!seg) return;
  seg.scoreId = scoreId;
  seg.kind = scoreId ? 'piece' : 'unknown';
  seg.provenance = { by: 'you', confidence: 1, at: Date.now() };
  seg.updatedAt = Date.now();
  await d.put('segments', seg);
  await analyseSession(seg.sessionId);
}

/** Re-run analysis for recordings analysed by an older version, or never. */
export async function analyseOutdated(): Promise<void> {
  const d = await db();
  const sessions = await d.getAll('sessions');
  for (const s of sessions) {
    if (s.complete && s.midi && s.analysed < ANALYSIS_VERSION) await analyseSession(s.id);
  }
}
