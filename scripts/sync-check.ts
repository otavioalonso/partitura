// Checks cloud syncing against a real Postgres with the project's schema:
// two pretend devices, one account, plus a second account that must see
// nothing. Start the database with supabase/local-test.sh first.
//   REST=http://127.0.0.1:54330 SECRET=... tsx scripts/sync-check.ts
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import jwt from 'jsonwebtoken';
import http from 'node:http';
import { analyze } from '../src/core/analysis';
import { notesToEvents, writeMidi } from '../src/core/midifile';
import { SIM_PROFILES, simulate } from '../src/core/simulate';
import { db, resetDbConnection, type ScoreRecord, type SessionRecord } from '../src/app/db';
import { noteDeleted, syncWith } from '../src/app/sync';
import { loadScoreFile } from './toolkit';

const REST = process.env.REST ?? 'http://127.0.0.1:54330';
const SECRET = process.env.SECRET ?? 'local-test-secret-that-is-at-least-32-chars';

// Supabase serves the REST interface under /rest/v1; forward that to PostgREST.
const upstream = new URL(REST);
const proxy = http.createServer((req, res) => {
  const out = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path: (req.url ?? '').replace(/^\/rest\/v1/, ''), headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 500, r.headers);
    r.pipe(res);
  });
  req.pipe(out);
});
await new Promise<void>((r) => proxy.listen(54331, '127.0.0.1', r));

function clientFor(userId: string): SupabaseClient {
  const token = jwt.sign({ sub: userId, role: 'authenticated' }, SECRET, { expiresIn: '1h' });
  return createClient('http://127.0.0.1:54331', 'anon-key-unused', { accessToken: async () => token });
}

let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

function newDevice(): void {
  globalThis.indexedDB = new IDBFactory();
  resetDbConnection();
}

const alice = clientFor('11111111-1111-4111-8111-111111111111');
const bob = clientFor('22222222-2222-4222-8222-222222222222');
for (const t of ['summaries', 'segments', 'sessions', 'scores', 'corrections', 'advice']) {
  await alice.from(t).delete().neq('user_id', '00000000-0000-0000-0000-000000000000');
  await bob.from(t).delete().neq('user_id', '00000000-0000-0000-0000-000000000000');
}

// --- Device A: a score, a recorded session with its analysis, a manual decision, advice.
newDevice();
const model = await loadScoreFile('library/sources/clementi-sonatina-op36-no1-i.musicxml');
const score: ScoreRecord = { id: 'builtin-clementi-op36-1', title: 'Sonatina', composer: 'Clementi', origin: 'builtin', format: 'mei', data: '<mei/>', model, addedAt: Date.now(), updatedAt: Date.now() };
const sim = simulate(model, { ...SIM_PROFILES.typical, seed: 5 });
const midi = writeMidi(notesToEvents(sim.notes));
const session: SessionRecord = { id: 'session-a', startedAt: Date.now() - 60000, durationMs: sim.durationMs, noteCount: sim.notes.length, device: 'Device A', midi, events: [{ t: 0, type: 'sheet-open', scoreId: score.id }], complete: true, analysed: 1, updatedAt: Date.now() };
{
  const d = await db();
  await d.put('scores', score);
  await d.put('sessions', session);
  await d.put('segments', { id: 'session-a-500', sessionId: session.id, startedAt: session.startedAt, startMs: 500, endMs: sim.durationMs, noteCount: sim.notes.length, kind: 'piece', scoreId: score.id, provenance: { by: 'you', confidence: 1, at: Date.now() }, targetQpm: 96, tags: ['slow practice'], comment: 'hands together', updatedAt: Date.now() });
  await d.put('summaries', { segmentId: 'session-a-500', scoreId: score.id, sessionId: session.id, startedAt: session.startedAt, version: 1, summary: analyze(model, sim.notes).summary });
  await d.put('advice', { id: 'advice-1', scoreId: score.id, sessionId: session.id, at: Date.now(), text: 'Practise measure 12 slowly.', evidence: 'brief', provenance: { by: 'model', confidence: 0.5, at: Date.now() } });
  await d.put('corrections', { id: 'corr-1', scoreId: score.id, note: 3, kind: 'score-is-wrong', pitch: 61, comment: '', at: Date.now() });
}
const first = await syncWith(alice);
check(first.pushed.sessions === 1 && first.pushed.scores === 1 && first.pushed.segments === 1 && first.pushed.summaries === 1 && first.pushed.advice === 1 && first.pushed.corrections === 1, `device A uploads everything once (${JSON.stringify(first.pushed)})`);
const again = await syncWith(alice);
check(Object.values(again.pushed).every((n) => n === 0) && Object.values(again.pulled).every((n) => n === 0), 'a second sync right after sends and fetches nothing');

// --- The other account sees nothing and cannot write into Alice's rows.
const spy = await bob.from('sessions').select('id');
check(!spy.error && spy.data!.length === 0, 'another account cannot see the recordings');
const forged = await bob.from('sessions').insert({ user_id: '11111111-1111-4111-8111-111111111111', id: 'forged', started_at: new Date().toISOString(), notes: '\\x00' });
check(!!forged.error, 'another account cannot write rows in this account’s name');
const anon = await createClient('http://127.0.0.1:54331', 'anon-key-unused').from('sessions').select('id');
check(!!anon.error || anon.data!.length === 0, 'without signing in nothing is readable');

// --- Device B: same account, empty device.
newDevice();
const second = await syncWith(alice);
check(second.pulled.sessions === 1 && second.pulled.scores === 1 && second.pulled.segments === 1 && second.pulled.advice === 1 && second.pulled.corrections === 1, `device B downloads everything (${JSON.stringify(second.pulled)})`);
{
  const d = await db();
  const s = await d.get('sessions', 'session-a');
  check(!!s && s.midi!.length === midi.length && s.midi!.every((b, i) => b === midi[i]), 'the recording arrives byte for byte');
  check(s?.analysed === 0, 'the downloaded recording is queued for analysis on this device');
  const g = await d.get('segments', 'session-a-500');
  check(g?.comment === 'hands together' && g?.targetQpm === 96 && g?.tags[0] === 'slow practice' && g?.provenance.by === 'you', 'the manual decision about the stretch arrives intact');
  const sc = await d.get('scores', score.id);
  check(sc?.model.events.length === model.events.length, 'the score model arrives intact');

  // Device B records its own session and edits the score title.
  await d.put('sessions', { ...session, id: 'session-b', device: 'Device B', startedAt: Date.now(), cloud: undefined });
  await d.put('scores', { ...sc!, title: 'Sonatina (edited on B)', updatedAt: Date.now() + 1000 });
}
const third = await syncWith(alice);
check(third.pushed.sessions === 1 && third.pushed.scores === 1, `device B uploads its own additions (${JSON.stringify(third.pushed)})`);

// --- Back on device A (simulated by a fresh device that already had A's data is costly; use B's view of the cloud instead).
const cloudSessions = await alice.from('sessions').select('id,device').order('id');
check(cloudSessions.data!.length === 2, 'the cloud holds both recordings');
const cloudScore = await alice.from('scores').select('title').eq('id', score.id).single();
check(cloudScore.data!.title === 'Sonatina (edited on B)', 'the newer edit of the score wins');

// --- Deleting a recording removes the cloud copy and its analysis.
{
  const d = await db();
  await d.delete('sessions', 'session-a');
  await noteDeleted('sessions', 'session-a');
}
const fourth = await syncWith(alice);
const left = await alice.from('sessions').select('id');
const leftSummaries = await alice.from('summaries').select('segment_id');
const leftSegments = await alice.from('segments').select('id');
check(fourth.pushed.deleted === 1 && left.data!.length === 1 && left.data![0].id === 'session-b', 'a deleted recording is removed from the cloud');
check(leftSummaries.data!.length === 0 && leftSegments.data!.length === 0, 'its analysis and stretches go with it');

proxy.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
