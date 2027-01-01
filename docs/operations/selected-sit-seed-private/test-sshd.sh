#!/usr/bin/env bash
# Actual disposable GitHub-hosted Linux OpenSSH/systemd negative fixture only.
set -Eeuo pipefail
set +x
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(id -u)" == 0 ]]
readonly fixture=aru-seed-ssh-fixture
readonly port=22229
! getent passwd "$fixture" >/dev/null
! getent group "$fixture" >/dev/null
[[ -z "$(ss -H -ltn "sport = :$port")" ]]
tmp="$(mktemp -d /tmp/aru-seed-ssh-fixture-XXXXXXXX)"
chmod 0755 "$tmp"
src="$(cd "$(dirname "$0")" && pwd)"
pid=''
created=0;made_rundir=0;fixture_uid=''
if [[ ! -e /run/sshd ]];then install -d -m 0755 /run/sshd;made_rundir=1;fi
cleanup(){
  local rc=$?
  set +e
  if [[ -n "$pid" ]];then
    if kill -0 "$pid" 2>/dev/null;then
      kill -TERM "$pid" 2>/dev/null || rc=1
      for _ in {1..30};do kill -0 "$pid" 2>/dev/null || break;sleep .1;done
    fi
    if kill -0 "$pid" 2>/dev/null;then rc=1;else wait "$pid" 2>/dev/null || true;fi
  fi
  if [[ "$created" == 1 ]];then
    # New fixture-only UID was absent before creation. Give sshd session
    # children time to exit, then TERM ONLY a verified exact fixture child.
    # Unknown PID/identity, zombies or residue fail closed; no pkill/user-wide
    # broad signal, no force user deletion. PID starttime protects reuse.
    if [[ -n "$fixture_uid" && "$(id -u "$fixture" 2>/dev/null)" == "$fixture_uid" ]] &&
      python3 -I - "$fixture_uid" "$fixture" "$tmp" <<'PY'
import os,pathlib,signal,sys,time
uid=int(sys.argv[1]);name=sys.argv[2];tmp=sys.argv[3]
def snapshot():
    matches={}
    for p in pathlib.Path('/proc').iterdir():
        if not p.name.isdecimal():continue
        try:
            status=(p/'status').read_text()
            uids=[int(x) for x in next(l for l in status.splitlines() if l.startswith('Uid:')).split()[1:]]
            if uid not in uids[:2]:continue
            stat=(p/'stat').read_text();fields=stat[stat.rfind(')')+2:].split()
            start=fields[19];state=fields[0]
            cmd=(p/'cmdline').read_bytes().replace(b'\x00',b' ').decode(errors='replace')
            comm=(p/'comm').read_text().strip()
            owned=(uids[0]==uid and uids[1]==uid and
              ((comm in ('sshd','sshd-session','sshd-auth') and name in cmd) or
               ((tmp+'/gate') in cmd and comm in ('sh','bash','python3','python3.12','gate')) or
               ((tmp+'/root-only') in cmd and comm=='cat')))
            matches[int(p.name)]=(start,state,owned)
        except (FileNotFoundError,ProcessLookupError,StopIteration):continue
    return matches
def wait_empty(seconds):
    until=time.monotonic()+seconds
    while time.monotonic()<until:
        if not snapshot():return True
        time.sleep(.1)
    return not snapshot()
if wait_empty(3):raise SystemExit(0)
for pid,(start,state,owned) in snapshot().items():
    if state=='Z':continue
    if not owned:raise SystemExit(1)
    current=snapshot().get(pid)
    if current and current[0]==start and current[2]:
        try:os.kill(pid,signal.SIGTERM)
        except ProcessLookupError:pass
if not wait_empty(5):raise SystemExit(1)
PY
    then
      userdel "$fixture" || rc=1
    else
      echo 'fixture UID process residue or unverified identity; no forced user deletion' >&2
      rc=1
    fi
  fi
  if [[ "$made_rundir" == 1 ]];then rmdir /run/sshd || rc=1;fi
  # Fixture-owned unique mktemp directory on official isolated runner only.
  # Preserve diagnostic residue if exact fixture identity was not cleaned.
  if ! getent passwd "$fixture" >/dev/null && [[ "$tmp" == /tmp/aru-seed-ssh-fixture-* && -d "$tmp" && ! -L "$tmp" && "$(stat -c %u "$tmp")" == 0 ]];then rm -rf --one-file-system -- "$tmp" || rc=1;fi
  ! getent passwd "$fixture" >/dev/null || rc=1
  ! getent group "$fixture" >/dev/null || rc=1
  [[ ! -e "$tmp" ]] || rc=1
  exit "$rc"
}
trap cleanup EXIT
useradd --system --user-group --no-create-home --home-dir "$tmp" --shell /bin/sh "$fixture"
created=1;fixture_uid="$(id -u "$fixture")"
# Synthetic password hash only on isolated fixture; password auth remains off.
usermod -p "$(openssl passwd -6 "$(openssl rand -hex 32)")" "$fixture"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/host"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/client"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/other"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/ca"
ssh-keygen -q -s "$tmp/ca" -I fixture -n "$fixture" -V -1m:+5m "$tmp/other.pub"
expiry="$(date -u -d '+5 minutes' +%Y%m%d%H%M%SZ)"
printf 'restrict,expiry-time="%s",command="%s/gate" %s\n' "$expiry" "$tmp" "$(cat "$tmp/client.pub")" >"$tmp/authorized"
chmod 0644 "$tmp/authorized"
sed "s@/run/aru-sit-seed/broker.sock@$tmp/inert.sock@g" "$src/aru-sit-seed-gate.py" >"$tmp/gate"
chmod 0755 "$tmp/gate"
printf 'not a real credential\n' >"$tmp/root-only";chmod 0600 "$tmp/root-only"
printf '[127.0.0.1]:%s %s\n' "$port" "$(cut -d' ' -f1,2 "$tmp/host.pub")" >"$tmp/known"
cat >"$tmp/sshd.conf" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $tmp/host
PidFile $tmp/sshd.pid
UsePAM yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitUserEnvironment no
PermitRootLogin no
TrustedUserCAKeys $tmp/ca.pub
LogLevel ERROR
Subsystem sftp internal-sftp
EOF
sed -e "s/Match User aru-sit-seed/Match User $fixture/" -e "s@/opt/aru-sit-seed/gate@$tmp/gate@" -e "s@/etc/ssh/authorized_keys/%u@$tmp/authorized@" "$src/aru-sit-seed.conf" >>"$tmp/sshd.conf"
/usr/sbin/sshd -t -f "$tmp/sshd.conf"
effective="$(/usr/sbin/sshd -T -f "$tmp/sshd.conf" -C "user=$fixture,host=localhost,addr=127.0.0.1")"
for line in 'authenticationmethods publickey' 'pubkeyauthentication yes' 'pubkeyacceptedalgorithms ssh-ed25519' 'authorizedkeyscommand none' 'authorizedprincipalsfile none' 'authorizedprincipalscommand none' 'trustedusercakeys none' 'permituserenvironment no' 'permittty no' 'disableforwarding yes' 'permituserrc no' "forcecommand $tmp/gate" "authorizedkeysfile $tmp/authorized"; do grep -Fxq "$line" <<<"$effective";done
/usr/sbin/sshd -D -f "$tmp/sshd.conf" -E "$tmp/sshd.log" &
pid=$!
for i in {1..30};do if [[ -n "$(ss -H -ltn "sport = :$port")" ]];then break;fi;sleep .1;done
[[ -n "$(ss -H -ltn "sport = :$port")" ]]
opts=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$tmp/known" -o IdentitiesOnly=yes -o ConnectTimeout=3 -p "$port" -i "$tmp/client")
dest="$fixture@127.0.0.1"
# Sole correct key authenticates but reaches inert fixed gate only.
set +e
printf '{}\n' | ssh -T "${opts[@]}" "$dest" >"$tmp/out" 2>"$tmp/err";rc=$?
set -e
[[ "$rc" == 1 && "$(cat "$tmp/out")" == '{"ok":false}' ]]
for command in id 'sudo -n id' 'cat /etc/shadow' 'internal-sftp';do
  set +e
  ssh -T "${opts[@]}" "$dest" "$command" </dev/null >"$tmp/out" 2>"$tmp/err";rc=$?
  set -e
  [[ "$rc" == 1 && "$(cat "$tmp/out")" == '{"ok":false}' ]]
done
# Actual subsystem, PTY, forwarding and certificate denial; a timeout or
# killed SSH client is NOT evidence. Inspect specific transport rejection.
negative(){
  set +e
  timeout --kill-after=1s 5s "$@" </dev/null >"$tmp/out" 2>"$tmp/err";rc=$?
  set -e
  [[ "$rc" != 0 && "$rc" != 124 && "$rc" != 137 && "$rc" != 143 ]]
}
negative ssh -T -s "${opts[@]}" "$dest" sftp
[[ "$rc" == 1 && "$(cat "$tmp/out")" == '{"ok":false}' ]] || { [[ "$rc" == 255 ]] && grep -Eiq 'subsystem request failed|subsystem request rejected' "$tmp/err"; }
negative ssh -tt "${opts[@]}" "$dest" id
grep -Eiq 'PTY allocation request failed|PTY allocation request denied' "$tmp/err"
negative ssh -N -o ExitOnForwardFailure=yes -R 0:127.0.0.1:1 "${opts[@]}" "$dest"
[[ "$rc" == 255 ]]
grep -Eiq 'remote port forwarding failed|remote forwarding request failed|administratively prohibited' "$tmp/err"
negative ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$tmp/known" -o IdentitiesOnly=yes -o ConnectTimeout=3 -p "$port" -i "$tmp/other" -o "CertificateFile=$tmp/other-cert.pub" "$dest" id
[[ "$rc" == 255 ]]
grep -Eiq 'Permission denied \(publickey' "$tmp/err"
! runuser -u "$fixture" -- cat "$tmp/root-only" >/dev/null 2>&1
[[ "$(id -Gn "$fixture")" == "$fixture" ]]
printf 'actual disposable OpenSSH sole key, no command/subsystem/TTY/forwarding/certificate/root-secret access passed.\n'
