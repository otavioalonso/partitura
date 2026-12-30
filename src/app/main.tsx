import { render } from 'preact';
import { App } from './app';
import { installBuiltins } from './library';
import { input } from './midi';
import { analyseOutdated } from './pipeline';
import { recorder, recoverSessions } from './recorder';
import './styles.css';

recorder.start();
void input.autoConnect();

// Test and automation hook: feed notes as if from a keyboard.
(window as unknown as Record<string, unknown>).__partitura = { input, recorder };

render(<App />, document.getElementById('app')!);

void (async () => {
  try {
    await installBuiltins();
    await recoverSessions();
    await analyseOutdated();
  } catch (err) {
    console.error(err);
  }
})();
