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

# Concurrency: these need real parallel sessions, so they run outside the transactional test files.
user="00000000-0000-4000-8000-0000000000c0"
run_psql -o /dev/null <<SQL
insert into auth.users (id, email) values ('$user', 'concurrent@example.com');
insert into public.saved_routes (user_id, room_id) select '$user', 'seed-' || g from generate_series(1, 9) g;
SQL
for i in $(seq 1 12); do
  run_psql -o /dev/null -c "insert into public.saved_routes (user_id, room_id) values ('$user', 'race-$i')" 2>/dev/null &
done
for i in $(seq 1 8); do
  run_psql -At -c "select public.apply_subscription_event('evt_race', 'subscription.active', '$user', 'polar', 'sub_race', null, 'prod', 'founding_999', 'inactive', null, null, false, now())" >>"$work/race.out" 2>/dev/null &
done
wait
routes="$(run_psql -At -c "select count(*) from public.saved_routes where user_id = '$user'")"
applied="$(grep -c '^applied$' "$work/race.out" || true)"
duplicates="$(grep -c '^duplicate$' "$work/race.out" || true)"
if [ "$routes" = "10" ] && [ "$applied" = "1" ] && [ "$duplicates" = "7" ]; then
  echo "ok   concurrency (12 racing inserts fill exactly the last free slot; 8 racing deliveries apply once)"
else
  echo "FAIL concurrency: routes=$routes applied=$applied duplicates=$duplicates" >&2
  status=1
fi

exit $status
