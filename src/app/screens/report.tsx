import { useEffect, useMemo, useState } from 'preact/hooks';
import type { Summary } from '../../core/analysis';
import { buildAdviceBrief } from '../../core/advice';
import { pieceHistory } from '../../core/history';
import { shrunkRate } from '../../core/mathx';
import type { ScoreModel } from '../../core/types';
import { HeatStrip, LineChart, TableView, Tile, type ChartPoint, type StripCell } from '../charts';
import { askAdvice, cloud } from '../cloud';
import { db, MIC_DEVICE, newId, type ScoreRecord, type SegmentRecord, type SummaryRecord } from '../db';
import { dateTime, duration, percent, pitchName } from '../format';
import { correctScoreNote, getScore } from '../library';
import { analyseSession, dataVersion } from '../pipeline';
import { useStore } from '../store';

export function troubleCells(score: ScoreModel, measures: Array<{ measure: number; chances: number; wrong: number; missed: number; plays: number }>, overall: number, scoreId: string): StripCell[] {
  const by = new Map(measures.map((m) => [m.measure, m]));
  return score.measures.map((mm) => {
    const s = by.get(mm.index);
    if (!s || s.chances === 0) return { label: mm.label, rate: null, detail: 'not played', href: `#/play/${scoreId}?m=${mm.index}` };
    const errors = s.wrong + s.missed;
    const est = shrunkRate(errors, s.chances, overall);
    return {
      label: mm.label,
      rate: errors === 0 ? 0 : est.rate,
      detail: `${errors} wrong or missed of ${s.chances} notes over ${s.plays} ${s.plays === 1 ? 'play' : 'plays'}${errors ? ` · estimated ${percent(est.rate)} (${percent(est.lower)}–${percent(est.upper)})` : ''}`,
      href: `#/play/${scoreId}?m=${mm.index}`,
    };
  });
}

/** Tempo per measure, one line per run through the music. */
export function tempoSegments(summary: Summary): ChartPoint[][] {
  const byPass = new Map<number, ChartPoint[]>();
  for (const c of summary.tempo.curve) {
    const list = byPass.get(c.pass) ?? [];
    list.push({ x: c.measure, y: c.qpm });
    byPass.set(c.pass, list);
  }
  return [...byPass.values()].map((seg) => seg.sort((a, b) => a.x - b.x));
}

export function AdviceBox({ score, summary, scoreId, sessionId }: { score: ScoreModel; summary: Summary; scoreId: string; sessionId: string | null }) {
  const [brief, setBrief] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [reply, setReply] = useState('');
  const [saved, setSaved] = useState(false);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const account = useStore(cloud);

  const makeBrief = async () => {
    const all: SummaryRecord[] = await (await db()).getAllFromIndex('summaries', 'scoreId', scoreId);
    const history = all.length > 1 ? pieceHistory(score, all.map((r) => ({ at: r.startedAt, summary: r.summary }))) : null;
    return buildAdviceBrief(score, summary, history);
  };
  const prepare = async () => setBrief(await makeBrief());
  // With a cloud account, the brief goes to the model on the server and the reply is kept.
  const ask = async () => {
    setAsking(true);
    setAskError(null);
    try {
      const b = await makeBrief();
      const text = await askAdvice(b);
      await (await db()).put('advice', { id: newId(), scoreId, sessionId, at: Date.now(), text, evidence: b, provenance: { by: 'model', confidence: 0.5, at: Date.now() } });
      setBrief(b);
      setReply(text);
      setSaved(true);
    } catch (err) {
      setAskError(err instanceof Error ? err.message : String(err));
    } finally {
      setAsking(false);
    }
  };
  const copy = async () => {
    if (!brief) return;
    try {
      await navigator.clipboard.writeText(brief);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      /* the text stays selectable below */
    }
  };
  const save = async () => {
    if (!reply.trim() || !brief) return;
    await (await db()).put('advice', { id: newId(), scoreId, sessionId, at: Date.now(), text: reply.trim(), evidence: brief, provenance: { by: 'model', confidence: 0.5, at: Date.now() } });
    setSaved(true);
  };

  return (
    <div>
      <p class="muted small">
        The findings above can be handed to Claude as a brief, with the notes of the trouble measures, for suggestions on what to practise. Paste the reply back here to keep it with this piece, so later sessions can show whether it helped.
      </p>
      {askError ? <p class="notice bad">{askError}</p> : null}
      {brief === null ? (
        <div class="actions">
          {account.email ? (
            <button class="btn" disabled={asking} onClick={() => void ask()}>
              {asking ? 'Asking…' : 'Ask Claude'}
            </button>
          ) : null}
          <button class="btn secondary" onClick={() => void prepare()}>
            {account.email ? 'Show the brief' : 'Prepare the brief'}
          </button>
        </div>
      ) : (
        <div>
          <textarea class="brief" readOnly value={brief} />
          <div class="actions">
            <button class="btn" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy the brief'}
            </button>
          </div>
          <textarea class="brief" placeholder="Paste the advice you received here to keep it." value={reply} onInput={(e) => setReply((e.target as HTMLTextAreaElement).value)} />
          <div class="actions">
            <button class="btn secondary" disabled={!reply.trim() || saved} onClick={() => void save()}>
              {saved ? 'Saved with this piece' : 'Save the advice'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Report({ segmentId }: { segmentId: string }) {
  const version = useStore(dataVersion);
  const [data, setData] = useState<{ segment: SegmentRecord; record: SummaryRecord; score: ScoreRecord; byMic: boolean } | null | undefined>(undefined);

  useEffect(() => {
    let live = true;
    void (async () => {
      const d = await db();
      const segment = await d.get('segments', segmentId);
      const record = await d.get('summaries', segmentId);
      const score = record ? await getScore(record.scoreId) : undefined;
      const session = segment ? await d.get('sessions', segment.sessionId) : undefined;
      if (live) setData(segment && record && score ? { segment, record, score, byMic: session?.device === MIC_DEVICE } : null);
    })();
    return () => {
      live = false;
    };
  }, [segmentId, version]);

  const view = useMemo(() => {
    if (!data) return null;
    const s = data.record.summary;
    const model = data.score.model;
    return {
      cells: troubleCells(model, s.measures, s.errors.rate, data.score.id),
      tempo: tempoSegments(s),
    };
  }, [data]);

  if (data === undefined) return <p class="muted">Loading…</p>;
  if (data === null || !view) return <p class="notice bad">This report is not available. The recording may have been deleted or assigned to another piece.</p>;
  const { segment, record, score } = data;
  const s = record.summary;
  const model = score.model;
  const label = (m: number) => model.measures[m]?.label ?? String(m + 1);
  const ms = (x: number | null) => (x === null || !Number.isFinite(x) ? '–' : `${Math.round(x)} ms`);

  const fixScore = async (note: number, pitch: number) => {
    if (!confirm(`Treat ${pitchName(pitch)} as the correct note here from now on? Past sessions of this piece will be analysed again.`)) return;
    await correctScoreNote(score.id, note, pitch);
    const segs: SegmentRecord[] = await (await db()).getAllFromIndex('segments', 'scoreId', score.id);
    for (const id of new Set(segs.map((g) => g.sessionId))) await analyseSession(id);
  };

  return (
    <section>
      <a class="crumb" href={`#/session/${segment.sessionId}`}>
        ‹ Session
      </a>
      <h1>{score.title}</h1>
      <p class="lede">
        {dateTime(segment.startedAt)} · {duration(s.durationMs)} · {s.passes.length} {s.passes.length === 1 ? 'run' : 'runs'} · {percent(s.followed)} of notes followed in the score
      </p>
      <div class="actions">
        <a class="btn secondary" href={`#/play/${score.id}`}>
          Open the score
        </a>
        <a class="link" href={`#/piece/${score.id}`}>
          Progress on this piece
        </a>
      </div>

      {data.byMic ? (
        <p class="notice">
          Heard through the microphone. Tempo, coverage and where you stopped are dependable; counts of wrong and missed notes, loudness and fine timing are approximate.
        </p>
      ) : null}

      <div class="tiles">
        <Tile label="Typical tempo" value={`♩=${Math.round(s.tempo.medianQpm) || '–'}`} sub={model.tempoQpm ? `marked ♩=${Math.round(model.tempoQpm)}` : undefined} />
        <Tile label="Wrong or missed" value={percent(s.errors.rate, 1)} sub={`${s.errors.wrong} wrong · ${s.errors.missed} missed of ${s.errors.chances}`} />
        <Tile label="Timing unevenness" value={ms(s.tempo.unevennessMs)} sub="per note, after removing tempo changes" />
        <Tile label="Hesitations" value={s.tempo.hesitations} sub={`${s.errors.extra} extra notes`} />
        <Tile label="Covered" value={`${s.measuresCovered} / ${s.measuresTotal}`} sub="measures played" />
      </div>

      <h2>Where the errors are</h2>
      <HeatStrip cells={view.cells} label="Error rate per measure" />
      {s.trouble.length ? (
        <ul class="facts">
          {s.trouble.slice(0, 5).map((t) => (
            <li key={t.measure}>
              <a class="link" href={`#/play/${score.id}?m=${t.measure}`}>
                Measure {t.label}
              </a>
              : {t.errors} of {t.chances} notes wrong or missed over {t.plays} {t.plays === 1 ? 'play' : 'plays'}
              <span class={`tag ${t.clear ? 'strong' : ''}`}>{t.clear ? 'clearly a trouble spot' : 'too few plays to be sure'}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p class="notice good">No wrong or missed notes in this stretch.</p>
      )}

      <h2>Tempo</h2>
      <LineChart
        segments={view.tempo}
        label="Tempo per measure"
        xLabel={(x) => `m. ${label(x)}`}
        yLabel={(y) => `${Math.round(y)}`}
        xTitle="Measure · each line is one run"
        reference={model.tempoQpm ? { y: model.tempoQpm, label: `marked ♩=${Math.round(model.tempoQpm)}` } : undefined}
      />
      <TableView
        head={['Measure', 'Run', 'Tempo (♩ per minute)']}
        rows={s.tempo.curve.map((c) => [label(c.measure), c.pass + 1, Math.round(c.qpm)])}
      />
      {s.tempo.slowsWhenDense !== null && Math.abs(s.tempo.slowsWhenDense) >= 0.3 ? (
        <p>
          {s.tempo.slowsWhenDense > 0
            ? 'You tend to slow down where the music has more notes, which usually means the tempo is following difficulty.'
            : 'You tend to speed up where the music has more notes.'}{' '}
          <span class="muted">(correlation {s.tempo.slowsWhenDense.toFixed(2)})</span>
        </p>
      ) : null}

      {s.consistent.length ? (
        <div>
          <h2>The same wrong note each time</h2>
          <p class="muted small">A slip lands differently each time. The same wrong note every time is a misreading, or a mistake in the score.</p>
          <ul class="facts">
            {s.consistent.map((c) => (
              <li key={`${c.note}-${c.played}`}>
                <a class="link" href={`#/play/${score.id}?m=${c.measure}`}>
                  Measure {c.label}
                </a>
                : you played {pitchName(c.played)} where the score has {pitchName(c.expected)}, {c.times} of {c.attempts} times.{' '}
                <button class="link" onClick={() => void fixScore(c.note, c.played)}>
                  The score is wrong
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <h2>Hands and touch</h2>
      <ul class="facts">
        <li>
          Notes played: right hand {percent(s.hands.played[0])}, left hand {percent(s.hands.played[1])} of what the score has in the measures you played.
        </li>
        {s.hands.asyncMs !== null ? (
          <li>
            Hands together: the left hand lands {Math.abs(Math.round(s.hands.asyncMs))} ms {s.hands.asyncMs >= 0 ? 'after' : 'before'} the right on average, varying by about {ms(s.hands.asyncSpreadMs)}.
          </li>
        ) : null}
        {s.touch.velocity[0] !== null || s.touch.velocity[1] !== null ? (
          <li>
            Loudness (key velocity, 1–127): right {s.touch.velocity[0] === null ? '–' : Math.round(s.touch.velocity[0])}, left {s.touch.velocity[1] === null ? '–' : Math.round(s.touch.velocity[1])}
            {s.touch.velocitySpread[0] !== null ? ` · evenness of the right hand ±${Math.round(s.touch.velocitySpread[0])}` : ''}.
          </li>
        ) : null}
        {s.touch.overlap[0] !== null ? (
          <li>
            Right-hand articulation: consecutive notes {s.touch.overlap[0] >= 0 ? `overlap by ${percent(s.touch.overlap[0])}` : `are separated by ${percent(-s.touch.overlap[0])}`} of their spacing ({s.touch.overlap[0] >= -0.05 ? 'legato' : s.touch.overlap[0] < -0.4 ? 'detached' : 'slightly detached'}).
          </li>
        ) : null}
      </ul>

      <h2>What to practise</h2>
      <AdviceBox score={model} summary={s} scoreId={score.id} sessionId={segment.sessionId} />
    </section>
  );
}
