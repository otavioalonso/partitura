import { useEffect, useMemo, useState } from 'preact/hooks';
import { pieceHistory } from '../../core/history';
import { HeatStrip, LineChart, TableView, Tile } from '../charts';
import { db, type AdviceRecord, type ScoreRecord, type SummaryRecord } from '../db';
import { dateOnly, dateTime, percent, pitchName, shortDuration } from '../format';
import { getScore } from '../library';
import { dataVersion } from '../pipeline';
import { useStore } from '../store';
import { troubleCells } from './report';

export function PieceHistory({ scoreId }: { scoreId: string }) {
  const version = useStore(dataVersion);
  const [score, setScore] = useState<ScoreRecord | null | undefined>(undefined);
  const [records, setRecords] = useState<SummaryRecord[]>([]);
  const [advice, setAdvice] = useState<AdviceRecord[]>([]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const d = await db();
      const sc = await getScore(scoreId);
      const recs = (await d.getAllFromIndex('summaries', 'scoreId', scoreId)).sort((a, b) => a.startedAt - b.startedAt);
      const adv = (await d.getAllFromIndex('advice', 'scoreId', scoreId)).sort((a, b) => b.at - a.at);
      if (!live) return;
      setScore(sc ?? null);
      setRecords(recs);
      setAdvice(adv);
    })();
    return () => {
      live = false;
    };
  }, [scoreId, version]);

  const h = useMemo(() => (score ? pieceHistory(score.model, records.map((r) => ({ at: r.startedAt, summary: r.summary }))) : null), [score, records]);

  if (score === undefined) return <p class="muted">Loading…</p>;
  if (score === null || !h) return <p class="notice bad">This score is no longer in the library.</p>;
  if (!records.length) {
    return (
      <section>
        <a class="crumb" href="#/">
          ‹ Library
        </a>
        <h1>{score.title}</h1>
        <p class="muted">No practice recorded for this piece yet.</p>
      </section>
    );
  }

  const model = score.model;
  const pooled = model.measures.map((mm) => ({ measure: mm.index, chances: 0, wrong: 0, missed: 0, plays: 0 }));
  let chances = 0;
  let errors = 0;
  for (const r of records) {
    for (const m of r.summary.measures) {
      const p = pooled[m.measure];
      if (!p) continue;
      p.chances += m.chances;
      p.wrong += m.wrong;
      p.missed += m.missed;
      p.plays += m.plays;
      chances += m.chances;
      errors += m.wrong + m.missed;
    }
  }
  // Several stretches on one day need the time of day to tell them apart.
  const days = h.points.map((p) => dateOnly(p.at));
  const when = (i: number) => {
    const p = h.points[i];
    if (!p) return '';
    return days.filter((d) => d === days[i]).length > 1 ? new Date(p.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : days[i];
  };
  const latest = h.points[h.points.length - 1];
  const first = h.points[0];
  const improving = h.points.length >= 2 && latest.upper < first.lower;
  const worse = h.points.length >= 2 && latest.lower > first.upper;

  return (
    <section>
      <a class="crumb" href="#/">
        ‹ Library
      </a>
      <h1>{score.title}</h1>
      <p class="lede">{score.composer}</p>
      <div class="actions">
        <a class="btn" href={`#/play/${score.id}`}>
          Open the score
        </a>
      </div>

      <div class="tiles">
        <Tile label="Practised" value={shortDuration(h.totalMs)} sub={`${records.length} ${records.length === 1 ? 'stretch' : 'stretches'} recorded`} />
        <Tile label="Latest tempo" value={`♩=${Math.round(latest.qpm) || '–'}`} sub={model.tempoQpm ? `marked ♩=${Math.round(model.tempoQpm)}` : undefined} />
        <Tile label="Latest error rate" value={percent(latest.rate, 1)} sub={`between ${percent(latest.lower, 1)} and ${percent(latest.upper, 1)}`} />
      </div>

      <h2>Wrong or missed notes over time</h2>
      <LineChart
        segments={[h.points.map((p, i) => ({ x: i, y: p.rate * 100, lo: p.lower * 100, hi: p.upper * 100 }))]}
        label="Error rate per recorded stretch"
        xLabel={when}
        yLabel={(y) => `${y.toFixed(y < 10 ? 1 : 0)}%`}
        markers
        zero
      />
      <p class="muted small">
        The bars show the range the true rate plausibly lies in (90%).{' '}
        {h.points.length < 2
          ? 'One stretch so far: a trend needs more sessions.'
          : improving
            ? 'The latest stretch is better than the first beyond the day-to-day variation.'
            : worse
              ? 'The latest stretch is worse than the first beyond the day-to-day variation.'
              : 'The ranges of the first and latest stretch overlap, so the difference could be day-to-day variation.'}
      </p>
      <TableView
        head={['When', 'Practised', 'Tempo', 'Error rate', 'Plausible range', 'First run']}
        rows={h.points.map((p) => [dateTime(p.at), shortDuration(p.durationMs), Math.round(p.qpm), percent(p.rate, 1), `${percent(p.lower, 1)}–${percent(p.upper, 1)}`, p.coldRate === null ? '–' : percent(p.coldRate, 1)])}
      />

      <h2>Tempo over time</h2>
      <LineChart
        segments={[h.points.filter((p) => p.qpm > 0).map((p) => ({ x: h.points.indexOf(p), y: p.qpm }))]}
        label="Typical tempo per recorded stretch"
        xLabel={when}
        yLabel={(y) => `${Math.round(y)}`}
        markers
        reference={model.tempoQpm ? { y: model.tempoQpm, label: `marked ♩=${Math.round(model.tempoQpm)}` } : undefined}
      />

      <h2>Trouble spots, all sessions together</h2>
      <HeatStrip cells={troubleCells(model, pooled, chances ? errors / chances : 0, score.id)} label="Error rate per measure over all sessions" />
      {h.trouble.length ? (
        <ul class="facts">
          {h.trouble.slice(0, 6).map((t) => (
            <li key={t.measure}>
              <a class="link" href={`#/play/${score.id}?m=${t.measure}`}>
                Measure {t.label}
              </a>
              : {t.errors} of {t.chances} notes over {t.plays} plays, estimated {percent(t.rate)} ({percent(t.lower)}–{percent(t.upper)})
              <span class={`tag ${t.clear ? 'strong' : ''}`}>{t.clear ? 'clearly a trouble spot' : 'not yet certain'}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <h2>How fast each passage stays clean</h2>
      {h.cleanTempo.length ? (
        <div>
          <p class="muted small">Estimated from your plays at different tempos: the speed up to which each measure stays under 5% wrong or missed notes. Slowest first.</p>
          <table>
            <thead>
              <tr>
                <th>Measure</th>
                <th class="num">Clean up to</th>
                <th class="num">Tried</th>
                <th class="num">Plays</th>
              </tr>
            </thead>
            <tbody>
              {h.cleanTempo.slice(0, 10).map((c) => (
                <tr key={c.measure}>
                  <td>
                    <a class="link" href={`#/play/${score.id}?m=${c.measure}`}>
                      {c.label}
                    </a>
                  </td>
                  <td class="num">{c.beyondTried ? `♩=${Math.round(c.fastest)}+` : `♩=${Math.round(c.cleanQpm)}`}</td>
                  <td class="num">
                    ♩={Math.round(c.slowest)}–{Math.round(c.fastest)}
                  </td>
                  <td class="num">{c.visits}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p class="muted">
          {h.tempoEffect === null
            ? 'This needs plays at clearly different tempos, and some errors to learn from. Practise the piece slower and faster over a few sessions and it will appear here.'
            : 'So far your error rate does not rise with tempo in this piece, so there is no speed limit to report.'}
        </p>
      )}

      {h.consistent.length ? (
        <div>
          <h2>Wrong notes that keep coming back</h2>
          <ul class="facts">
            {h.consistent.slice(0, 8).map((c) => (
              <li key={`${c.note}-${c.played}`}>
                <a class="link" href={`#/play/${score.id}?m=${c.measure}`}>
                  Measure {c.label}
                </a>
                : {pitchName(c.played)} where the score has {pitchName(c.expected)}, {c.times} times.
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {advice.length ? (
        <div>
          <h2>Advice you saved</h2>
          {advice.map((a) => (
            <div class="card" key={a.id}>
              <p class="piece-sub">{dateTime(a.at)}</p>
              <p style={{ whiteSpace: 'pre-wrap' }}>{a.text}</p>
            </div>
          ))}
        </div>
      ) : null}

      <h2>Recorded stretches</h2>
      <ul class="list">
        {[...records].reverse().map((r) => (
          <li class="row" key={r.segmentId}>
            <a class="row-main" href={`#/report/${r.segmentId}`}>
              <span class="piece-title">{dateTime(r.startedAt)}</span>
              <span class="piece-sub">
                {shortDuration(r.summary.durationMs)} · ♩={Math.round(r.summary.tempo.medianQpm)} · {percent(r.summary.errors.rate, 1)} wrong or missed
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
