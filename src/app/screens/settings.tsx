import { useEffect, useState } from 'preact/hooks';
import { cloud, cloudConfig, configureCloud, signIn, signOut, syncNow } from '../cloud';
import { dateTime, pitchName } from '../format';
import { mic } from '../mic';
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

      <MicSection />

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

      <CloudSection />
    </section>
  );
}

function CloudSection() {
  const c = useStore(cloud);
  const saved = cloudConfig();
  const [url, setUrl] = useState(saved?.url ?? '');
  const [key, setKey] = useState(saved?.anonKey ?? '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const enter = async (create: boolean) => {
    setBusy(true);
    setNote(await signIn(email.trim(), password, create));
    setBusy(false);
  };
  const total = (r: Record<string, number> | undefined) => (r ? Object.values(r).reduce((a, b) => a + b, 0) : 0);

  return (
    <div>
      <h2>Cloud backup and other devices</h2>
      <p class="muted small">
        Optional. With your own Supabase project, recordings are backed up, shared between your devices, and practice advice can be requested with one tap. Setup steps are in the project’s README.
      </p>
      <div class="field">
        <span>Project address</span>
        <input class="text" type="url" placeholder="https://xxxx.supabase.co" value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
      </div>
      <div class="field">
        <span>Publishable (anon) key</span>
        <input class="text" type="text" value={key} onInput={(e) => setKey((e.target as HTMLInputElement).value)} />
      </div>
      <div class="actions">
        <button class="btn secondary" onClick={() => void configureCloud(url, key)}>
          Save
        </button>
      </div>
      {c.configured && !c.email ? (
        <div>
          <div class="field">
            <span>Email</span>
            <input class="text" type="email" autocomplete="username" value={email} onInput={(e) => setEmail((e.target as HTMLInputElement).value)} />
          </div>
          <div class="field">
            <span>Password</span>
            <input class="text" type="password" autocomplete="current-password" value={password} onInput={(e) => setPassword((e.target as HTMLInputElement).value)} />
          </div>
          <div class="actions">
            <button class="btn" disabled={busy || !email || !password} onClick={() => void enter(false)}>
              Sign in
            </button>
            <button class="btn secondary" disabled={busy || !email || password.length < 8} onClick={() => void enter(true)}>
              Create account
            </button>
          </div>
        </div>
      ) : null}
      {note ? <p class="notice">{note}</p> : null}
      {c.email ? (
        <div>
          <p>
            Signed in as {c.email}. {c.syncing ? 'Syncing…' : c.lastSync ? `Last synced ${dateTime(c.lastSync)}: ${total(c.lastResult?.pushed)} sent, ${total(c.lastResult?.pulled)} received.` : 'Not synced yet.'}
          </p>
          <div class="actions">
            <button class="btn secondary" disabled={c.syncing} onClick={() => void syncNow()}>
              Sync now
            </button>
            <button class="link" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      ) : null}
      {c.error ? <p class="notice bad">Syncing failed: {c.error}</p> : null}
    </div>
  );
}

function MicSection() {
  const m = useStore(mic.state);
  let status: string;
  if (m.status === 'listening') status = 'Listening. Play a note: it should appear in the connection check above.';
  else if (m.status === 'asking') status = 'Waiting for permission…';
  else if (m.status === 'denied') status = 'Microphone access was refused. Allow it for this site in the browser’s site settings.';
  else if (m.status === 'unsupported') status = 'This browser cannot listen through the microphone.';
  else if (m.status === 'failed') status = `The microphone could not be started${m.error ? `: ${m.error}` : '.'}`;
  else status = 'Off.';
  return (
    <div>
      <h2>Microphone</h2>
      <p class="muted small">
        Without a MIDI connection, the app can follow by listening. Put the device on the piano’s music stand. Following and page turning work; wrong notes, loudness and fine timing cannot be heard reliably, so reports from microphone sessions are approximate and marked as such.
      </p>
      <p>{status}</p>
      {m.status === 'listening' ? (
        <div class="meter" role="img" aria-label="Input level">
          <span style={{ width: `${Math.round(m.level * 100)}%` }} />
        </div>
      ) : null}
      <div class="actions">
        {m.status === 'listening' ? (
          <button class="btn secondary" onClick={() => mic.stop()}>
            Stop listening
          </button>
        ) : m.status !== 'unsupported' ? (
          <button class="btn" disabled={m.status === 'asking'} onClick={() => void mic.start()}>
            Listen through the microphone
          </button>
        ) : null}
      </div>
    </div>
  );
}
