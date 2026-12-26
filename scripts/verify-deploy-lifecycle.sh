#!/usr/bin/env bash
set -euo pipefail
script_dir="$(cd "$(dirname "$0")" && pwd)"
fixture_dir="$(mktemp -d /tmp/wiez-deploy-lifecycle.XXXXXX)"
cleanup() {
  local resolved
  resolved="$(readlink -f "$fixture_dir")"
  [[ "$resolved" == /tmp/wiez-deploy-lifecycle.* ]] || return 1
  rm -rf -- "$resolved"
}
trap cleanup EXIT
mkdir -p "$fixture_dir/bin"
cat > "$fixture_dir/bin/command-stub" <<'SH'
set -euo pipefail
name="$(basename "$0")"
echo "$name $*" >> "$fixture_app/events"
case "$name" in
  git)
    if [ "${1:-}" = rev-parse ]; then
      if [ "${2:-}" = --verify ]; then
        if [ "$fixture_mode" = missing-ref ]; then exit 128; fi
        if [ "$fixture_mode" = stale-ref ]; then echo "$stale_remote_sha"; else echo "$new_release_sha"; fi
      elif [ "$fixture_mode" = checkout-mismatch ]; then echo "$stale_remote_sha"
      else echo "$new_release_sha"; fi
    fi
    ;;
  node)
    if [ "${1:-}" = scripts/check-adaptive-runtime.cjs ] && [ "$fixture_mode" = preflight-failure ]; then exit 20; fi
    if [ "${1:-}" = scripts/prepare-payout-bank-claims.cjs ] && [ "$fixture_mode" = bank-preparation-failure ]; then exit 21; fi
    if [ "${1:-}" = scripts/pending-migrations.cjs ]; then
      if [ "$fixture_mode" = migration-failure ] || [ "$fixture_mode" = bank-preparation-failure ] || [ "$fixture_mode" = success ]; then echo 1; else echo 0; fi
    fi
    ;;
  npm)
    if [ "$fixture_mode" = install-failure ] && [ "${1:-}" = ci ] && [ ! -f "$fixture_app/failed-once" ]; then
      touch "$fixture_app/failed-once"; exit 17
    fi
    if [ "${1:-}" = run ] && [ "${2:-}" = build ]; then
      if [ "$fixture_mode" = build-failure ] && [ ! -f "$fixture_app/failed-once" ]; then
        touch "$fixture_app/failed-once"; exit 18
      fi
      mkdir -p "$fixture_app/dist"
      touch "$fixture_app/dist/main.js" "$fixture_app/dist/worker.js"
    fi
    ;;
  npx)
    if [ "$fixture_mode" = migration-failure ] && [ "${2:-}" = migrate ]; then exit 19; fi
    ;;
  pm2)
    if [ "${1:-}" = jlist ]; then echo '[]'; fi
    ;;
  curl) exit 0 ;;
esac
SH
chmod +x "$fixture_dir/bin/command-stub"
for command in git node npm npx pm2 curl; do ln -s command-stub "$fixture_dir/bin/$command"; done
export PATH="$fixture_dir/bin:$PATH"
new_release_sha=1111111111111111111111111111111111111111
stale_remote_sha=2222222222222222222222222222222222222222
export fixture_app fixture_mode new_release_sha stale_remote_sha
for fixture_mode in success migration-failure install-failure build-failure preflight-failure bank-preparation-failure; do
  fixture_app="$fixture_dir/$fixture_mode"
  mkdir -p "$fixture_app/dist"
  touch "$fixture_app/dist/main.js" "$fixture_app/dist/worker.js" "$fixture_app/ecosystem.config.js"
  echo verified-old-sha > "$fixture_app/.deploy-last-good-sha"
  result=0
  APP_DIR="$fixture_app" DEPLOY_BRANCH=SIT DEPLOY_SHA="$new_release_sha" DEPLOY_SELF_COPY=1 DEPLOY_LOCK_HELD=1 \
    SELF_COPY= bash "$script_dir/deploy.sh" > "$fixture_app/output" 2>&1 || result=$?
  if [ "$fixture_mode" = success ]; then
    test "$result" -eq 0
    grep -q "^git reset --hard $new_release_sha$" "$fixture_app/events"
    ! grep -q '^git reset --hard origin/' "$fixture_app/events"
    stop_line="$(grep -n '^pm2 stop weaz-worker' "$fixture_app/events" | head -1 | cut -d: -f1)"
    install_line="$(grep -n '^npm ci' "$fixture_app/events" | head -1 | cut -d: -f1)"
    migrate_line="$(grep -n '^npx prisma migrate deploy' "$fixture_app/events" | head -1 | cut -d: -f1)"
    start_line="$(grep -n '^pm2 startOrReload' "$fixture_app/events" | head -1 | cut -d: -f1)"
    preflight_line="$(grep -n '^node scripts/check-adaptive-runtime.cjs' "$fixture_app/events" | head -1 | cut -d: -f1)"
    market_line="$(grep -n '^node scripts/prepare-market-price-cache.cjs' "$fixture_app/events" | head -1 | cut -d: -f1)"
    bank_line="$(grep -n '^node scripts/prepare-payout-bank-claims.cjs' "$fixture_app/events" | head -1 | cut -d: -f1)"
    test "$preflight_line" -lt "$stop_line"
    test "$stop_line" -lt "$install_line"
    test "$install_line" -lt "$migrate_line"
    test "$migrate_line" -lt "$start_line"
    test "$migrate_line" -lt "$market_line"
    test "$market_line" -lt "$bank_line"
    test "$migrate_line" -lt "$bank_line"
    test "$bank_line" -lt "$start_line"
    test "$(cat "$fixture_app/.deploy-last-good-sha")" = "$new_release_sha"
    test ! -e "$fixture_app/.deploy-schema-repair-required"
  else
    test "$result" -ne 0
    test "$(cat "$fixture_app/.deploy-last-good-sha")" = verified-old-sha
    if [ "$fixture_mode" = migration-failure ] || [ "$fixture_mode" = bank-preparation-failure ]; then
      ! grep -q '^pm2 startOrReload' "$fixture_app/events"
      grep -q 'remain stopped for forward repair' "$fixture_app/output"
      test -f "$fixture_app/.deploy-schema-repair-required"
    elif [ "$fixture_mode" = preflight-failure ]; then
      ! grep -q '^pm2 stop' "$fixture_app/events"
      ! grep -q '^pm2 startOrReload' "$fixture_app/events"
      ! grep -q '^npm ci' "$fixture_app/events"
      ! grep -q '^npx prisma migrate' "$fixture_app/events"
    else
      grep -q 'reset --hard verified-old-sha' "$fixture_app/events"
      grep -q '^pm2 startOrReload' "$fixture_app/events"
      test -f "$fixture_app/dist/main.js"
      test -f "$fixture_app/dist/worker.js"
    fi
  fi
  echo "PASS: deployment lifecycle $fixture_mode"
done

fixture_app="$fixture_dir/repair-retry"
mkdir -p "$fixture_app/dist"
touch "$fixture_app/dist/main.js" "$fixture_app/dist/worker.js" "$fixture_app/ecosystem.config.js"
echo verified-old-sha > "$fixture_app/.deploy-last-good-sha"
fixture_mode=migration-failure
result=0
APP_DIR="$fixture_app" DEPLOY_BRANCH=SIT DEPLOY_SHA="$new_release_sha" DEPLOY_SELF_COPY=1 DEPLOY_LOCK_HELD=1 SELF_COPY= \
  bash "$script_dir/deploy.sh" > "$fixture_app/first-output" 2>&1 || result=$?
test "$result" -ne 0
test -f "$fixture_app/.deploy-schema-repair-required"
fixture_mode=build-failure
result=0
APP_DIR="$fixture_app" DEPLOY_BRANCH=SIT DEPLOY_SHA="$new_release_sha" DEPLOY_SELF_COPY=1 DEPLOY_LOCK_HELD=1 SELF_COPY= \
  bash "$script_dir/deploy.sh" > "$fixture_app/retry-output" 2>&1 || result=$?
test "$result" -ne 0
! grep -q '^pm2 startOrReload' "$fixture_app/events"
! grep -q 'reset --hard verified-old-sha' "$fixture_app/events"
test -f "$fixture_app/.deploy-schema-repair-required"
grep -q 'remain stopped for forward repair' "$fixture_app/retry-output"
fixture_mode=repair-retry-success
APP_DIR="$fixture_app" DEPLOY_BRANCH=SIT DEPLOY_SHA="$new_release_sha" DEPLOY_SELF_COPY=1 DEPLOY_LOCK_HELD=1 SELF_COPY= \
  bash "$script_dir/deploy.sh" > "$fixture_app/repaired-output" 2>&1
test "$(cat "$fixture_app/.deploy-last-good-sha")" = "$new_release_sha"
test ! -e "$fixture_app/.deploy-schema-repair-required"
echo 'PASS: deployment lifecycle persists schema repair across failed retries and clears it only after healthy release'

# A stale workflow must not modify the checkout or disrupt recovery state.
for fixture_mode in stale-ref missing-ref missing-sha malformed-sha checkout-mismatch; do
  fixture_app="$fixture_dir/$fixture_mode"
  mkdir -p "$fixture_app/dist"
  touch "$fixture_app/dist/main.js" "$fixture_app/dist/worker.js" "$fixture_app/ecosystem.config.js"
  touch "$fixture_app/events"
  echo verified-old-sha > "$fixture_app/.deploy-last-good-sha"
  echo verified-old-release > "$fixture_app/.deploy-release-tag"
  if [ "$fixture_mode" = stale-ref ]; then echo prior-repair > "$fixture_app/.deploy-schema-repair-required"; fi
  provided_sha="$new_release_sha"
  if [ "$fixture_mode" = missing-sha ]; then provided_sha=""; fi
  if [ "$fixture_mode" = malformed-sha ]; then provided_sha="abc"; fi
  result=0
  APP_DIR="$fixture_app" DEPLOY_BRANCH=SIT DEPLOY_SHA="$provided_sha" DEPLOY_SELF_COPY=1 DEPLOY_LOCK_HELD=1 \
    SELF_COPY= bash "$script_dir/deploy.sh" > "$fixture_app/output" 2>&1 || result=$?
  test "$result" -ne 0
  test "$(cat "$fixture_app/.deploy-last-good-sha")" = verified-old-sha
  test "$(cat "$fixture_app/.deploy-release-tag")" = verified-old-release
  test -f "$fixture_app/dist/main.js"
  ! grep -q '^pm2\|^npm\|^npx\|^node' "$fixture_app/events"
  if [ "$fixture_mode" != checkout-mismatch ]; then
    ! grep -q '^git checkout\|^git reset' "$fixture_app/events"
  fi
  if [ "$fixture_mode" = stale-ref ]; then
    test "$(cat "$fixture_app/.deploy-schema-repair-required")" = prior-repair
  fi
  echo "PASS: exact deployment rejects $fixture_mode before runtime or migration"
done

# The workflow itself must use the commit that its build checked, not a moving branch.
workflow="$script_dir/../.github/workflows/deploy.yml"
grep -F 'deploy_sha="${{ github.sha }}"' "$workflow" >/dev/null
grep -F 'git show "$deploy_sha:scripts/deploy.sh"' "$workflow" >/dev/null
grep -F 'DEPLOY_SHA="$deploy_sha" bash "$deploy_script"' "$workflow" >/dev/null
! grep -F 'git reset --hard "origin/' "$workflow"
echo 'PASS: workflow hands the current run SHA and its script to the pinned deployment'
