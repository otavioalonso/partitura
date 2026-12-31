import type { ComponentChildren } from 'preact';
import { Library } from './screens/library';
import { PieceHistory } from './screens/piece';
import { Play } from './screens/play';
import { Report } from './screens/report';
import { SessionView, Sessions } from './screens/sessions';
import { SettingsScreen } from './screens/settings';
import { input } from './midi';
import { recorder } from './recorder';
import { go, useRoute } from './router';
import { useStore } from './store';

export function App() {
  const route = useRoute();
  if (route.name === 'play') return <Play key={route.param} scoreId={route.param} startMeasure={Number(route.query.get('m') ?? -1)} />;
  let screen: ComponentChildren;
  let tab = route.name;
  switch (route.name) {
    case 'sessions':
      screen = <Sessions />;
      break;
    case 'session':
      screen = <SessionView key={route.param} sessionId={route.param} />;
      tab = 'sessions';
      break;
    case 'report':
      screen = <Report key={route.param} segmentId={route.param} />;
      tab = 'sessions';
      break;
    case 'piece':
      screen = <PieceHistory key={route.param} scoreId={route.param} />;
      tab = 'library';
      break;
    case 'settings':
      screen = <SettingsScreen />;
      break;
    default:
      screen = <Library />;
      tab = 'library';
  }
  return (
    <div class="shell">
      <header class="topbar">
        <a class="brand" href="#/">Partitura</a>
        <KeyboardChip />
      </header>
      <main class="content">{screen}</main>
      <nav class="tabs" aria-label="Sections">
        <a href="#/" class={tab === 'library' ? 'on' : ''}>Library</a>
        <a href="#/sessions" class={tab === 'sessions' ? 'on' : ''}>Sessions</a>
        <a href="#/settings" class={tab === 'settings' ? 'on' : ''}>Settings</a>
      </nav>
    </div>
  );
}

export function KeyboardChip() {
  const s = useStore(input.state);
  const rec = useStore(recorder.state);
  let label: string;
  let tone = 'idle';
  if (s.demo) {
    label = 'Demo pianist playing';
    tone = 'ok';
  } else if (s.mic) {
    label = 'Listening by microphone';
    tone = 'ok';
  } else if (s.status === 'connected') {
    label = s.devices[0] ?? 'Keyboard connected';
    tone = 'ok';
  } else if (s.status === 'no-device') label = 'No keyboard found';
  else if (s.status === 'asking') label = 'Connecting…';
  else if (s.status === 'denied') label = 'Keyboard access blocked';
  else if (s.status === 'unsupported') label = 'Keyboard not supported here';
  else label = 'Connect keyboard';
  const onClick = () => {
    if (!s.mic && (s.status === 'idle' || s.status === 'no-device')) void input.connect();
    else go('settings');
  };
  return (
    <button class={`chip chip-${tone}`} onClick={onClick}>
      <span class="dot" />
      {label}
      {rec.recording ? <span class="rec">● {rec.notes}</span> : null}
    </button>
  );
}
