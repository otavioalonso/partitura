import { render } from 'preact';
import { App } from './app';
import { startCloud } from './cloud';
import { injectDemo } from './demo';
import { installBuiltins, openScore, upgradeModels } from './library';
import { mic } from './mic';
import { input } from './midi';
import { analyseOutdated } from './pipeline';
import { recorder, recoverSessions } from './recorder';
import './styles.css';

recorder.start();
void input.autoConnect();
void mic.resume();

// Test and automation hook: feed notes as if from a keyboard.
(window as unknown as Record<string, unknown>).__partitura = {
  input,
  recorder,
  mic,
  /** Play a whole simulated session of a library piece at once. */
  async injectDemo(scoreId: string, profile = 'typical', options = {}) {
    const score = await openScore(scoreId);
    return score ? injectDemo(score.model, profile, options) : 0;
  },
};

render(<App />, document.getElementById('app')!);

void (async () => {
  try {
    await installBuiltins();
    await upgradeModels();
    await recoverSessions();
    await analyseOutdated();
    startCloud();
  } catch (err) {
    console.error(err);
  }
})();
