#!/usr/bin/env bash
# Starts a throwaway Postgres and PostgREST that behave like a Supabase project
# for the purposes of scripts/sync-check.ts. Needs Postgres 14+ and the
# `postgrest` binary on PATH (or POSTGREST=/path/to/postgrest).
#   supabase/local-test.sh start <workdir>
#   supabase/local-test.sh stop <workdir>
set -euo pipefail
cmd=${1:-start}; work=${2:-/tmp/partitura-pg}
here=$(cd "$(dirname "$0")" && pwd)
pgbin=${PGBIN:-$(dirname "$(command -v pg_ctl || ls /usr/lib/postgresql/*/bin/pg_ctl | tail -1)")}
postgrest=${POSTGREST:-postgrest}
port=${PGPORT:-54329}; rest=${RESTPORT:-54330}
secret='local-test-secret-that-is-at-least-32-chars'
run() { if [ "$(id -u)" = 0 ]; then su postgres -s /bin/bash -c "$*"; else bash -c "$*"; fi; }

if [ "$cmd" = stop ]; then
  [ -f "$work/postgrest.pid" ] && kill "$(cat "$work/postgrest.pid")" 2>/dev/null || true
  run "$pgbin/pg_ctl -D $work/data stop -m fast" || true
  exit 0
fi

mkdir -p "$work"; [ "$(id -u)" = 0 ] && chown postgres "$work"
[ -d "$work/data" ] || run "$pgbin/initdb -D $work/data -A trust -U postgres >/dev/null"
run "$pgbin/pg_ctl -D $work/data -o '-p $port -c listen_addresses=127.0.0.1 -k $work' -l $work/pg.log -w start"
psql() { command psql -h 127.0.0.1 -p "$port" -U postgres -v ON_ERROR_STOP=1 -q "$@"; }
psql -c "drop database if exists partitura" -c "create database partitura"
# The parts of a Supabase project the schema relies on.
psql -d partitura <<SQL
do \$\$ begin
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'authenticator') then create role authenticator noinherit login; end if;
end \$\$;
grant authenticated, anon to authenticator;
create schema if not exists auth;
create or replace function auth.uid() returns uuid language sql stable as
  \$\$ select nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid \$\$;
grant usage on schema auth to authenticated, anon;
grant usage on schema public to authenticated, anon;
SQL
psql -d partitura -f "$here/schema.sql"
cat > "$work/postgrest.conf" <<CONF
db-uri = "postgres://authenticator@127.0.0.1:$port/partitura"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "$secret"
server-port = $rest
CONF
"$postgrest" "$work/postgrest.conf" > "$work/postgrest.log" 2>&1 &
echo $! > "$work/postgrest.pid"
sleep 1
echo "REST at http://127.0.0.1:$rest  (JWT secret: $secret)"
