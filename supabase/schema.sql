-- Partitura cloud tables. Run this once in the Supabase SQL editor.
--
-- The layers, from fact to guess:
--   sessions     what was played, exactly as recorded (never changes)
--   scores       the sheet music library
--   segments     which stretch of a session is which piece (only the player's own decisions are stored)
--   corrections  "the score is wrong here" and similar overrides
--   advice       every suggestion that was given, with the findings it was based on
--   summaries    analysis results, kept for convenience; they can always be rebuilt from the layers above
--
-- Every row belongs to the signed-in user and nobody else can read or change it.

create or replace function public.touch_synced_at() returns trigger
language plpgsql as $$
begin
  new.synced_at := clock_timestamp();
  return new;
end $$;

create table if not exists public.scores (
  user_id uuid not null default auth.uid(),
  id text not null,
  title text not null default '',
  composer text not null default '',
  origin text not null default 'import',
  format text not null default '',
  data text not null,            -- the score as an MEI document
  model jsonb not null,          -- the event model extracted from it
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  synced_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.sessions (
  user_id uuid not null default auth.uid(),
  id text not null,
  started_at timestamptz not null,
  duration_ms double precision not null default 0,
  note_count integer not null default 0,
  device text not null default '',
  notes bytea not null,          -- the recording as a standard MIDI file
  events jsonb not null default '[]'::jsonb,  -- sheet opened, line shown, and so on
  updated_at timestamptz not null default now(),
  synced_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.segments (
  user_id uuid not null default auth.uid(),
  id text not null,
  session_id text not null,
  started_at timestamptz not null,
  start_ms double precision not null,
  end_ms double precision not null,
  note_count integer not null default 0,
  kind text not null default 'unknown',
  score_id text,
  provenance jsonb not null,     -- who decided, how sure, when
  target_qpm double precision,
  tags text[] not null default '{}',
  comment text not null default '',
  updated_at timestamptz not null default now(),
  synced_at timestamptz not null default now(),
  primary key (user_id, id),
  foreign key (user_id, session_id) references public.sessions (user_id, id) on delete cascade
);

create table if not exists public.corrections (
  user_id uuid not null default auth.uid(),
  id text not null,
  score_id text not null,
  note integer not null,
  kind text not null,
  pitch integer not null,
  comment text not null default '',
  at timestamptz not null default now(),
  synced_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.advice (
  user_id uuid not null default auth.uid(),
  id text not null,
  score_id text,
  session_id text,
  at timestamptz not null default now(),
  text text not null,
  evidence text not null default '',
  provenance jsonb not null,
  synced_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.summaries (
  user_id uuid not null default auth.uid(),
  segment_id text not null,
  score_id text not null,
  session_id text not null,
  started_at timestamptz not null,
  version integer not null,
  summary jsonb not null,
  synced_at timestamptz not null default now(),
  primary key (user_id, segment_id)
);

create index if not exists sessions_synced on public.sessions (user_id, synced_at);
create index if not exists scores_synced on public.scores (user_id, synced_at);
create index if not exists segments_synced on public.segments (user_id, synced_at);
create index if not exists corrections_synced on public.corrections (user_id, synced_at);
create index if not exists advice_synced on public.advice (user_id, synced_at);
create index if not exists summaries_score on public.summaries (user_id, score_id, started_at);

do $$
declare t text;
begin
  foreach t in array array['scores', 'sessions', 'segments', 'corrections', 'advice', 'summaries'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists own_rows on public.%I', t);
    execute format('create policy own_rows on public.%I for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop trigger if exists touch on public.%I', t);
    execute format('create trigger touch before insert or update on public.%I for each row execute function public.touch_synced_at()', t);
  end loop;
end $$;
