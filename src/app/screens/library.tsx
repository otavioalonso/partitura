import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { HANON_FOLDER, HANON_KEYS, hanonId } from '../../core/hanon';
import { db, type ScoreRecord, type SummaryRecord } from '../db';
import { dateOnly, shortDuration } from '../format';
import { catalog, deleteScore, importScore, libraryVersion, listScores } from '../library';
import { dataVersion } from '../pipeline';
import { go } from '../router';
import { useStore } from '../store';

interface Practice {
  sessions: number;
  practisedMs: number;
  last: number;
}

function usePersistent<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  return [
    value,
    (v: T) => {
      setValue(v);
      try {
        localStorage.setItem(key, JSON.stringify(v));
      } catch {
        /* storage unavailable */
      }
    },
  ];
}

function PieceRow({ id, title, sub, practice, removable }: { id: string; title: string; sub: string; practice?: Practice; removable?: boolean }) {
  return (
    <li class="row">
      <a class="row-main" href={`#/play/${id}`}>
        <span class="piece-title">{title}</span>
        <span class="piece-sub">{sub}</span>
        <span class="piece-sub">
          {practice ? `Practised ${shortDuration(practice.practisedMs)} over ${practice.sessions} ${practice.sessions === 1 ? 'session' : 'sessions'} · last ${dateOnly(practice.last)}` : 'Not practised yet'}
        </span>
      </a>
      <div class="row-actions">
        {practice ? (
          <a class="link" href={`#/piece/${id}`}>
            Progress
          </a>
        ) : null}
        {removable ? (
          <button
            class="link danger"
            onClick={() => {
              if (confirm(`Remove "${title}" from the library? Recordings are kept.`)) void deleteScore(id);
            }}
          >
            Remove
          </button>
        ) : null}
      </div>
    </li>
  );
}

function Folder({ name, count, open, onToggle, children }: { name: string; count: string; open: boolean; onToggle: (open: boolean) => void; children: ComponentChildren }) {
  return (
    <li class="folder">
      <details open={open} onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>
          <span class="piece-title">{name}</span>
          <span class="piece-sub">{count}</span>
        </summary>
        {open ? children : null}
      </details>
    </li>
  );
}

export function Library() {
  const version = useStore(libraryVersion);
  const data = useStore(dataVersion);
  const entries = useStore(catalog);
  const [scores, setScores] = useState<ScoreRecord[] | null>(null);
  const [practice, setPractice] = useState<Map<string, Practice>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openFolders, setOpenFolders] = usePersistent<string[]>('partitura.folders', []);
  const [hanonKey, setHanonKey] = usePersistent<string>('partitura.hanonKey', 'C');
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const all = await listScores();
      const summaries: SummaryRecord[] = await (await db()).getAll('summaries');
      const map = new Map<string, Practice & { ids: Set<string> }>();
      for (const s of summaries) {
        const p = map.get(s.scoreId) ?? { sessions: 0, practisedMs: 0, last: 0, ids: new Set<string>() };
        p.ids.add(s.sessionId);
        p.sessions = p.ids.size;
        p.practisedMs += s.summary.durationMs;
        p.last = Math.max(p.last, s.startedAt);
        map.set(s.scoreId, p);
      }
      if (!live) return;
      setScores(all);
      setPractice(map);
    })();
    return () => {
      live = false;
    };
  }, [version, data]);

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setError(null);
    try {
      let last: ScoreRecord | null = null;
      for (const f of Array.from(files)) last = await importScore(f);
      if (last && files.length === 1) go(`play/${last.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const toggle = (name: string) => (open: boolean) => {
    const rest = openFolders.filter((f) => f !== name);
    setOpenFolders(open ? [...rest, name] : rest);
  };

  // Loose pieces and folders, in one alphabetical list.
  type Item = { sort: string; node: ComponentChildren };
  const items: Item[] = [];
  const inCatalog = new Map(entries.map((e) => [e.id, e]));
  const measures = (id: string) => scores?.find((s) => s.id === id)?.model.measures.length ?? inCatalog.get(id)?.measures ?? 0;

  for (const e of entries) {
    if (e.folder) continue;
    items.push({ sort: e.title, node: <PieceRow key={e.id} id={e.id} title={e.title} sub={`${e.composer} · ${e.measures} measures`} practice={practice.get(e.id)} /> });
  }
  for (const s of scores ?? []) {
    if (inCatalog.has(s.id) || s.id.startsWith('hanon-')) continue;
    items.push({
      sort: s.title,
      node: <PieceRow key={s.id} id={s.id} title={s.title} sub={`${s.composer || 'Unknown composer'} · ${s.model.measures.length} measures`} practice={practice.get(s.id)} removable={s.origin === 'import'} />,
    });
  }
  const folders = [...new Set(entries.filter((e) => e.folder).map((e) => e.folder as string))];
  for (const name of folders) {
    const members = entries.filter((e) => e.folder === name).sort((a, b) => a.order - b.order);
    const isHanon = name === HANON_FOLDER;
    const open = openFolders.includes(name);
    items.push({
      sort: name,
      node: (
        <Folder key={name} name={name} count={isHanon ? `${members.length} exercises, in any major key` : `${members.length} movements`} open={open} onToggle={toggle(name)}>
          {isHanon ? (
            <label class="field folder-field">
              <span>Key</span>
              <select class="pick" value={hanonKey} onChange={(e) => setHanonKey((e.target as HTMLSelectElement).value)}>
                {HANON_KEYS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <ul class="list nested">
            {members.map((e) => {
              const id = isHanon && e.hanon ? hanonId(e.hanon, hanonKey) : e.id;
              const title = isHanon && e.hanon ? `Exercise ${e.hanon}` : e.title.includes(': ') ? e.title.slice(e.title.indexOf(': ') + 2) : e.title;
              const sub = isHanon ? `${HANON_KEYS.find((k) => k.id === hanonKey)?.name ?? ''} · ${e.measures} measures` : `${measures(e.id)} measures`;
              return <PieceRow key={id} id={id} title={title} sub={sub} practice={practice.get(id)} />;
            })}
          </ul>
        </Folder>
      ),
    });
  }
  items.sort((a, b) => a.sort.localeCompare(b.sort, undefined, { numeric: true }));

  return (
    <section>
      <div class="section-head">
        <h1>Library</h1>
        <button class="btn" disabled={busy} onClick={() => fileInput.current?.click()}>
          {busy ? 'Adding…' : 'Add score'}
        </button>
        <input ref={fileInput} type="file" hidden multiple accept=".musicxml,.xml,.mxl,.mei" onChange={(e) => void onFiles((e.target as HTMLInputElement).files)} />
      </div>
      {error ? <p class="notice bad">{error}</p> : null}
      {scores === null || (!items.length && !entries.length) ? <p class="muted">Loading the library…</p> : null}
      <ul class="list">{items.map((i) => i.node)}</ul>
      <p class="muted small">Scores can be added as MusicXML (.musicxml, .xml, .mxl) or MEI files.</p>
    </section>
  );
}
