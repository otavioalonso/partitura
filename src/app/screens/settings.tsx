import { useEffect, useState } from 'preact/hooks';
import { pitchName } from '../format';
import { input } from '../midi';
import { settings } from '../settings';
import { useStore } from '../store';
import { exportAll } from './sessions';

export function SettingsScreen() {
  const s = useStore(input.state);
  const cfg = useStore(settings);
  const [usage, setUsage] = useState<string>('');
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const est = await navigator.storage?.estimate?.();
        if (est?.usage !== undefined) setUsage(`${(est.usage / 1048576).toFixed(1)} MB used on this device`);
        setPersisted((await navigator.storage?.persisted?.()) ?? null);
      } catch {
        /* not available */
      }
    })();
  }, []);

  let status: string;
  if (s.status === 'connected') status = `Connected: ${s.devices.join(', ')}`;
  else if (s.status === 'no-device') status = 'The browser has access, but no keyboard is plugged in or switched on.';
  else if (s.status === 'asking') status = 'Waiting for permission…';
  else if (s.status === 'denied') status = 'Access to MIDI devices was refused. Allow it for this site in the browser’s site settings, then reload.';
  else if (s.status === 'unsupported') status = 'This browser cannot talk to MIDI keyboards. Use Chrome on Android or on a computer.';
  else status = 'Not connected yet.';

  return (
    <section>
      <div class="section-head">
        <h1>Settings</h1>
      </div>

      <h2>Keyboard</h2>
      <p>{status}</p>
      {s.status === 'idle' || s.status === 'no-device' || s.status === 'denied' ? (
        <button class="btn" onClick={() => void input.connect()}>
          {s.status === 'idle' ? 'Connect keyboard' : 'Look again'}
        </button>
      ) : null}
      <div class="card">
        <div class="tile-label">Connection check: press any key</div>
        <div class="kbd-test" data-testid="last-note">
          {s.lastPitch === null ? '—' : pitchName(s.lastPitch)}
        </div>
        <div class="piece-sub num">{s.notes} notes heard since the app opened</div>
      </div>
      <p class="muted small">Use a USB cable from the keyboard’s “USB to Host” port to this device. Bluetooth also works, but its timing is less exact, which blurs the evenness measurements.</p>

      <h2>Display</h2>
      <div class="field">
        <span>Note size</span>
        <input type="range" min={24} max={90} step={2} value={cfg.scale} onChange={(e) => settings.update({ scale: Number((e.target as HTMLInputElement).value) })} />
      </div>
      <label class="field">
        <span>Smooth scrolling instead of replacing finished lines</span>
        <input type="checkbox" checked={cfg.mode === 'scroll'} disabled={cfg.eink} onChange={(e) => settings.update({ mode: (e.target as HTMLInputElement).checked ? 'scroll' : 'leapfrog' })} />
      </label>
      <label class="field">
        <span>Tint the measure being played</span>
        <input type="checkbox" checked={cfg.showPosition} onChange={(e) => settings.update({ showPosition: (e.target as HTMLInputElement).checked })} />
      </label>
      <label class="field">
        <span>Show wrong and missed notes on the score when I stop</span>
        <input type="checkbox" checked={cfg.showMarks} onChange={(e) => settings.update({ showMarks: (e.target as HTMLInputElement).checked })} />
      </label>
      <label class="field">
        <span>E-ink screen: black and white, no animation</span>
        <input type="checkbox" checked={cfg.eink} onChange={(e) => settings.update({ eink: (e.target as HTMLInputElement).checked })} />
      </label>

      <h2>Your data</h2>
      <p>
        Recordings, scores and reports are stored on this device{usage ? ` (${usage})` : ''}.
        {persisted === false ? ' The browser may clear them if the device runs low on space, so export a copy now and then.' : ''}
        {persisted === true ? ' The browser has agreed to keep them.' : ''}
      </p>
      <button
        class="btn secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await exportAll();
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Preparing…' : 'Export everything'}
      </button>
      <p class="muted small">The export is a zip with every recording as a standard MIDI file, the scores, and the analysis records.</p>
    </section>
  );
}
