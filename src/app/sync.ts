// Cloud backup and syncing between devices. The device is always written
// first; this copies what is new to the cloud and fetches what other devices
// added. Recordings never change once made, so there is little to conflict:
// for the few editable records the newer edit wins.

import type { SupabaseClient } from '@supabase/supabase-js';
import { db, getSetting, setSetting, type AdviceRecord, type CorrectionRecord, type ScoreRecord, type SegmentRecord, type SessionRecord } from './db';

export interface SyncResult {
  pushed: Record<string, number>;
  pulled: Record<string, number>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => new Date(s).getTime();

function toHex(bytes: Uint8Array): string {
  let out = '\\x';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith('\\x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

function fail(what: string, error: { message: string } | null): void {
  if (error) throw new Error(`${what}: ${error.message}`);
}

/** Remember that a record was deleted here, so the cloud copy is removed too. */
export async function noteDeleted(table: 'sessions' | 'scores', id: string): Promise<void> {
  const list = await getSetting<Array<{ table: string; id: string }>>('sync.tombstones', []);
  list.push({ table, id });
  await setSetting('sync.tombstones', list);
}

async function push(client: SupabaseClient): Promise<Record<string, number>> {
  const d = await db();
  const count: Record<string, number> = { scores: 0, sessions: 0, segments: 0, corrections: 0, advice: 0, summaries: 0, deleted: 0 };

  // Deletions first.
  const tombstones = await getSetting<Array<{ table: string; id: string }>>('sync.tombstones', []);
  for (const t of tombstones) {
    fail(`delete ${t.table}`, (await client.from(t.table).delete().eq('id', t.id)).error);
    if (t.table === 'sessions') fail('delete summaries', (await client.from('summaries').delete().eq('session_id', t.id)).error);
    count.deleted++;
  }
  if (tombstones.length) await setSetting('sync.tombstones', []);

  // Scores changed since the last push.
  const scoreCursor = await getSetting<number>('sync.pushed.scores', 0);
  const scores = (await d.getAll('scores')).filter((s) => s.updatedAt > scoreCursor);
  for (const s of scores) {
    fail('push score', (await client.from('scores').upsert({
      id: s.id, title: s.title, composer: s.composer, origin: s.origin, format: s.format, data: s.data, model: s.model,
      added_at: iso(s.addedAt), updated_at: iso(s.updatedAt),
    }, { onConflict: 'user_id,id' })).error);
    count.scores++;
  }
  if (scores.length) await setSetting('sync.pushed.scores', Math.max(...scores.map((s) => s.updatedAt)));

  // Recordings: each is sent once.
  const sessions = (await d.getAll('sessions')).filter((s) => s.complete && s.midi && !s.cloud);
  for (const s of sessions) {
    fail('push session', (await client.from('sessions').upsert({
      id: s.id, started_at: iso(s.startedAt), duration_ms: s.durationMs, note_count: s.noteCount, device: s.device,
      notes: toHex(s.midi!), events: s.events, updated_at: iso(s.updatedAt),
    }, { onConflict: 'user_id,id' })).error);
    const fresh = await d.get('sessions', s.id);
    if (fresh) await d.put('sessions', { ...fresh, cloud: true });
    count.sessions++;
  }

  // The player's own decisions about stretches (automatic ones are rebuilt anywhere).
  const segCursor = await getSetting<number>('sync.pushed.segments', 0);
  const segments = (await d.getAll('segments')).filter((g) => g.provenance.by === 'you' && g.updatedAt > segCursor);
  for (const g of segments) {
    fail('push segment', (await client.from('segments').upsert({
      id: g.id, session_id: g.sessionId, started_at: iso(g.startedAt), start_ms: g.startMs, end_ms: g.endMs, note_count: g.noteCount,
      kind: g.kind, score_id: g.scoreId, provenance: g.provenance, target_qpm: g.targetQpm, tags: g.tags, comment: g.comment, updated_at: iso(g.updatedAt),
    }, { onConflict: 'user_id,id' })).error);
    count.segments++;
  }
  if (segments.length) await setSetting('sync.pushed.segments', Math.max(...segments.map((g) => g.updatedAt)));

  for (const table of ['corrections', 'advice'] as const) {
    const cursor = await getSetting<number>(`sync.pushed.${table}`, 0);
    const rows = ((await d.getAll(table)) as Array<CorrectionRecord | AdviceRecord>).filter((r) => r.at > cursor);
    for (const r of rows) {
      let row: Record<string, unknown>;
      if (table === 'corrections') {
        const c = r as CorrectionRecord;
        row = { id: c.id, score_id: c.scoreId, note: c.note, kind: c.kind, pitch: c.pitch, comment: c.comment, at: iso(c.at) };
      } else {
        const a = r as AdviceRecord;
        row = { id: a.id, score_id: a.scoreId, session_id: a.sessionId, at: iso(a.at), text: a.text, evidence: a.evidence, provenance: a.provenance };
      }
      fail(`push ${table}`, (await client.from(table).upsert(row, { onConflict: 'user_id,id' })).error);
      count[table]++;
    }
    if (rows.length) await setSetting(`sync.pushed.${table}`, Math.max(...rows.map((r) => r.at)));
  }

  // Analysis results, replaced per session so nothing stale is left behind.
  const summaries = await d.getAll('summaries');
  const dirty = new Set(summaries.filter((s) => s.cloudVersion !== s.version).map((s) => s.sessionId));
  for (const sessionId of dirty) {
    const local = await d.get('sessions', sessionId);
    if (!local?.cloud) continue;
    fail('clear summaries', (await client.from('summaries').delete().eq('session_id', sessionId)).error);
    const mine = summaries.filter((s) => s.sessionId === sessionId);
    fail('push summaries', (await client.from('summaries').insert(mine.map((s) => ({
      segment_id: s.segmentId, score_id: s.scoreId, session_id: s.sessionId, started_at: iso(s.startedAt), version: s.version, summary: s.summary,
    })))).error);
    for (const s of mine) await d.put('summaries', { ...s, cloudVersion: s.version });
    count.summaries += mine.length;
  }
  return count;
}

async function pull(client: SupabaseClient): Promise<Record<string, number>> {
  const d = await db();
  const count: Record<string, number> = { scores: 0, sessions: 0, segments: 0, corrections: 0, advice: 0 };
  const since = async (table: string) => getSetting<string>(`sync.pulled.${table}`, '1970-01-01T00:00:00Z');

  // Scores.
  {
    const cursor = await since('scores');
    const { data, error } = await client.from('scores').select('*').gt('synced_at', cursor).order('synced_at');
    fail('pull scores', error);
    for (const r of data ?? []) {
      const local = await d.get('scores', r.id);
      if (!local || ms(r.updated_at) > local.updatedAt) {
        const rec: ScoreRecord = { id: r.id, title: r.title, composer: r.composer, origin: r.origin, format: r.format, data: r.data, model: r.model, addedAt: ms(r.added_at), updatedAt: ms(r.updated_at) };
        await d.put('scores', rec);
        count.scores++;
      }
    }
    if (data?.length) await setSetting('sync.pulled.scores', data[data.length - 1].synced_at);
  }

  // Recordings: look at what exists first, then fetch only the ones missing here.
  {
    const cursor = await since('sessions');
    const { data, error } = await client.from('sessions').select('id,synced_at').gt('synced_at', cursor).order('synced_at');
    fail('pull sessions', error);
    for (const head of data ?? []) {
      if (!(await d.get('sessions', head.id))) {
        const full = await client.from('sessions').select('*').eq('id', head.id).single();
        fail('pull session', full.error);
        const r = full.data;
        const rec: SessionRecord = {
          id: r.id, startedAt: ms(r.started_at), durationMs: r.duration_ms, noteCount: r.note_count, device: r.device,
          midi: fromHex(r.notes), events: r.events ?? [], complete: true, analysed: 0, updatedAt: ms(r.updated_at), cloud: true,
        };
        await d.put('sessions', rec);
        count.sessions++;
      }
      await setSetting('sync.pulled.sessions', head.synced_at);
    }
  }

  // Decisions about stretches made on another device.
  {
    const cursor = await since('segments');
    const { data, error } = await client.from('segments').select('*').gt('synced_at', cursor).order('synced_at');
    fail('pull segments', error);
    for (const r of data ?? []) {
      const local = await d.get('segments', r.id);
      if (!local || ms(r.updated_at) > local.updatedAt) {
        const rec: SegmentRecord = {
          id: r.id, sessionId: r.session_id, startedAt: ms(r.started_at), startMs: r.start_ms, endMs: r.end_ms, noteCount: r.note_count,
          kind: r.kind, scoreId: r.score_id, provenance: r.provenance, targetQpm: r.target_qpm, tags: r.tags ?? [], comment: r.comment, updatedAt: ms(r.updated_at),
        };
        await d.put('segments', rec);
        // The stretch has to be analysed again against the piece it now belongs to.
        const session = await d.get('sessions', rec.sessionId);
        if (session) await d.put('sessions', { ...session, analysed: 0 });
        count.segments++;
      }
    }
    if (data?.length) await setSetting('sync.pulled.segments', data[data.length - 1].synced_at);
  }

  for (const table of ['corrections', 'advice'] as const) {
    const cursor = await since(table);
    const { data, error } = await client.from(table).select('*').gt('synced_at', cursor).order('synced_at');
    fail(`pull ${table}`, error);
    for (const r of data ?? []) {
      if (await d.get(table, r.id)) continue;
      if (table === 'corrections') await d.put('corrections', { id: r.id, scoreId: r.score_id, note: r.note, kind: r.kind, pitch: r.pitch, comment: r.comment, at: ms(r.at) });
      else await d.put('advice', { id: r.id, scoreId: r.score_id, sessionId: r.session_id, at: ms(r.at), text: r.text, evidence: r.evidence, provenance: r.provenance });
      count[table]++;
    }
    if (data?.length) await setSetting(`sync.pulled.${table}`, data[data.length - 1].synced_at);
  }
  return count;
}

/** One round of syncing with the given cloud client. */
export async function syncWith(client: SupabaseClient): Promise<SyncResult> {
  // Fetch first, so decisions made elsewhere are in place before analysis results go up.
  const pulled = await pull(client);
  const pushed = await push(client);
  return { pushed, pulled };
}
