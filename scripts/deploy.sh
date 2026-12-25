#!/usr/bin/env bash
set -euo pipefail

if [ "${DEPLOY_SELF_COPY:-}" != "1" ]; then
  SELF_COPY="$(mktemp)"
  cp "$0" "$SELF_COPY"
  export DEPLOY_SELF_COPY=1 SELF_COPY
  exec bash "$SELF_COPY" "$@"
fi

if [ "${DEPLOY_LOCK_HELD:-}" != "1" ]; then
  command -v flock >/dev/null || { echo 'flock is required for deployment' >&2; exit 1; }
  lock_status=0
  flock --wait 900 --close "$HOME/.wiez-backend-deploy.lock" \
    env DEPLOY_LOCK_HELD=1 bash "$0" "$@" || lock_status=$?
  rm -f "${SELF_COPY:-}" 2>/dev/null || true
  exit "$lock_status"
fi

trap 'rm -f "${SELF_COPY:-}" 2>/dev/null || true' EXIT

APP_DIR="${APP_DIR:-$HOME/WEAZ_Backend}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-}"
DEPLOY_SHA="${DEPLOY_SHA:-}"
LIVENESS_URL="${LIVENESS_URL:-https://api.weaz.me/healthz}"
READINESS_URL="${READINESS_URL:-https://api.weaz.me/ready}"
LAST_GOOD_SHA_FILE="${LAST_GOOD_SHA_FILE:-$APP_DIR/.deploy-last-good-sha}"
RELEASE_TAG_FILE="${RELEASE_TAG_FILE:-$APP_DIR/.deploy-release-tag}"
SCHEMA_REPAIR_FILE="${SCHEMA_REPAIR_FILE:-$APP_DIR/.deploy-schema-repair-required}"
ECOSYSTEM_FILE="$APP_DIR/ecosystem.config.js"

# Reject unpinned and stale work before any checkout, runtime drain, release
# marker, or schema-repair trap. A manual call must supply the same exact SHA.
if [[ "$DEPLOY_BRANCH" != SIT && "$DEPLOY_BRANCH" != main ]]; then
  echo '!!! DEPLOY_BRANCH must be SIT or main' >&2
  exit 1
fi
if ! [[ "$DEPLOY_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo '!!! DEPLOY_SHA must be a full validated commit SHA' >&2
  exit 1
fi
cd "$APP_DIR"
git fetch --all --prune
remote_sha="$(git rev-parse --verify "refs/remotes/origin/$DEPLOY_BRANCH^{commit}")"
if [ "$remote_sha" != "$DEPLOY_SHA" ]; then
  echo '!!! Remote branch no longer matches the validated SHA; deployment refused' >&2
  exit 1
fi

RESTART_ATTEMPTED=0
RUNTIME_DRAINED=0
SCHEMA_CHANGE_ATTEMPTED=0
DEPLOY_OK=0

PREVIOUS_GOOD_SHA="$(cat "$LAST_GOOD_SHA_FILE" 2>/dev/null || true)"
if [ -f "$SCHEMA_REPAIR_FILE" ]; then
  SCHEMA_CHANGE_ATTEMPTED=1
fi

probe_url() {
  curl -fsS --max-time 10 "$1" >/dev/null
}

wait_for_probe() {
  local url="$1" label="$2" attempt
  for attempt in $(seq 1 20); do
    if probe_url "$url"; then
      echo "==> $label OK (attempt $attempt)"
      return 0
    fi
    echo "    $label attempt ${attempt}/20 not ready yet, waiting 5s..."
    sleep 5
  done
  return 1
}

restore_previous_dist() {
  if [ -d "$APP_DIR/dist.prev" ]; then
    echo "==> Restoring previous dist/"
    rm -rf "$APP_DIR/dist"
    mv "$APP_DIR/dist.prev" "$APP_DIR/dist"
  fi
}

rollback_deploy() {
  if [ -z "$PREVIOUS_GOOD_SHA" ]; then
    echo "!!! No previously-verified SHA on disk — manual rollback required" >&2
    return 1
  fi

  echo "==> Rolling back to $PREVIOUS_GOOD_SHA"
  cd "$APP_DIR"
  git reset --hard "$PREVIOUS_GOOD_SHA"

  SKIP_PRISMA_POSTINSTALL=1 npm ci
  npx prisma generate
  npm run build
  pm2 startOrReload "$ECOSYSTEM_FILE" --update-env
  pm2 save

  if wait_for_probe "$LIVENESS_URL" "rollback liveness"; then
    echo "==> Rollback restored a live API"
  else
    echo "!!! Rollback did NOT restore a live API — manual intervention required" >&2
    return 1
  fi
}

on_exit() {
  local code=$?
  rm -f "${SELF_COPY:-}" 2>/dev/null || true

  if [ "$DEPLOY_OK" -eq 1 ] || [ "$code" -eq 0 ]; then
    return 0
  fi

  echo "!!! Deploy failed (exit $code)" >&2
  if [ "$SCHEMA_CHANGE_ATTEMPTED" -eq 1 ]; then
    echo "!!! Schema changes were attempted. API and worker remain stopped for forward repair." >&2
    pm2 stop weaz-api weaz-worker || true
    restore_previous_dist
  elif [ "$RESTART_ATTEMPTED" -eq 1 ] || [ "$RUNTIME_DRAINED" -eq 1 ]; then
    echo "!!! Restoring the verified runtime; no schema changes were attempted" >&2
    rollback_deploy || true
  else
    echo "==> Failure occurred BEFORE the PM2 restart." >&2
    echo "==> Running processes are untouched and still serving the previous release." >&2
    restore_previous_dist
    if [ -n "$PREVIOUS_GOOD_SHA" ]; then
      echo "==> Restoring source tree to $PREVIOUS_GOOD_SHA so disk matches what is running"
      git -C "$APP_DIR" reset --hard "$PREVIOUS_GOOD_SHA" || true
    fi
  fi
  return 0
}
trap on_exit EXIT

echo "==> [1/11] Deploying WEAZ backend  (dir=$APP_DIR  branch=$DEPLOY_BRANCH)"
cd "$APP_DIR"

echo "==> Rollback target (last verified release): ${PREVIOUS_GOOD_SHA:-none recorded yet}"

echo "==> [2/11] Selecting exact validated commit"
git checkout "$DEPLOY_BRANCH"
git reset --hard "$DEPLOY_SHA"

deployed_sha="$(git rev-parse HEAD)"
if [ "$deployed_sha" != "$DEPLOY_SHA" ]; then
  echo '!!! Checked-out SHA differs from the validated SHA' >&2
  exit 1
fi
release_tag="v$(date -u +%Y.%m.%d-%H%M%S)-${deployed_sha:0:7}"
echo "$release_tag" > "$RELEASE_TAG_FILE"
export SENTRY_RELEASE="$release_tag"
export GIT_SHA="$deployed_sha"
echo "==> Deploying $deployed_sha as $release_tag"

echo "==> [3/11] Installing dependencies (npm ci)"
node scripts/check-adaptive-runtime.cjs
RUNTIME_DRAINED=1
for app in weaz-api weaz-worker; do
  if pm2 describe "$app" >/dev/null 2>&1; then
    pm2 stop "$app"
  fi
done
SKIP_PRISMA_POSTINSTALL=1 npm ci

echo "==> [4/11] Generating Prisma client"
npx prisma generate

echo "==> [5/11] Checking for undeferred NestJS module cycles"
node scripts/check-module-cycles.js

echo "==> [6/11] Applying database migrations"
pending_migrations="$(node scripts/pending-migrations.cjs)"
if ! [[ "$pending_migrations" =~ ^[0-9]+$ ]]; then
  echo "!!! Invalid migration preflight result" >&2
  exit 1
fi
if [ "$pending_migrations" -gt 0 ]; then
  SCHEMA_CHANGE_ATTEMPTED=1
  printf '%s\n' "$deployed_sha" > "$SCHEMA_REPAIR_FILE.pending"
  mv "$SCHEMA_REPAIR_FILE.pending" "$SCHEMA_REPAIR_FILE"
fi
npx prisma migrate deploy

if [ "$DEPLOY_BRANCH" = SIT ]; then
  DEPLOY_BRANCH=SIT node scripts/prepare-market-price-cache.cjs --apply
fi

TS_NODE_TRANSPILE_ONLY=1 node scripts/prepare-payout-bank-claims.cjs --apply

echo "==> [7/11] Seeding platform data (idempotent)"
TS_NODE_TRANSPILE_ONLY=1 npm run prisma:seed

echo "==> [8/11] Building (previous dist/ kept until the new one succeeds)"
rm -rf "$APP_DIR/dist.prev"
if [ -d "$APP_DIR/dist" ]; then
  mv "$APP_DIR/dist" "$APP_DIR/dist.prev"
fi
if ! npm run build; then
  echo "!!! Build FAILED" >&2
  rm -rf "$APP_DIR/dist"
  exit 1
fi
if [ ! -f "$APP_DIR/dist/main.js" ] || [ ! -f "$APP_DIR/dist/worker.js" ]; then
  echo "!!! Build reported success but dist/main.js or dist/worker.js is missing" >&2
  rm -rf "$APP_DIR/dist"
  exit 1
fi
rm -rf "$APP_DIR/dist.prev"

echo "==> [9/11] Restarting PM2 from ecosystem.config.js"
for app in weaz-api weaz-worker; do
  case "$app" in
    weaz-api) want="$APP_DIR/dist/main.js" ;;
    *)        want="$APP_DIR/dist/worker.js" ;;
  esac
  have="$(pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s).find(p=>p.name===process.argv[1]);process.stdout.write(a?a.pm2_env.pm_exec_path:"")}catch{process.stdout.write("")}})' "$app" || true)"
  if [ -n "$have" ] && [ "$have" != "$want" ]; then
    echo "==> $app is supervising '$have' instead of '$want' — recreating it"
    pm2 delete "$app" || true
  fi
done

RESTART_ATTEMPTED=1
pm2 startOrReload "$ECOSYSTEM_FILE" --update-env
pm2 save

echo "==> [10/11] Liveness probe: $LIVENESS_URL"
wait_for_probe "$LIVENESS_URL" "liveness" || {
  echo "!!! Liveness check FAILED" >&2
  exit 1
}

echo "==> [11/11] Readiness probe: $READINESS_URL"
wait_for_probe "$READINESS_URL" "readiness" || {
  echo "!!! Readiness check FAILED" >&2
  curl -sS --max-time 10 "$READINESS_URL" || true
  exit 1
}

echo "$deployed_sha" > "$LAST_GOOD_SHA_FILE"
rm -f "$SCHEMA_REPAIR_FILE"
DEPLOY_OK=1
echo "==> Deploy complete. Release=$release_tag SHA=$deployed_sha"
pm2 status
