// Cloud account: connection settings, sign-in, and when syncing happens.
// Everything works without it; the cloud adds backup, other devices, and
// advice written by the model on a server.

import type { SupabaseClient } from '@supabase/supabase-js';
import { analyseOutdated, dataVersion, touchData } from './pipeline';
import { Store } from './store';
import { syncWith, type SyncResult } from './sync';

export interface CloudState {
  configured: boolean;
  email: string | null;
  syncing: boolean;
  lastSync: number | null;
  lastResult: SyncResult | null;
  error: string | null;
}

const KEY = 'partitura.cloud';

interface Config {
  url: string;
  anonKey: string;
}

function readConfig(): Config | null {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return c && typeof c.url === 'string' && typeof c.anonKey === 'string' && c.url && c.anonKey ? c : null;
  } catch {
    return null;
  }
}

export const cloud = new Store<CloudState>({ configured: !!readConfig(), email: null, syncing: false, lastSync: null, lastResult: null, error: null });

let clientPromise: Promise<SupabaseClient | null> | null = null;

export function cloudConfig(): Config | null {
  return readConfig();
}

async function client(): Promise<SupabaseClient | null> {
  clientPromise ??= (async () => {
    const cfg = readConfig();
    if (!cfg) return null;
    const { createClient } = await import('@supabase/supabase-js');
    const c = createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true } });
    c.auth.onAuthStateChange((_event, session) => cloud.update({ email: session?.user?.email ?? null }));
    const { data } = await c.auth.getSession();
    cloud.update({ email: data.session?.user?.email ?? null });
    return c;
  })();
  return clientPromise;
}

export async function configureCloud(url: string, anonKey: string): Promise<void> {
  const clean = url.trim().replace(/\/+$/, '');
  if (clean && anonKey.trim()) localStorage.setItem(KEY, JSON.stringify({ url: clean, anonKey: anonKey.trim() }));
  else localStorage.removeItem(KEY);
  clientPromise = null;
  cloud.update({ configured: !!readConfig(), email: null, error: null });
  await client();
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function signIn(email: string, password: string, create: boolean): Promise<string | null> {
  const c = await client();
  if (!c) return 'Enter the project address and key first.';
  cloud.update({ error: null });
  const { data, error } = create ? await c.auth.signUp({ email, password }) : await c.auth.signInWithPassword({ email, password });
  if (error) return error.message;
  if (create && !data.session) return 'Account created. Confirm it with the link in the email you were sent, then sign in.';
  void syncNow();
  return null;
}

export async function signOut(): Promise<void> {
  const c = await client();
  await c?.auth.signOut();
  cloud.update({ email: null });
}

let running: Promise<void> | null = null;

/** Sync with the cloud if signed in. Calls made while one is running share it. */
export function syncNow(): Promise<void> {
  running ??= (async () => {
    try {
      const c = await client();
      if (!c || !cloud.get().email) return;
      cloud.update({ syncing: true, error: null });
      const result = await syncWith(c);
      const pulled = Object.values(result.pulled).reduce((a, b) => a + b, 0);
      if (pulled > 0) {
        await analyseOutdated();
        touchData();
        // Analysis made on this device for the fetched recordings goes up too.
        await syncWith(c);
      }
      cloud.update({ syncing: false, lastSync: Date.now(), lastResult: result });
    } catch (err) {
      cloud.update({ syncing: false, error: message(err) });
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Sync at start, whenever something new is stored, and when the connection returns. */
export function startCloud(): void {
  void client().then(() => syncNow());
  let timer = 0;
  dataVersion.subscribe(() => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void syncNow(), 4000);
  });
  window.addEventListener('online', () => void syncNow());
}

/** Ask the server-side model for advice on a brief. Returns the text. */
export async function askAdvice(brief: string): Promise<string> {
  const c = await client();
  if (!c || !cloud.get().email) throw new Error('Sign in to the cloud account first.');
  const { data, error } = await c.functions.invoke('advice', { body: { brief } });
  if (error) {
    let detail = error.message;
    try {
      const body = await (error as { context?: Response }).context?.json();
      if (body?.error) detail = body.error;
    } catch {
      /* keep the generic message */
    }
    throw new Error(detail);
  }
  if (!data?.text) throw new Error('No advice came back.');
  return data.text as string;
}
