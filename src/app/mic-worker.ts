// Runs the note detector off the main thread.
import { OnsetDetector } from '../core/onsets';

let detector: OnsetDetector | null = null;

self.onmessage = (e: MessageEvent) => {
  const msg = e.data as { type: 'start'; sampleRate: number } | { type: 'audio'; samples: Float32Array };
  if (msg.type === 'start') {
    detector = new OnsetDetector(msg.sampleRate);
    return;
  }
  if (!detector) return;
  let sum = 0;
  for (let i = 0; i < msg.samples.length; i++) sum += msg.samples[i] * msg.samples[i];
  const notes = detector.process(msg.samples);
  (self as unknown as Worker).postMessage({ level: Math.sqrt(sum / msg.samples.length), notes });
};
