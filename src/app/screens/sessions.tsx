import { strToU8, zipSync } from 'fflate';
import { useEffect, useState } from 'preact/hooks';
import { db, type ScoreRecord, type SegmentRecord, type SessionRecord, type SummaryRecord } from '../db';
import { dateTime, duration, percent, shortDuration } from '../format';
import { listScores } from '../library';
import { analyseSession, assignSegment, dataVersion, touchData } from '../pipeline';
import { recorder } from '../recorder';
import { go } from '../router';
import { useStore } from '../store';
import { noteDeleted } from '../sync';

export function download(name: string, data: Uint8Array | string, type: string): void {
  const blob = new Blob([data as BlobPart], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function stamp(epoch: number): string {
  const d = new Date(epoch);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Everything on the device as one zip: recordings as MIDI files plus the records as JSON. */
export async function exportAll(): Promise<void> {
  const d = await db();
  const files: Record<string, Uint8Array> = {};
  const sessions = await d.getAll('sessions');
  for (const s of sessions) if (s.midi) files[`recordings/${stamp(s.startedAt)}_${s.id.slice(0, 8)}.mid`] = s.midi;
  files['sessions.json'] = strToU8(JSON.stringify(sessions.map(({ midi, ...rest }) => rest), null, 1));
  files['segments.json'] = strToU8(JSON.stringify(await d.getAll('segments'), null, 1));
  files['summaries.json'] = strToU8(JSON.stringify(await d.getAll('summaries')));
  files['corrections.json'] = strToU8(JSON.stringify(await d.getAll('corrections'), null, 1));
  files['advice.json'] = strToU8(JSON.stringify(await d.getAll('advice'), null, 1));
  for (const sc of await d.getAll('scores')) files[`scores/${sc.title.replace(/[^\w.-]+/g, '_').slice(0, 60)}_${sc.id.slice(0, 8)}.mei`] = strToU8(sc.data);
  download(`partitura-export-${stamp(Date.now())}.zip`, zipSync(files), 'application/zip');
}

function RecordingBanner() {
  const rec = useStore(recorder.state);
  const [busy, setBusy] = useState(false);
  if (!rec.recording) return null;
  return (
    <div class="banner">
      <span>
        Recording now · <span class="num">{rec.notes}</span> notes. Sessions close on their own after three minutes of silence.
      </span>
      <button
        class="btn secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const id = await recorder.end();
          setBusy(false);
          if (id) go(`session/${id}`);
        }}
      >
        {busy ? 'Analysing…' : 'Finish now'}
      </button>
    </div>
  );
}

export function Sessions() {
  const version = useStore(dataVersion);
  const [rows, setRows] = useState<Array<{ session: SessionRecord; segments: SegmentRecord[] }> | null>(null);
  const [titles, setTitles] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    let live = true;
    void (async () => {
      const d = await db();
      const sessions = (await d.getAll('sessions')).filter((s) => s.complete).sort((a, b) => b.startedAt - a.startedAt);
      const segments = await d.getAll('segments');
      const scores = await listScores();
      if (!live) return;
      setTitles(new Map(scores.map((s) => [s.id, s.title])));
      setRows(sessions.map((session) => ({ session, segments: segments.filter((g) => g.sessionId === session.id).sort((a, b) => a.startMs - b.startMs) })));
    })();
    return () => {
      live = false;
    };
  }, [version]);

  return (
    <section>
      <div class="section-head">
        <h1>Sessions</h1>
      </div>
      <RecordingBanner />
      {rows === null ? <p class="muted">Loading…</p> : null}
      {rows && rows.length === 0 ? (
        <p class="muted">Nothing recorded yet. Every note you play with the keyboard connected is saved here, with or without a sheet open.</p>
      ) : null}
      <ul class="list">
        {rows?.map(({ session, segments }) => {
          const names = [...new Set(segments.map((g) => (g.scoreId ? titles.get(g.scoreId) ?? 'A removed score' : 'Unidentified playing')))];
          return (
            <li key={session.id} class="row">
              <a class="row-main" href={`#/session/${session.id}`}>
                <span class="piece-title">{dateTime(session.startedAt)}</span>
                <span class="piece-sub">
                  {shortDuration(session.durationMs)} · {session.noteCount.toLocaleString()} notes
                </span>
                <span class="piece-sub">{names.length ? names.join(' · ') : session.analysed ? 'Too short to analyse' : 'Waiting to be analysed'}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function SessionView({ sessionId }: { sessionId: string }) {
  const version = useStore(dataVersion);
  const [session, setSession] = useState<SessionRecord | null | undefined>(undefined);
  const [segments, setSegments] = useState<SegmentRecord[]>([]);
  const [summaries, setSummaries] = useState<Map<string, SummaryRecord>>(new Map());
  const [scores, setScores] = useState<ScoreRecord[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      const d = await db();
      const s = await d.get('sessions', sessionId);
      const segs = (await d.getAllFromIndex('segments', 'sessionId', sessionId)).sort((a, b) => a.startMs - b.startMs);
      const sums = await d.getAllFromIndex('summaries', 'sessionId', sessionId);
      const sc = await listScores();
      if (!live) return;
      setSession(s ?? null);
      setSegments(segs);
      setSummaries(new Map(sums.map((x) => [x.segmentId, x])));
      setScores(sc);
    })();
    return () => {
      live = false;
    };
  }, [sessionId, version]);

  if (session === undefined) return <p class="muted">Loading…</p>;
  if (session === null) return <p class="notice bad">This session no longer exists.</p>;
  const title = (id: string | null) => (id ? scores.find((s) => s.id === id)?.title ?? 'A removed score' : 'Unidentified playing');

  const remove = async () => {
    if (!confirm('Delete this recording and its analysis? This cannot be undone.')) return;
    const d = await db();
    for (const g of segments) {
      await d.delete('segments', g.id);
      await d.delete('summaries', g.id);
    }
    await d.delete('sessions', session.id);
    await noteDeleted('sessions', session.id);
    touchData();
    go('sessions');
  };

  return (
    <section>
      <a class="crumb" href="#/sessions">
        ‹ Sessions
      </a>
      <h1>{dateTime(session.startedAt)}</h1>
      <p class="lede">
        {duration(session.durationMs)} · {session.noteCount.toLocaleString()} notes · {session.device}
      </p>
      <div class="actions">
        <button class="btn secondary" onClick={() => session.midi && download(`practice-${stamp(session.startedAt)}.mid`, session.midi, 'audio/midi')}>
          Download MIDI
        </button>
        <button
          class="btn secondary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await analyseSession(session.id);
            setBusy(false);
          }}
        >
          {busy ? 'Analysing…' : 'Analyse again'}
        </button>
        <button class="link danger" onClick={() => void remove()}>
          Delete
        </button>
      </div>
      {segments.length === 0 ? <p class="muted">{session.analysed ? 'This recording was too short to analyse.' : 'Waiting to be analysed.'}</p> : null}
      {segments.map((g) => {
        const sum = summaries.get(g.id)?.summary;
        return (
          <div class="card" key={g.id}>
            <div class="card-title">
              {title(g.scoreId)}
              <span class="tag">{g.provenance.by === 'you' ? 'set by you' : g.scoreId ? `recognised · ${percent(g.provenance.confidence)} of notes fit` : 'no match in the library'}</span>
            </div>
            <p class="piece-sub">
              From {duration(g.startMs)} for {duration(g.endMs - g.startMs)} · {g.noteCount.toLocaleString()} notes
            </p>
            {sum ? (
              <p>
                {sum.passes.length} {sum.passes.length === 1 ? 'run' : 'runs'} over {sum.measuresCovered} of {sum.measuresTotal} measures · ♩={Math.round(sum.tempo.medianQpm)} ·{' '}
                {sum.errors.wrong} wrong, {sum.errors.missed} missed ({percent(sum.errors.rate, 1)})
              </p>
            ) : null}
            <div class="actions">
              {sum ? (
                <a class="btn" href={`#/report/${g.id}`}>
                  Open report
                </a>
              ) : null}
              <select
                class="pick"
                value={g.scoreId ?? ''}
                aria-label="Which piece is this?"
                onChange={(e) => void assignSegment(g.id, (e.target as HTMLSelectElement).value || null)}
              >
                <option value="">Not in the library</option>
                {scores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            </div>
          </div>
        );
      })}
    </section>
  );
}
