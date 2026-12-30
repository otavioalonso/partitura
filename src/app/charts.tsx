// Charts for the reports. One measure per chart, one hue, thin marks, a
// crosshair readout on hover or touch, and a table of the same numbers.

import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

export interface ChartPoint {
  x: number;
  y: number;
  lo?: number;
  hi?: number;
}

function useWidth(): [preact.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setW(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function niceTicks(min: number, max: number, count = 4): number[] {
  if (!(max > min)) {
    const pad = Math.abs(min) * 0.1 || 1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / count;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.999; v += step) ticks.push(Number(v.toFixed(10)));
  return ticks;
}

export interface LineChartProps {
  /** Each segment is drawn as its own line; all share one colour and meaning. */
  segments: ChartPoint[][];
  label: string;
  xLabel: (x: number) => string;
  yLabel: (y: number) => string;
  xTitle?: string;
  reference?: { y: number; label: string };
  height?: number;
  markers?: boolean;
  /** Start the value axis at zero (for rates and counts). */
  zero?: boolean;
  xTicks?: number[];
  onPick?: (x: number) => void;
}

export function LineChart(p: LineChartProps) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const height = p.height ?? 190;
  const all = p.segments.flat();
  if (!all.length) return <p class="muted small">Not enough data yet.</p>;

  const m = { l: 46, r: 14, t: 12, b: 34 };
  const xs = all.map((d) => d.x);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const ys = all.flatMap((d) => [d.y, d.lo ?? d.y, d.hi ?? d.y]);
  if (p.reference) ys.push(p.reference.y);
  const ticks = niceTicks(p.zero ? 0 : Math.min(...ys), Math.max(...ys));
  const y0 = ticks[0];
  const y1 = ticks[ticks.length - 1];
  const iw = Math.max(10, width - m.l - m.r);
  const ih = height - m.t - m.b;
  const sx = (x: number) => m.l + (x1 > x0 ? ((x - x0) / (x1 - x0)) * iw : iw / 2);
  const sy = (y: number) => m.t + ih - ((y - y0) / (y1 - y0)) * ih;

  const distinctX = [...new Set(xs)].sort((a, b) => a - b);
  const maxLabels = Math.max(2, Math.floor(iw / 56));
  const stride = Math.max(1, Math.ceil(distinctX.length / maxLabels));
  const xTicks = p.xTicks ?? distinctX.filter((_, i) => i % stride === 0);

  const pick = (clientX: number, target: Element) => {
    const rect = target.getBoundingClientRect();
    const px = clientX - rect.left;
    let best = distinctX[0];
    for (const x of distinctX) if (Math.abs(sx(x) - px) < Math.abs(sx(best) - px)) best = x;
    setHover(best);
  };
  const at = hover === null ? [] : all.filter((d) => d.x === hover);

  return (
    <div class="viz" ref={ref}>
      {width > 0 ? (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={p.label}
          onPointerMove={(e) => pick(e.clientX, e.currentTarget)}
          onPointerDown={(e) => pick(e.clientX, e.currentTarget)}
          onPointerLeave={() => setHover(null)}
          onClick={() => hover !== null && p.onPick?.(hover)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.l} x2={m.l + iw} y1={sy(t)} y2={sy(t)} class="viz-grid" />
              <text x={m.l - 8} y={sy(t)} class="viz-tick" text-anchor="end" dominant-baseline="middle">
                {p.yLabel(t)}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} x={sx(t)} y={m.t + ih + 16} class="viz-tick" text-anchor={x1 > x0 && t === x1 ? 'end' : x1 > x0 && t === x0 ? 'start' : 'middle'}>
              {p.xLabel(t)}
            </text>
          ))}
          {p.xTitle ? (
            <text x={m.l + iw / 2} y={height - 3} class="viz-tick" text-anchor="middle">
              {p.xTitle}
            </text>
          ) : null}
          {p.reference ? (
            <g>
              <line x1={m.l} x2={m.l + iw} y1={sy(p.reference.y)} y2={sy(p.reference.y)} class="viz-ref" />
              <text x={m.l + iw} y={sy(p.reference.y) - 5} class="viz-tick" text-anchor="end">
                {p.reference.label}
              </text>
            </g>
          ) : null}
          {hover !== null ? <line x1={sx(hover)} x2={sx(hover)} y1={m.t} y2={m.t + ih} class="viz-cross" /> : null}
          {p.segments.map((seg, i) => (
            <g key={i}>
              {seg.map((d) => (d.lo !== undefined && d.hi !== undefined ? <line key={`e${d.x}`} x1={sx(d.x)} x2={sx(d.x)} y1={sy(d.lo)} y2={sy(d.hi)} class="viz-range" /> : null))}
              {seg.length > 1 ? <polyline points={seg.map((d) => `${sx(d.x).toFixed(1)},${sy(d.y).toFixed(1)}`).join(' ')} class="viz-line" /> : null}
              {p.markers || seg.length === 1 ? seg.map((d) => <circle key={`m${d.x}`} cx={sx(d.x)} cy={sy(d.y)} r={4} class="viz-dot" />) : null}
            </g>
          ))}
          {at.map((d, i) => (
            <circle key={i} cx={sx(d.x)} cy={sy(d.y)} r={5} class="viz-dot" />
          ))}
        </svg>
      ) : null}
      {hover !== null && at.length ? (
        <div class="viz-tip" style={{ left: `${Math.min(Math.max(sx(hover), 70), width - 70)}px` }}>
          <span class="viz-tip-title">{p.xLabel(hover)}</span>
          {at.map((d, i) => (
            <span key={i} class="viz-tip-row">
              <span class="viz-key" />
              <strong>{p.yLabel(d.y)}</strong>
              {d.lo !== undefined && d.hi !== undefined ? ` (${p.yLabel(d.lo)}–${p.yLabel(d.hi)})` : ''}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Sequential blue ramp, light to dark, with the ink to print on each step. */
const RAMP = [
  { max: 0, fill: '#cce3fd', ink: '#0b0b0b', name: 'no errors' },
  { max: 0.05, fill: '#84b9f3', ink: '#0b0b0b', name: 'under 5%' },
  { max: 0.1, fill: '#338ced', ink: '#ffffff', name: '5–10%' },
  { max: 0.2, fill: '#1b64be', ink: '#ffffff', name: '10–20%' },
  { max: Infinity, fill: '#0e3d7e', ink: '#ffffff', name: 'over 20%' },
];

export interface StripCell {
  label: string;
  /** Null when the measure was not played. */
  rate: number | null;
  detail: string;
  href?: string;
}

/** One cell per measure, shaded by error rate. */
export function HeatStrip({ cells, label }: { cells: StripCell[]; label: string }) {
  const [tip, setTip] = useState<number | null>(null);
  return (
    <div class="viz">
      <div class="strip" role="img" aria-label={label}>
        {cells.map((c, i) => {
          const step = c.rate === null ? null : RAMP.find((r) => (c.rate as number) <= r.max)!;
          const style = step ? { background: step.fill, color: step.ink } : undefined;
          const props = {
            class: `cell ${step ? '' : 'cell-empty'} ${tip === i ? 'cell-on' : ''}`,
            style,
            onPointerEnter: () => setTip(i),
            onPointerLeave: () => setTip((t) => (t === i ? null : t)),
            onFocus: () => setTip(i),
            onBlur: () => setTip(null),
            'aria-label': `Measure ${c.label}: ${c.detail}`,
          };
          return c.href ? (
            <a key={i} href={c.href} {...props}>
              {c.label}
            </a>
          ) : (
            <span key={i} tabIndex={0} {...props}>
              {c.label}
            </span>
          );
        })}
      </div>
      <div class="strip-foot">
        <div class="strip-legend" aria-hidden="true">
          {RAMP.map((r) => (
            <span key={r.name}>
              <i style={{ background: r.fill }} />
              {r.name}
            </span>
          ))}
          <span>
            <i class="cell-empty" />
            not played
          </span>
        </div>
        <div class="strip-tip">{tip !== null ? `Measure ${cells[tip].label}: ${cells[tip].detail}` : 'Wrong or missed notes per measure. Tap a measure to open the score there.'}</div>
      </div>
    </div>
  );
}

export function Tile({ label, value, sub }: { label: string; value: ComponentChildren; sub?: ComponentChildren }) {
  return (
    <div class="tile">
      <div class="tile-label">{label}</div>
      <div class="tile-value num">{value}</div>
      {sub ? <div class="tile-sub">{sub}</div> : null}
    </div>
  );
}

export function TableView({ head, rows }: { head: string[]; rows: Array<Array<string | number>> }) {
  return (
    <details class="table-view">
      <summary>Show as table</summary>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              {head.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j} class={typeof c === 'number' ? 'num' : ''}>
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
