// Decides which line of music the display should be on, given the follower's
// estimate. Moving on to the next line happens at once; any other move needs
// the follower to be sure and to say so twice, so the page never flickers.

import type { FollowerState } from './follower';

export class LineTracker {
  line = 0;
  private pending = -1;
  private pendingCount = 0;

  constructor(
    private readonly lineOfMeasure: ArrayLike<number>,
    private readonly measureOfEvent: ArrayLike<number>,
  ) {}

  /** The player (or the app) moved the display by hand. */
  setLine(line: number): void {
    this.line = line;
    this.pending = -1;
    this.pendingCount = 0;
  }

  lineOfEvent(event: number): number {
    return event < 0 ? this.line : this.lineOfMeasure[this.measureOfEvent[event]];
  }

  update(state: FollowerState): number {
    if (state.lost || state.event < 0) {
      this.pending = -1;
      return this.line;
    }
    const target = this.lineOfEvent(state.event);
    if (target === this.line) {
      this.pending = -1;
      this.pendingCount = 0;
      return this.line;
    }
    const natural = target === this.line + 1;
    const need = natural ? 1 : 2;
    const sure = natural ? state.lock >= 0.4 : state.lock >= 0.5 && state.confidence >= 0.55;
    if (!sure) return this.line;
    if (this.pending === target) this.pendingCount++;
    else {
      this.pending = target;
      this.pendingCount = 1;
    }
    if (this.pendingCount >= need) {
      this.line = target;
      this.pending = -1;
      this.pendingCount = 0;
    }
    return this.line;
  }
}

/**
 * Leapfrog layout: with `slots` lines visible, line L always appears in slot
 * L mod slots, so when the player moves on only the finished line is replaced
 * and the music being read never moves. Returns the line shown in each slot,
 * or -1 for an empty slot.
 */
export function leapfrogSlots(current: number, slots: number, lineCount: number): number[] {
  const out: number[] = [];
  for (let s = 0; s < slots; s++) {
    const offset = (((s - current) % slots) + slots) % slots;
    const line = current + offset;
    out.push(line < lineCount ? line : -1);
  }
  return out;
}
