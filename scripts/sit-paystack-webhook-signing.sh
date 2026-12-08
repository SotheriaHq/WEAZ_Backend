#!/usr/bin/env bash
set -euo pipefail
umask 077

ROLE=local
if [ "${1:-}" = "--remote" ]; then
  ROLE=remote
  shift
fi
MODE="${1:-set}"
case "$MODE" in
  set|remove|check) ;;
  *) echo "Usage: sit-paystack-webhook-signing.sh [set|remove|check]"; exit 2 ;;
esac

SECRET_RE='^whsec_[!-~]+$'
KEY_ID_RE='^whk_[A-Za-z0-9_-]+$'

stop() {
  echo "Stopped: $1"
  exit 1
}

valid_secret() {
  local LC_ALL=C
  [ "${#1}" -le 512 ] && [[ "$1" =~ $SECRET_RE ]]
}

valid_key_id() {
  local LC_ALL=C
  [ "${#1}" -le 200 ] && [[ "$1" =~ $KEY_ID_RE ]]
}

clean_input() {
  local LC_ALL=C value="$1" mark
  for mark in $'\e[200~' $'\e[201~' $'\xc2\xa0' $'\xe2\x80\x8b' $'\xe2\x80\x8c' $'\xe2\x80\x8d' $'\xef\xbb\xbf'; do
    value="${value//"$mark"/}"
  done
  value="${value//[$'\r\n\t ']/}"
  value="${value#[\"\']}"
  value="${value%[\"\']}"
  printf '%s' "$value"
}

describe_input() {
  local LC_ALL=C value="$1" prefix=no controls nonascii
  [[ "$value" == whsec_* ]] && prefix=yes
  controls="${value//[^$'\001'-$'\037'$'\177']/}"
  nonascii="${value//[$'\001'-$'\177']/}"
  echo "Received ${#value} characters; starts with whsec_: $prefix; control characters: ${#controls}; non-ASCII bytes: ${#nonascii}."
}

run_local() {
  local host="${ARU_SIT_HOST:-}"
  local key="${ARU_SIT_SSH_KEY:-$HOME/Downloads/WIEZ_KEY.pem}"
  local self passthrough="" secret="" key_id="" remote_file
  [[ "$host" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$ ]] || stop "set ARU_SIT_HOST to the SIT login, for example ubuntu@<sit-address>."
  [ -r "$key" ] || stop "SSH key not found at $key. Set ARU_SIT_SSH_KEY."
  if [ -n "${ARU_APP_DIR:-}" ]; then
    [[ "$ARU_APP_DIR" =~ ^/[A-Za-z0-9/_.-]+$ ]] || stop "ARU_APP_DIR must be an absolute path."
    passthrough+=" ARU_APP_DIR=$ARU_APP_DIR"
  fi
  if [ -n "${ARU_SKIP_RESTART:-}" ]; then
    [[ "$ARU_SKIP_RESTART" =~ ^[01]$ ]] || stop "ARU_SKIP_RESTART must be 0 or 1."
    passthrough+=" ARU_SKIP_RESTART=$ARU_SKIP_RESTART"
  fi
  self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

  if [ "$MODE" = "set" ]; then
    echo "Business account, TEST mode signing secret only. Nothing is shown while you paste."
    IFS= read -r -s -p "Paste the signing secret (starts with whsec_): " secret || true
    echo
    IFS= read -r -p "Key ID (starts with whk_). Optional: press Enter to skip: " key_id || true
    secret="$(clean_input "$secret")"
    key_id="$(clean_input "$key_id")"
    if ! valid_secret "$secret"; then
      describe_input "$secret"
      stop "that is not a whsec_ signing secret. Copy it again from Paystack (Test mode, Developers, API configuration) and paste with Ctrl+V or right-click."
    fi
    echo "Signing secret received (${#secret} characters)."
    if [ -n "$key_id" ]; then
      valid_key_id "$key_id" || stop "the key ID must look like whk_ followed by letters, digits, _ or -. Leave it empty to skip."
      echo "Key ID received."
    else
      echo "No key ID: verification will use the signing secret alone."
    fi
  fi
  if [ "${ARU_LOCAL_DRY_RUN:-0}" = "1" ]; then
    echo "Dry run: input accepted. SIT was not contacted."
    return 0
  fi

  remote_file="$(ssh -i "$key" -o BatchMode=yes "$host" 'f=$(mktemp /tmp/aru-signing.XXXXXX) && cat > "$f" && echo "$f"' < "$self")"
  [[ "$remote_file" =~ ^/tmp/aru-signing\.[A-Za-z0-9]{6}$ ]] || stop "could not copy the script to SIT."
  printf '%s\n%s\n' "$secret" "$key_id" | ssh -i "$key" -o BatchMode=yes "$host" \
    "trap 'rm -f $remote_file' EXIT;$passthrough bash $remote_file --remote $MODE"
}

value_of() {
  grep -E "^$1=" .env | tail -1 | cut -d= -f2- | tr -d '\r"'\''' || true
}

wait_ready() {
  local url="${ARU_READY_URL:-http://127.0.0.1:3040/ready}"
  local attempts="${ARU_READY_ATTEMPTS:-30}" interval="${ARU_READY_INTERVAL:-2}" attempt
  for attempt in $(seq 1 "$attempts"); do
    if curl -fsS --max-time 5 "$url" 2>/dev/null | grep -q '"status":"ready"'; then
      return 0
    fi
    if [ "$attempt" -lt "$attempts" ]; then sleep "$interval"; fi
  done
  return 1
}

restart_services() {
  if [ "${ARU_SKIP_RESTART:-0}" != "1" ]; then
    pm2 restart weaz-api weaz-worker --update-env > /dev/null
  fi
}

business_mode() {
  ARU_VERIFIER_MODULE="${ARU_VERIFIER_MODULE:-./dist/common/utils/paystack-webhook.js}" node -e '
require("dotenv").config({ quiet: true, override: true });
const path = require("path");
const w = require(path.resolve(process.env.ARU_VERIFIER_MODULE));
const t = Math.floor(Date.now() / 1000);
const r = w.authenticatePaystackWebhook({ "paystack-signature": "t=" + t + ",v1=whk_probe:" + "0".repeat(128) }, "{}");
const active = (process.env.PAYSTACK_MERCHANT_ID || "").trim();
const reason = r.merchantReasons[active] || r.reason;
if (reason === "SIGNATURE_MISMATCH") console.log("MODERN");
else if (reason === "LEGACY_HEADER_MISSING" || reason === "LEGACY_WINDOW_CLOSED") console.log("LEGACY");
else console.log("INVALID:" + reason);
' 2>/dev/null || echo "UNKNOWN"
}

show_config() {
  grep -E '^PAYSTACK_(WEBHOOK_KEY_ID|WEBHOOK_SECRET|HISTORICAL_WEBHOOK_KEY_ID|HISTORICAL_WEBHOOK_SECRET|LEGACY_WEBHOOK_UNTIL)=' .env \
    | sed -E 's/^(PAYSTACK_(HISTORICAL_)?WEBHOOK_SECRET)=.+/\1=whsec_****/' || true
}

run_remote() {
  local app="${ARU_APP_DIR:-/home/ubuntu/WEAZ_Backend}"
  local secret="" key_id="" backup="" mode ready=1 consistent=1 expected="" tmp
  cd "$app" 2>/dev/null || stop "app folder $app not found."
  [ -f .env ] || stop ".env not found in $app."
  command -v flock > /dev/null || stop "flock is not installed."
  exec 9> "${ARU_LOCK_DIR:-/tmp}/aru-paystack-signing.lock"
  flock -n 9 || stop "another signing change is running."
  IFS= read -r secret || true
  IFS= read -r key_id || true

  [ "$(value_of PAYSTACK_DEPLOYMENT)" = "sit" ] || stop "PAYSTACK_DEPLOYMENT is not sit."
  case "$(value_of PAYSTACK_SECRET_KEY)" in sk_test_?*) ;; *) stop "the active Paystack secret key is not a test key." ;; esac
  case "$(value_of PAYSTACK_HISTORICAL_SECRET_KEY)" in ""|sk_test_?*) ;; *) stop "the historical Paystack secret key is not a test key." ;; esac
  case "$(value_of PAYSTACK_PUBLIC_KEY)" in ""|pk_test_?*) ;; *) stop "the Paystack public key is not a test key." ;; esac
  if grep -Eq '^PAYSTACK_[A-Z_]+=["'\'']?(sk|pk|rk)_live_' .env; then stop "a live Paystack key is present."; fi

  if [ "$MODE" = "set" ]; then
    valid_secret "$secret" || stop "the signing secret must start with whsec_."
    if [ -n "$key_id" ]; then
      valid_key_id "$key_id" || stop "the key ID is not a valid whk_ identifier."
      [ "$key_id" != "$(value_of PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID)" ] || stop "this key ID is already set for the historical account."
    fi
    [ "$secret" != "$(value_of PAYSTACK_HISTORICAL_WEBHOOK_SECRET)" ] || stop "this secret is already set for the historical account."
  fi

  if [ "$MODE" != "check" ]; then
    backup=".env.bak-signing-$(date -u +%Y%m%dT%H%M%SZ)"
    cp -p .env "$backup"
    chmod 600 "$backup"
    tmp="$(mktemp "$app/.env.signing.XXXXXX")"
    grep -vE '^PAYSTACK_WEBHOOK_(SECRET|KEY_ID)=' .env > "$tmp" || true
    if [ "$MODE" = "set" ]; then
      printf 'PAYSTACK_WEBHOOK_SECRET=%s\n' "$secret" >> "$tmp"
      [ -z "$key_id" ] || printf 'PAYSTACK_WEBHOOK_KEY_ID=%s\n' "$key_id" >> "$tmp"
    fi
    cat "$tmp" > .env
    rm -f "$tmp"
    echo "Backup saved on the server as $app/$backup"
    if [ "$(grep -c '^PAYSTACK_WEBHOOK_SECRET=' .env || true)" != "$([ "$MODE" = "set" ] && echo 1 || echo 0)" ]; then consistent=0; fi
    restart_services
  fi

  wait_ready || ready=0
  mode="$(business_mode)"
  show_config
  echo "Business merchant webhook check: $mode"
  if [ "$ready" = "1" ]; then echo "Readiness: ready"; else echo "Readiness: NOT ready"; fi
  if [ "$consistent" != "1" ]; then echo "Configuration lines are not as expected."; fi

  case "$MODE" in
    set) expected=MODERN ;;
    remove) expected=LEGACY ;;
  esac
  local ok=0
  if [ "$ready" = "1" ] && [ "$consistent" = "1" ]; then
    if [ -n "$expected" ] && [ "$mode" = "$expected" ]; then ok=1; fi
    if [ -z "$expected" ] && [[ "$mode" == MODERN || "$mode" == LEGACY ]]; then ok=1; fi
  fi
  if [ "$ok" = "1" ]; then
    case "$MODE" in
      set) echo "Done. Make one test-mode payment on SIT, then check the logs (runbook section 5.1)." ;;
      remove) echo "Signing secret removed. The business account uses the legacy check until PAYSTACK_LEGACY_WEBHOOK_UNTIL." ;;
      check) echo "Check complete. Nothing was changed." ;;
    esac
    return 0
  fi

  if [ -n "$backup" ]; then
    cp -p "$backup" .env
    restart_services
    if wait_ready; then
      echo "Rolled back: the previous configuration was restored from $backup and the services are ready."
    else
      echo "Rolled back from $backup, but the services are NOT ready. Check: pm2 status; pm2 logs weaz-api --lines 100"
    fi
  fi
  exit 1
}

if [ "$ROLE" = "remote" ]; then
  run_remote
else
  run_local
fi
