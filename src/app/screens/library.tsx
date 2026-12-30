import { useEffect, useRef, useState } from 'preact/hooks';
import { db, type ScoreRecord, type SummaryRecord } from '../db';
import { dateOnly, shortDuration } from '../format';
import { deleteScore, importScore, libraryVersion, listScores } from '../library';
import { dataVersion } from '../pipeline';
import { go } from '../router';
import { useStore } from '../store';

interface Row {
  score: ScoreRecord;
  sessions: number;
  practisedMs: number;
  last: number | null;
}

export function Library() {
  const version = useStore(libraryVersion);
  const data = useStore(dataVersion);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const scores = await listScores();
      const summaries: SummaryRecord[] = await (await db()).getAll('summaries');
      const out = scores.map((score) => {
        const mine = summaries.filter((s) => s.scoreId === score.id);
        return {
          score,
          sessions: new Set(mine.map((s) => s.sessionId)).size,
          practisedMs: mine.reduce((a, s) => a + s.summary.durationMs, 0),
          last: mine.length ? Math.max(...mine.map((s) => s.startedAt)) : null,
        };
      });
      if (live) setRows(out);
    })();
    return () => {
      live = false;
    };
  }, [version, data]);

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setError(null);
    try {
      let last: ScoreRecord | null = null;
      for (const f of Array.from(files)) last = await importScore(f);
      if (last && files.length === 1) go(`play/${last.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  return (
    <section>
      <div class="section-head">
        <h1>Library</h1>
        <button class="btn" disabled={busy} onClick={() => fileInput.current?.click()}>
          {busy ? 'Adding…' : 'Add score'}
        </button>
        <input ref={fileInput} type="file" hidden multiple accept=".musicxml,.xml,.mxl,.mei" onChange={(e) => void onFiles((e.target as HTMLInputElement).files)} />
      </div>
      {error ? <p class="notice bad">{error}</p> : null}
      {rows === null ? <p class="muted">Loading…</p> : null}
      {rows && rows.length === 0 ? <p class="muted">Preparing the built-in pieces…</p> : null}
      <ul class="list">
        {rows?.map((r) => (
          <li key={r.score.id} class="row">
            <a class="row-main" href={`#/play/${r.score.id}`}>
              <span class="piece-title">{r.score.title}</span>
              <span class="piece-sub">
                {r.score.composer || 'Unknown composer'} · {r.score.model.measures.length} measures
              </span>
              <span class="piece-sub">
                {r.last ? `Practised ${shortDuration(r.practisedMs)} over ${r.sessions} ${r.sessions === 1 ? 'session' : 'sessions'} · last ${dateOnly(r.last)}` : 'Not practised yet'}
              </span>
            </a>
            <div class="row-actions">
              {r.last ? (
                <a class="link" href={`#/piece/${r.score.id}`}>
                  Progress
                </a>
              ) : null}
              {r.score.origin === 'import' ? (
                <button
                  class="link danger"
                  onClick={() => {
                    if (confirm(`Remove "${r.score.title}" from the library? Recordings are kept.`)) void deleteScore(r.score.id);
                  }}
                >
                  Remove
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <p class="muted small">Scores can be added as MusicXML (.musicxml, .xml, .mxl) or MEI files.</p>
    </section>
  );
}
