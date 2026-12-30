// Display and practice preferences, kept on the device.
import { Store } from './store';

export interface Settings {
  /** Note size in percent. Larger notes mean fewer measures per line. */
  scale: number;
  /** How the music advances. */
  mode: 'leapfrog' | 'scroll';
  /** Black and white, no animation: for e-ink screens. */
  eink: boolean;
  /** Tint the measure being played. */
  showPosition: boolean;
  /** Show wrong and missed notes on the score when playing stops. */
  showMarks: boolean;
  /** Practice style of the demo pianist. */
  demoProfile: string;
}

const DEFAULTS: Settings = { scale: 42, mode: 'leapfrog', eink: false, showPosition: true, showMarks: true, demoProfile: 'typical' };
const KEY = 'partitura.settings';

function load(): Settings {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings = new Store<Settings>(load());
settings.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
  document.documentElement.classList.toggle('eink', s.eink);
});
if (typeof document !== 'undefined') document.documentElement.classList.toggle('eink', settings.get().eink);
