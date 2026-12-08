#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="$root/scripts/sit-paystack-webhook-signing.sh"

local_out=""
local_rc=0
local_input() {
  local_out="$(printf '%s' "$1" | ARU_LOCAL_DRY_RUN=1 ARU_SIT_HOST=nobody@127.0.0.1 ARU_SIT_SSH_KEY="$script" bash "$script" set 2>&1)" && local_rc=0 || local_rc=$?
}
local_fail() { echo "not ok - $1"; echo "$local_out"; exit 1; }
synthetic="whsec_$(printf '%32s' '' | tr ' ' 'Z')"
long_secret="whsec_$(printf '%300s' '' | tr ' ' 'a')"
for input in "$synthetic"$'\n\n' "  $synthetic "$'\r\n\n' $'\e[200~'"$synthetic"$'\e[201~\n\n' $'\xc2\xa0'"$synthetic"$'\xe2\x80\x8b\n\n' "\"$synthetic\""$'\n\n' "$long_secret"$'\n\n' "$synthetic"$'\nwhk_optional_1\n'; do
  local_input "$input"
  [ "$local_rc" = 0 ] || local_fail "local input accepted"
  grep -q "Dry run: input accepted" <<< "$local_out" || local_fail "local dry run reached"
  if grep -qF -- "$synthetic" <<< "$local_out" || grep -qF -- "$long_secret" <<< "$local_out"; then local_fail "secret echoed"; fi
done
not_a_signing_secret="$(printf '%s_%s_%s' sk test "$(printf '%24s' '' | tr ' ' 'n')")"
for input in "$not_a_signing_secret"$'\n\n' $'\n\n' "whsec_"$'\n\n' "$synthetic"$'\nwhk_bad:id\n' "whsec_$(printf '%520s' '' | tr ' ' 'a')"$'\n\n'; do
  local_input "$input"
  [ "$local_rc" = 1 ] || local_fail "bad local input refused"
  grep -q "Stopped:" <<< "$local_out" || local_fail "bad local input reason"
done
echo "ok - local input accepts pasted secrets with or without a key ID, strips paste artefacts, never echoes and refuses bad input"
if [ "${ARU_TEST_LOCAL_ONLY:-0}" = "1" ]; then exit 0; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
app="$work/app"
mkdir -p "$app/dist/common/utils" "$work/bin"

if [ -f "$root/dist/common/utils/paystack-webhook.js" ] && [ -f "$root/dist/common/utils/paystack-secret.js" ]; then
  cp "$root/dist/common/utils/paystack-webhook.js" "$root/dist/common/utils/paystack-secret.js" "$app/dist/common/utils/"
else
  node "$root/node_modules/typescript/bin/tsc" --outDir "$app/dist/common/utils" --module commonjs --target es2022 \
    --skipLibCheck --types node "$root/src/common/utils/paystack-webhook.ts" "$root/src/common/utils/paystack-secret.ts"
fi

cat > "$work/bin/pm2" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$work/pm2.log"
EOF
cat > "$work/bin/curl" <<EOF
#!/usr/bin/env bash
if [ -f "$work/ready" ]; then echo '{"data":{"status":"ready"}}'; else exit 7; fi
EOF
chmod +x "$work/bin/pm2" "$work/bin/curl"
export PATH="$work/bin:$PATH" NODE_PATH="$root/node_modules" ARU_APP_DIR="$app" ARU_LOCK_DIR="$work"
export ARU_READY_ATTEMPTS=2 ARU_READY_INTERVAL=0
touch "$work/ready"

repeat() { printf "%${2}s" "" | tr ' ' "$1"; }
active_key="sk_test_$(repeat a 40)"
historical_key="sk_test_$(repeat b 40)"
public_key="pk_test_$(repeat c 40)"
first_secret="whsec_$(repeat d 32)"
second_secret="whsec_$(repeat e 32)"
window="$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ)"

write_env() {
  cat > "$app/.env" <<EOF
PAYSTACK_DEPLOYMENT=${1:-sit}
PAYSTACK_MERCHANT_ID=2133198
PAYSTACK_SECRET_KEY=${2:-$active_key}
PAYSTACK_PUBLIC_KEY=${3:-$public_key}
PAYSTACK_HISTORICAL_MERCHANT_ID=1784643
PAYSTACK_HISTORICAL_SECRET_KEY=$historical_key
PAYSTACK_LEGACY_WEBHOOK_UNTIL=$window
EOF
}

out=""
rc=0
remote() {
  local input="$1"
  shift
  out="$(printf '%s' "$input" | bash "$script" --remote "$@" 2>&1)" && rc=0 || rc=$?
}
ok() { echo "ok - $1"; }
fail() { echo "not ok - $1"; echo "$out"; exit 1; }
expect_out() { grep -qF -- "$1" <<< "$out" || fail "$2 (missing: $1)"; }
count() { grep -c "^$1=" "$app/.env" || true; }
backups() { find "$app" -maxdepth 1 -name '.env.bak-signing-*' | wc -l | tr -d ' '; }
no_secret_in_output() {
  for secret in "$first_secret" "$second_secret" "$active_key" "$historical_key"; do
    if grep -qF -- "$secret" <<< "$out"; then fail "secret value printed in $1"; fi
  done
}

write_env
remote $'\n\n' check
[ "$rc" = 0 ] || fail "check succeeds"
expect_out "Business merchant webhook check: LEGACY" "check reports legacy"
expect_out "Nothing was changed" "check changes nothing"
[ "$(backups)" = 0 ] && [ ! -f "$work/pm2.log" ] || fail "check leaves no backup and no restart"
ok "check mode reports the current mode and changes nothing"

remote "$first_secret"$'\n\n' set
[ "$rc" = 0 ] || fail "set with only the signing secret"
expect_out "Business merchant webhook check: MODERN" "secret alone enables modern verification"
expect_out "PAYSTACK_WEBHOOK_SECRET=whsec_****" "secret is masked"
[ "$(count PAYSTACK_WEBHOOK_SECRET)" = 1 ] && [ "$(count PAYSTACK_WEBHOOK_KEY_ID)" = 0 ] || fail "one secret line and no key ID line"
grep -qxF "PAYSTACK_WEBHOOK_SECRET=$first_secret" "$app/.env" || fail "secret written exactly"
grep -qxF "PAYSTACK_SECRET_KEY=$active_key" "$app/.env" || fail "existing credentials preserved"
[ "$(backups)" = 1 ] && [ "$(grep -c 'restart weaz-api weaz-worker --update-env' "$work/pm2.log")" = 1 ] || fail "backup and restart"
[ "$(stat -c %a "$(find "$app" -maxdepth 1 -name '.env.bak-signing-*' | head -1)")" = 600 ] || fail "backup is private"
no_secret_in_output "set"
ok "the signing secret alone is enough; backup, restart, readiness and masking work"

sleep 1
remote "$second_secret"$'\nwhk_optional_1\n' set
[ "$rc" = 0 ] || fail "set with an optional key ID"
expect_out "Business merchant webhook check: MODERN" "optional key ID keeps modern verification"
[ "$(count PAYSTACK_WEBHOOK_SECRET)" = 1 ] && [ "$(count PAYSTACK_WEBHOOK_KEY_ID)" = 1 ] || fail "no duplicate lines after a second set"
grep -qxF "PAYSTACK_WEBHOOK_SECRET=$second_secret" "$app/.env" || fail "second secret replaces the first"
no_secret_in_output "second set"
ok "an optional key ID is accepted and repeated runs never duplicate lines"

sleep 1
remote $'\n\n' remove
[ "$rc" = 0 ] || fail "remove succeeds"
expect_out "Business merchant webhook check: LEGACY" "remove returns to legacy"
[ "$(count PAYSTACK_WEBHOOK_SECRET)" = 0 ] && [ "$(count PAYSTACK_WEBHOOK_KEY_ID)" = 0 ] || fail "remove clears both lines"
ok "remove restores the legacy check"

before="$(sha256sum "$app/.env")"
for case in "secret"$'\n\n' "sk_test_abc"$'\n\n' "$first_secret"$'\nwhk_bad:id\n' "$first_secret"$'\nkey_1\n'; do
  remote "$case" set
  [ "$rc" = 1 ] || fail "invalid input refused"
  expect_out "Stopped:" "invalid input refused with a reason"
done
[ "$(sha256sum "$app/.env")" = "$before" ] || fail "refused input leaves .env untouched"
ok "malformed secrets and key IDs are refused before anything changes"

printf 'PAYSTACK_HISTORICAL_WEBHOOK_SECRET=%s\n' "$first_secret" >> "$app/.env"
remote "$first_secret"$'\n\n' set
[ "$rc" = 1 ] || fail "historical overlap refused"
expect_out "already set for the historical account" "overlap reason"
ok "a secret already used by the historical merchant is refused"

for env_case in "production|$active_key|$public_key" "sit|sk_live_$(repeat a 40)|$public_key" "sit|$active_key|pk_live_$(repeat c 40)"; do
  IFS='|' read -r deployment secret_key public <<< "$env_case"
  write_env "$deployment" "$secret_key" "$public"
  before="$(sha256sum "$app/.env")"
  remote "$first_secret"$'\n\n' set
  [ "$rc" = 1 ] || fail "unsafe environment refused ($deployment)"
  expect_out "Stopped:" "unsafe environment reason"
  [ "$(sha256sum "$app/.env")" = "$before" ] || fail "unsafe environment untouched"
done
ok "non-SIT deployments and live keys are refused"

write_env
before="$(cat "$app/.env")"
rm -f "$work/ready"
remote "$first_secret"$'\n\n' set
[ "$rc" = 1 ] || fail "readiness failure reported"
expect_out "Rolled back from" "readiness failure rolls back"
[ "$(cat "$app/.env")" = "$before" ] || fail "rollback restores the previous .env"
touch "$work/ready"
ok "a failed readiness check rolls the change back"

sleep 1
remote "$first_secret"$'\n\n' set
[ "$rc" = 0 ] || fail "set before verifier failure"
before="$(cat "$app/.env")"
sleep 1
ARU_VERIFIER_MODULE="$work/missing.js" remote "$second_secret"$'\n\n' set
[ "$rc" = 1 ] || fail "unverifiable configuration reported"
expect_out "Rolled back: the previous configuration was restored" "unverifiable configuration rolls back"
[ "$(cat "$app/.env")" = "$before" ] || fail "rollback keeps the earlier working secret"
ok "a configuration the verifier cannot confirm rolls back to the previous working one"

flock "$work/aru-paystack-signing.lock" sleep 3 &
holder=$!
sleep 0.5
remote $'\n\n' check
[ "$rc" = 1 ] || fail "concurrent run refused"
expect_out "another signing change is running" "lock reason"
wait "$holder"
ok "concurrent runs are refused"

out="$(ARU_SIT_HOST= bash "$script" check 2>&1)" && rc=0 || rc=$?
[ "$rc" = 1 ] || fail "local run without a host refused"
expect_out "set ARU_SIT_HOST" "missing host reason"
out="$(bash "$script" rotate 2>&1)" && rc=0 || rc=$?
[ "$rc" = 2 ] || fail "unknown mode refused"
ok "the local wrapper refuses a missing host and unknown modes without contacting SIT"
