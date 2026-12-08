#!/usr/bin/env bash
# Applies supabase/migrations to a throwaway local Postgres and runs supabase/tests/*.test.sql.
# Needs the Postgres server binaries (initdb, pg_ctl, psql); touches no remote database.
#
#   supabase/tests/run.sh
#
# Each migration is applied twice to prove it is re-runnable.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
migrations="$here/../migrations"

bindir="${PG_BINDIR:-}"
if [ -z "$bindir" ]; then
  if command -v initdb >/dev/null 2>&1; then
    bindir="$(dirname "$(command -v initdb)")"
  else
    bindir="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
fi
if [ -z "$bindir" ] || [ ! -x "$bindir/initdb" ]; then
  echo "Postgres server binaries not found (set PG_BINDIR)" >&2
  exit 1
fi

# Postgres refuses to run as root; re-run as the postgres user on a private copy of the SQL.
if [ "$(id -u)" = "0" ]; then
  stage="$(mktemp -d)"
  trap 'rm -rf "$stage"' EXIT
  mkdir -p "$stage/supabase"
  cp -r "$here" "$stage/supabase/tests"
  cp -r "$migrations" "$stage/supabase/migrations"
  chmod -R a+rX "$stage"
  PG_BINDIR="$bindir" runuser -u postgres -- env PG_BINDIR="$bindir" bash "$stage/supabase/tests/run.sh"
  exit $?
fi

work="$(mktemp -d)"
port="${PGTEST_PORT:-54329}"
cleanup() {
  "$bindir/pg_ctl" -D "$work/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

"$bindir/initdb" -D "$work/data" -U postgres -A trust >/dev/null
"$bindir/pg_ctl" -D "$work/data" -o "-p $port -c listen_addresses='' -k $work" -l "$work/log" -w start >/dev/null

export PGOPTIONS="-c client_min_messages=warning"
run_psql() {
  "$bindir/psql" -X -q -v ON_ERROR_STOP=1 -h "$work" -p "$port" -U postgres -d postgres "$@"
}

run_psql -f "$here/bootstrap.sql"
for pass in 1 2; do
  for file in "$migrations"/*.sql; do
    run_psql -f "$file"
  done
done
echo "migrations applied twice: ok"

status=0
for file in "$here"/*.test.sql; do
  if run_psql -o /dev/null -f "$file"; then
    echo "ok   $(basename "$file")"
  else
    echo "FAIL $(basename "$file")" >&2
    status=1
  fi
done
exit $status
