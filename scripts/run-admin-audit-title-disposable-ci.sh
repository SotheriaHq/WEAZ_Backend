#!/usr/bin/env bash
# CI-only isolated canonical Audit title search restoration fixture, no existing service use.
set -euo pipefail
set +x
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux ]]
[[ "${AUDIT_TITLE_DISPOSABLE_TEST:-}" == 1 && "${THREADLY_PRISMA_SKIP_SEED:-}" == true ]]
[[ "${DATABASE_URL:-}" == 'postgresql://postgres:ci-disposable-only@localhost:5432/postgres' ]]
[[ "${WEB_APP_URL:-}" == 'https://fixture.example.invalid' ]]
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]]
readonly pg_image='docker.io/library/postgres@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57'
readonly prefix="admin-audit-title-fixture-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
readonly pg_name="${prefix}-pg" volume="${prefix}-data"
pg_id='' volume_created=0
cleanup(){
  local rc=$? failed=0 running remaining names
  trap - EXIT
  set +e
  if [[ -n "$pg_id" ]]; then
    if [[ ! "$pg_id" =~ ^[a-f0-9]{64}$ ]]; then failed=1
    else
      running=$(docker container inspect --format '{{.State.Running}}' "$pg_id" 2>/dev/null) || failed=1
      if [[ "$running" == true ]]; then docker stop --time 30 "$pg_id" >/dev/null 2>&1 || failed=1
      elif [[ "$running" != false ]]; then failed=1; fi
      docker rm -v "$pg_id" >/dev/null 2>&1 || failed=1
      remaining=$(docker ps -aq --no-trunc --filter "id=$pg_id" 2>/dev/null) || failed=1
      [[ -z "$remaining" ]] || failed=1
    fi
  fi
  if [[ "$volume_created" == 1 ]]; then
    docker volume rm "$volume" >/dev/null 2>&1 || failed=1
    names=$(docker volume ls --format '{{.Name}}' 2>/dev/null) || failed=1
    if grep -Fxq "$volume" <<< "$names"; then failed=1; fi
  fi
  if (( failed ));then printf '%s\n' 'Audit title search isolated infrastructure cleanup unverified.' >&2;exit 1;fi
  if [[ -n "$pg_id" || "$volume_created" == 1 ]];then printf '%s\n' 'Audit title search isolated infrastructure cleanup verified.';fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
[[ -z "$(ss -H -ltn 'sport = :5432')" ]]
names=$(docker ps -a --format '{{.Names}}')
if grep -Fxq "$pg_name" <<< "$names";then exit 1;fi
names=$(docker volume ls --format '{{.Name}}')
if grep -Fxq "$volume" <<< "$names";then exit 1;fi
docker pull "$pg_image" >/dev/null
[[ "$(docker volume create --label "admin-audit-title-fixture=$prefix" "$volume")" == "$volume" ]]
volume_created=1
pg_id=$(docker create --name "$pg_name" --label "admin-audit-title-fixture=$prefix" --network host \
  --mount "type=volume,src=$volume,dst=/var/lib/postgresql/data" \
  -e POSTGRES_PASSWORD=ci-disposable-only "$pg_image" postgres -c listen_addresses=localhost -c port=5432)
[[ "$pg_id" =~ ^[a-f0-9]{64}$ ]]
docker start "$pg_id" >/dev/null
ready=0
for _ in $(seq 1 60); do
  if docker exec "$pg_id" pg_isready -q -h localhost -p 5432 -U postgres;then ready=1;break;fi
  sleep 2
done
[[ "$ready" == 1 ]]
node <<'NODE'
const assert=require('node:assert/strict');
const {Client}=require('pg');
(async()=>{
  const c=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000});
  try{
    await c.connect();
    const {rows:[row]}=await c.query("SELECT current_database() AS db,host(inet_server_addr()) AS addr,current_setting('server_version_num') AS version");
    assert.equal(row.db,'postgres');assert(['127.0.0.1','::1'].includes(row.addr));assert.equal(Math.floor(Number(row.version)/10000),17);
    console.log('Audit title search isolated PostgreSQL 17 exact loopback identity verified.');
  }finally{await c.end();}
})().catch(()=>{console.error('Audit title search isolated PostgreSQL identity preflight failed.');process.exitCode=1;});
NODE
listeners=$(ss -H -ltn 'sport = :5432')
[[ -n "$listeners" ]]
awk '{if($4!="127.0.0.1:5432" && $4!="[::1]:5432")exit 1}' <<< "$listeners"
node scripts/verify-admin-audit-title-db.cjs
