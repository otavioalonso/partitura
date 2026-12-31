// Writes a short piano recording of a library piece, for testing the microphone path.
//   tsx scripts/make-test-audio.ts <source score> <out.wav> [measures]
import { simulate } from '../src/core/simulate';
import { renderPiano, withDurations, writeWav } from './audio';
import { loadScoreFile } from './toolkit';

const [source, out, measures] = process.argv.slice(2);
const score = await loadScoreFile(source);
const sim = simulate(score, { seed: 3, maxMeasures: Number(measures ?? 6) });
withDurations(sim.notes, (n) => (n.truthNote >= 0 ? score.notes[n.truthNote].staff : 1));
const audio = renderPiano(sim.notes, { phoneMic: true, noiseDb: 40 });
writeWav(out, audio.samples, audio.sampleRate);
console.log(`${out}: ${(audio.samples.length / audio.sampleRate).toFixed(1)} s, last measure ${score.events[sim.notes[sim.notes.length - 1].truthEvent].measure + 1}`);
