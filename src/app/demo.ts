// Demo pianist: plays a simulated practice session of the open piece through
// the same input path as a real keyboard, to show and test the following.

import { SIM_PROFILES, simulate, type SimOptions } from '../core/simulate';
import type { ScoreModel } from '../core/types';
import { input } from './midi';

export interface DemoHandle {
  stop(): void;
  done: Promise<void>;
}

export function playDemo(score: ScoreModel, profile: string, options: Partial<SimOptions> = {}, speed = 1): DemoHandle {
  const sim = simulate(score, { ...SIM_PROFILES[profile], seed: Math.floor(Math.random() * 1e6), ...options });
  const start = performance.now() + 300;
  let i = 0;
  let timer = 0;
  let stopped = false;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  input.state.update({ demo: true });

  const offs: Array<{ t: number; pitch: number }> = [];
  const tick = () => {
    if (stopped) return;
    const now = performance.now();
    const elapsed = (now - start) * speed;
    while (i < sim.notes.length && sim.notes[i].t <= elapsed) {
      const n = sim.notes[i++];
      const t = start + n.t / speed;
      input.inject({ t, type: 0x90, a: n.pitch, b: n.vel });
      offs.push({ t: t + 180 / speed, pitch: n.pitch });
    }
    while (offs.length && offs[0].t <= now) {
      const o = offs.shift()!;
      input.inject({ t: o.t, type: 0x80, a: o.pitch, b: 0 });
    }
    if (i >= sim.notes.length && !offs.length) {
      stopped = true;
      input.state.update({ demo: false });
      finish();
      return;
    }
    timer = window.setTimeout(tick, 8);
  };
  timer = window.setTimeout(tick, 8);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      window.clearTimeout(timer);
      for (const o of offs) input.inject({ t: performance.now(), type: 0x80, a: o.pitch, b: 0 });
      input.state.update({ demo: false });
      finish();
    },
    done,
  };
}

/**
 * Feeds a whole simulated session at once, with the timestamps it would have
 * had if played live. Used by the automated tests and for trying the reports.
 */
export function injectDemo(score: ScoreModel, profile: string, options: Partial<SimOptions> = {}): number {
  const sim = simulate(score, { ...SIM_PROFILES[profile], ...options });
  const base = performance.now();
  const events: Array<{ t: number; type: number; a: number; b: number }> = [];
  for (const n of sim.notes) {
    events.push({ t: base + n.t, type: 0x90, a: n.pitch, b: n.vel });
    events.push({ t: base + n.t + 170, type: 0x80, a: n.pitch, b: 0 });
  }
  events.sort((x, y) => x.t - y.t);
  for (const e of events) input.inject(e);
  return sim.notes.length;
}
