import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { leapfrogSlots } from '../../core/display';
import type { ScoreRecord } from '../db';
import { playDemo, type DemoHandle } from '../demo';
import { engrave, type Engraving } from '../engrave';
import { openScore } from '../library';
import { mic } from '../mic';
import { input } from '../midi';
import { Practice, type PracticeState } from '../practice';
import { recorder } from '../recorder';
import { go } from '../router';
import { settings } from '../settings';
import { useStore } from '../store';

const TOOLBAR = 40;

export function Play({ scoreId, startMeasure }: { scoreId: string; startMeasure: number }) {
  const cfg = useStore(settings);
  const rec = useStore(recorder.state);
  const micState = useStore(mic.state);
  const [record, setRecord] = useState<ScoreRecord | null>(null);
  const [engraving, setEngraving] = useState<Engraving | null>(null);
  const [practice, setPractice] = useState<Practice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [menu, setMenu] = useState(false);
  const [demo, setDemo] = useState<DemoHandle | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const practiceRef = useRef<Practice | null>(null);

  useEffect(() => {
    let live = true;
    openScore(scoreId)
      .then((r) => {
        if (!live) return;
        if (r) setRecord(r);
        else setError('This score is not in the library.');
      })
      .catch((err) => live && setError(err instanceof Error ? err.message : String(err)));
    recorder.setOpenSheet(scoreId);
    return () => {
      live = false;
      recorder.setOpenSheet(null);
      practiceRef.current?.dispose();
      practiceRef.current = null;
    };
  }, [scoreId]);

  // Keep the screen awake while a sheet is open.
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    const acquire = async () => {
      try {
        lock = (await navigator.wakeLock?.request('screen')) ?? null;
      } catch {
        /* not allowed right now */
      }
    };
    void acquire();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void acquire();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release();
    };
  }, []);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Lay the score out for this screen and note size.
  useEffect(() => {
    if (!record || size.w < 50) return;
    let live = true;
    const timer = window.setTimeout(async () => {
      try {
        const e = await engrave(record.id, record.data, record.model, size.w, cfg.scale);
        if (!live) return;
        if (!e.lines.length) throw new Error('This score has no music to show.');
        setEngraving(e);
        if (!practiceRef.current) {
          const p = new Practice(record.model, e, record.id);
          practiceRef.current = p;
          if (startMeasure >= 0) p.goToMeasure(startMeasure);
          setPractice(p);
        } else practiceRef.current.setEngraving(e);
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : String(err));
      }
    }, 120);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [record, size.w, cfg.scale]);

  // A link to another measure of the piece that is already open.
  useEffect(() => {
    if (startMeasure >= 0) practiceRef.current?.goToMeasure(startMeasure);
  }, [startMeasure]);

  useEffect(() => () => demo?.stop(), [demo]);

  const toggleDemo = () => {
    if (demo) {
      demo.stop();
      setDemo(null);
      return;
    }
    if (!record) return;
    const handle = playDemo(record.model, cfg.demoProfile);
    setDemo(handle);
    void handle.done.then(() => setDemo((d) => (d === handle ? null : d)));
  };

  const finish = async () => {
    setMenu(false);
    demo?.stop();
    const id = await recorder.end();
    if (id) go(`session/${id}`);
  };

  return (
    <div class="play">
      <div class="playbar" style={{ height: `${TOOLBAR}px` }}>
        <a class="bar-btn" href="#/" aria-label="Back to library">
          ‹
        </a>
        <div class="bar-title">{record?.title ?? ''}</div>
        {practice ? <Status practice={practice} /> : <div class="bar-status" />}
        <button class="bar-btn text" onClick={toggleDemo} disabled={!practice}>
          {demo ? 'Stop demo' : 'Demo'}
        </button>
        <button class="bar-btn" aria-label="Smaller notes" onClick={() => settings.update({ scale: Math.max(24, cfg.scale - 4) })}>
          −
        </button>
        <button class="bar-btn" aria-label="Larger notes" onClick={() => settings.update({ scale: Math.min(90, cfg.scale + 4) })}>
          +
        </button>
        <button class="bar-btn" aria-label="More" onClick={() => setMenu(!menu)}>
          ⋯
        </button>
      </div>
      {menu ? (
        <div class="menu" onClick={() => setMenu(false)}>
          <div class="menu-card" onClick={(e) => e.stopPropagation()}>
            <button disabled={!rec.recording} onClick={() => void finish()}>
              Finish session and see the report
            </button>
            <button
              onClick={() => {
                practice?.clear();
                setMenu(false);
              }}
            >
              Clear marks
            </button>
            {micState.status !== 'unsupported' ? (
              <label>
                <input type="checkbox" checked={micState.status === 'listening'} onChange={(e) => ((e.target as HTMLInputElement).checked ? void mic.start() : mic.stop())} />
                Listen through the microphone
              </label>
            ) : null}
            <label>
              <input type="checkbox" checked={cfg.mode === 'scroll'} disabled={cfg.eink} onChange={(e) => settings.update({ mode: (e.target as HTMLInputElement).checked ? 'scroll' : 'leapfrog' })} />
              Smooth scrolling instead of line replacement
            </label>
            <label>
              <input type="checkbox" checked={cfg.showPosition} onChange={(e) => settings.update({ showPosition: (e.target as HTMLInputElement).checked })} />
              Tint the measure being played
            </label>
            <label>
              <input type="checkbox" checked={cfg.showMarks} onChange={(e) => settings.update({ showMarks: (e.target as HTMLInputElement).checked })} />
              Show wrong and missed notes when I stop
            </label>
            <label>
              <input type="checkbox" checked={cfg.eink} onChange={(e) => settings.update({ eink: (e.target as HTMLInputElement).checked })} />
              E-ink screen (no animation, black and white)
            </label>
            <label>
              Demo pianist
              <select value={cfg.demoProfile} onChange={(e) => settings.update({ demoProfile: (e.target as HTMLSelectElement).value })}>
                <option value="clean">plays cleanly</option>
                <option value="expressive">plays with rubato</option>
                <option value="typical">practises with mistakes and restarts</option>
                <option value="rough">struggles</option>
                <option value="rightHand">right hand only</option>
                <option value="leftHand">left hand only</option>
              </select>
            </label>
          </div>
        </div>
      ) : null}
      <div class="stage" ref={stage}>
        {error ? <p class="notice bad">{error}</p> : null}
        {!error && (!engraving || !practice) ? <p class="muted center">Preparing the score…</p> : null}
        {engraving && practice ? <Sheet engraving={engraving} practice={practice} height={size.h} /> : null}
      </div>
    </div>
  );
}

function Status({ practice }: { practice: Practice }) {
  const s = useStore(practice.state);
  const source = useStore(input.state);
  let text: string;
  let tone = '';
  if (s.heard === 0) text = 'Listening — start anywhere';
  else if (s.lost || (s.playing && s.lock < 0.3 && s.heard > 6)) {
    text = 'Lost the place — keep playing or tap a line';
    tone = 'warn';
  } else if (!s.playing && s.summary && source.mic) {
    text = `Paused at m. ${s.measure >= 0 ? practice.score.measures[s.measure].label : '–'}`;
  } else if (!s.playing && s.summary) {
    const e = s.summary.errors;
    text = e.wrong + e.missed === 0 ? 'No wrong or missed notes' : `${e.wrong} wrong · ${e.missed} missed`;
    tone = e.wrong + e.missed === 0 ? 'good' : '';
  } else {
    const label = s.measure >= 0 ? practice.score.measures[s.measure].label : '–';
    const hand = s.hands[1] < 0.3 ? ' · right hand' : s.hands[0] < 0.3 ? ' · left hand' : '';
    text = `m. ${label} · ♩=${s.qpm ? Math.round(s.qpm) : '–'}${hand}`;
  }
  return (
    <div class={`bar-status ${tone}`} data-testid="status">
      {text}
    </div>
  );
}

function Sheet({ engraving, practice, height }: { engraving: Engraving; practice: Practice; height: number }) {
  const s = useStore(practice.state);
  const cfg = useStore(settings);
  const root = useRef<HTMLDivElement>(null);
  const lines = engraving.lines;

  // As many lines as fit, allowing a slight squeeze.
  const slots = Math.max(1, Math.min(lines.length, Math.floor(height / (engraving.lineHeight * 0.9))));
  const slotH = Math.max(40, height / slots);
  const scroll = cfg.mode === 'scroll' && !cfg.eink && slots > 1;
  const line = Math.max(0, Math.min(lines.length - 1, s.line));

  const shown = useMemo(() => {
    if (!scroll) return leapfrogSlots(line, slots, lines.length);
    const first = Math.max(0, line - 1);
    const out: number[] = [];
    for (let l = first; l <= Math.min(lines.length - 1, line + slots); l++) out.push(l);
    return out;
  }, [scroll, line, slots, lines.length]);

  const marksKey = cfg.showMarks && !s.playing ? s.marks : null;
  const currentMeasureId = cfg.showPosition && s.measure >= 0 && !s.lost ? practice.score.measures[s.measure].id : null;

  // Draw the position tint and the marks straight into the engraving.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    el.querySelectorAll('.here').forEach((n) => n.remove());
    if (currentMeasureId) {
      const m = el.querySelector<SVGGraphicsElement>(`#${CSS.escape(currentMeasureId)}`);
      const svg = m?.closest('svg');
      if (m && svg) {
        const b = m.getBBox();
        const vb = svg.viewBox.baseVal;
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('class', 'here');
        rect.setAttribute('x', String(b.x));
        rect.setAttribute('y', String(vb.y));
        rect.setAttribute('width', String(b.width));
        rect.setAttribute('height', String(vb.height));
        svg.insertBefore(rect, svg.firstChild);
      }
    }
    el.querySelectorAll('.mark-wrong, .mark-missed').forEach((n) => n.classList.remove('mark-wrong', 'mark-missed'));
    if (marksKey) {
      for (const [id, outcome] of marksKey) {
        el.querySelector(`#${CSS.escape(id)}`)?.classList.add(outcome === 'wrong' ? 'mark-wrong' : 'mark-missed');
      }
    }
  }, [shown.join(','), currentMeasureId, marksKey, slotH]);

  // Page-turn keys and pedals, and swipes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (['PageDown', 'ArrowDown', 'ArrowRight', ' '].includes(e.key)) {
        e.preventDefault();
        practice.goToLine(practice.state.get().line + 1);
      } else if (['PageUp', 'ArrowUp', 'ArrowLeft'].includes(e.key)) {
        e.preventDefault();
        practice.goToLine(practice.state.get().line - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [practice]);

  const touch = useRef<{ y: number; x: number } | null>(null);
  const onTouchStart = (e: TouchEvent) => {
    touch.current = { y: e.touches[0].clientY, x: e.touches[0].clientX };
  };
  const onTouchEnd = (e: TouchEvent) => {
    const start = touch.current;
    touch.current = null;
    if (!start) return;
    const dy = e.changedTouches[0].clientY - start.y;
    const dx = e.changedTouches[0].clientX - start.x;
    const d = Math.abs(dy) > Math.abs(dx) ? dy : dx;
    if (Math.abs(d) < 50) return;
    e.preventDefault();
    practice.goToLine(practice.state.get().line + (d < 0 ? 1 : -1));
  };

  const offset = scroll ? Math.max(0, (shown.indexOf(line) - 1 + s.progress) * slotH) : 0;

  return (
    <div
      class={`sheet ${scroll ? 'sheet-scroll' : 'sheet-leapfrog'} ${s.playing ? 'is-playing' : 'is-paused'}`}
      ref={root}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      data-line={line}
      data-measure={s.measure}
      data-slots={slots}
    >
      <div class="sheet-inner" style={scroll ? { transform: `translateY(${-offset}px)` } : undefined}>
        {shown.map((l, i) => (
          <div
            key={scroll ? `l${l}` : `s${i}`}
            class={`slot ${l === line ? 'active' : ''} ${l === line + 1 ? 'next' : ''}`}
            style={{ height: `${slotH}px` }}
            data-line={l}
            onClick={() => l >= 0 && practice.goToLine(l)}
          >
            {l >= 0 ? <div class="line" dangerouslySetInnerHTML={{ __html: lines[l].html }} /> : <div class="line end">End</div>}
          </div>
        ))}
      </div>
    </div>
  );
}
