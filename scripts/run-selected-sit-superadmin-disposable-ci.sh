#!/usr/bin/env bash
# CI-only: same approved fixture suites and exact strict URL/DB identity fences.
set -euo pipefail
set +x
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux ]]
[[ "${SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST:-}" == 1 && "${THREADLY_PRISMA_SKIP_SEED:-}" == true ]]
[[ "${DATABASE_URL:-}" == 'postgresql://postgres:ci-disposable-only@localhost:5432/postgres' ]]
[[ "${REDIS_URL:-}" == 'redis://localhost:6379' ]]
# Required non-local SIT URL config is synthetic and never used for external transport.
[[ "${WEB_APP_URL:-}" == 'https://fixture.example.invalid' ]]
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]]
readonly pg_image='docker.io/library/postgres@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57'
readonly redis_image='docker.io/library/redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe'
readonly prefix="selected-sit-fixture-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
readonly pg_name="${prefix}-pg" redis_name="${prefix}-redis" volume="${prefix}-data"
pg_id='' redis_id='' volume_created=0

cleanup() {
  local rc=$? failed=0 id running remaining names
  trap - EXIT
  set +e
  for id in "$redis_id" "$pg_id"; do
    [[ -z "$id" ]] && continue
    if [[ ! "$id" =~ ^[a-f0-9]{64}$ ]]; then failed=1; continue; fi
    running=$(docker container inspect --format '{{.State.Running}}' "$id" 2>/dev/null) || { failed=1; continue; }
    if [[ "$running" == true ]]; then docker stop --time 30 "$id" >/dev/null 2>&1 || failed=1
    elif [[ "$running" != false ]]; then failed=1; continue; fi
    docker rm -v "$id" >/dev/null 2>&1 || failed=1
    remaining=$(docker ps -aq --no-trunc --filter "id=$id" 2>/dev/null) || failed=1
    [[ -z "$remaining" ]] || failed=1
  done
  if [[ "$volume_created" == 1 ]]; then
    docker volume rm "$volume" >/dev/null 2>&1 || failed=1
    names=$(docker volume ls --format '{{.Name}}' 2>/dev/null) || failed=1
    if grep -Fxq "$volume" <<< "$names"; then failed=1; fi
  fi
  if (( failed )); then printf '%s\n' 'Isolated selected SIT infrastructure cleanup unverified.' >&2; exit 1; fi
  if [[ -n "$redis_id" || -n "$pg_id" || "$volume_created" == 1 ]]; then
    printf '%s\n' 'Isolated selected SIT infrastructure cleanup verified.'
  else
    printf '%s\n' 'No owned selected SIT infrastructure created.'
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Do not displace any existing service. Exact current fixture uses 5432 and 6379.
occupied=$(ss -H -ltn '( sport = :5432 or sport = :6379 )')
[[ -z "$occupied" ]]
names=$(docker ps -a --format '{{.Names}}')
if grep -Fxq "$pg_name" <<< "$names" || grep -Fxq "$redis_name" <<< "$names"; then exit 1; fi
names=$(docker volume ls --format '{{.Name}}')
if grep -Fxq "$volume" <<< "$names"; then exit 1; fi

docker pull "$pg_image" >/dev/null
docker pull "$redis_image" >/dev/null
[[ "$(docker volume create --label "selected-sit-fixture=$prefix" "$volume")" == "$volume" ]]
volume_created=1
# Linux host namespace is necessary for genuine server loopback, not a mapped bridge address.
# Only localhost is allowed to listen; no privilege, bind mount or port publication for PG.
pg_id=$(docker create --name "$pg_name" --label "selected-sit-fixture=$prefix" --network host \
  --mount "type=volume,src=$volume,dst=/var/lib/postgresql/data" \
  -e POSTGRES_PASSWORD=ci-disposable-only "$pg_image" postgres -c listen_addresses=localhost -c port=5432)
[[ "$pg_id" =~ ^[a-f0-9]{64}$ ]]
redis_id=$(docker create --name "$redis_name" --label "selected-sit-fixture=$prefix" \
  -p 127.0.0.1:6379:6379 "$redis_image")
[[ "$redis_id" =~ ^[a-f0-9]{64}$ ]]
docker start "$pg_id" "$redis_id" >/dev/null
ready=0
for _ in $(seq 1 60); do
  if docker exec "$pg_id" pg_isready -q -h localhost -p 5432 -U postgres && \
     [[ "$(docker exec "$redis_id" redis-cli ping 2>/dev/null)" == PONG ]]; then ready=1; break; fi
  sleep 2
done
[[ "$ready" == 1 ]]
# Check accepted interface and version before any fixture migration, never print connection details.
node <<'NODE'
const assert = require('node:assert/strict');
const { Client } = require('pg');
(async () => {
  const c = new Client({connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000});
  try {
    await c.connect();
    const {rows:[row]} = await c.query("SELECT current_database() AS name, host(inet_server_addr()) AS addr, current_setting('server_version_num') AS version");
    assert.equal(row.name, 'postgres');
    assert(['127.0.0.1','::1'].includes(row.addr));
    assert.equal(Math.floor(Number(row.version)/10000),17);
    console.log('Isolated PostgreSQL 17 exact loopback identity verified.');
  } finally { await c.end(); }
})().catch(() => { console.error('Isolated PostgreSQL identity preflight failed.'); process.exitCode = 1; });
NODE
# Check listener address without printing it. Non-loopback or absent fails closed.
listeners=$(ss -H -ltn 'sport = :5432')
[[ -n "$listeners" ]]
awk '{ if ($4 != "127.0.0.1:5432" && $4 != "[::1]:5432") exit 1 }' <<< "$listeners"

node scripts/verify-selected-sit-superadmin-stage-a.cjs
node scripts/verify-selected-sit-superadmin-stage-b2c.cjs
node scripts/verify-selected-sit-superadmin-stage-b3-b4.cjs

node scripts/verify-selected-sit-superadmin-reauthorization.cjs
