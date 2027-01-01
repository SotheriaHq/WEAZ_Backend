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
suffix="${tmp##*-}"
[[ "$suffix" =~ ^[A-Za-z0-9]{8}$ ]]
readonly unit="aru-seed-ssh-disposable-$suffix.service"
[[ "$(systemctl show "$unit" -p LoadState --value)" == not-found ]]
unit_started=0;invocation='';control_group='';listener_pid='';config_sha=''
created=0;made_rundir=0;fixture_uid=''
if [[ ! -e /run/sshd ]];then install -d -m 0755 /run/sshd;made_rundir=1;fi
cleanup(){
  local rc=$?
  set +e
  if [[ "$unit_started" == 1 ]];then
    # Only the uniquely created disposable unit, not the runner's real SSH.
    # Verify immutable owned service identity/config before any stop.
    local load current_inv current_group current_exec current_pid current_kill current_port
    load="$(systemctl show "$unit" -p LoadState --value)" || rc=1
    if [[ "$load" == loaded ]];then
      current_inv="$(systemctl show "$unit" -p InvocationID --value)" || rc=1
      current_group="$(systemctl show "$unit" -p ControlGroup --value)" || rc=1
      current_exec="$(systemctl show "$unit" -p ExecStart --value)" || rc=1
      current_pid="$(systemctl show "$unit" -p MainPID --value)" || rc=1
      current_kill="$(systemctl show "$unit" -p KillMode --value)" || rc=1
      current_port="$(ss -H -ltnp "sport = :$port")" || rc=1
      if [[ -n "$invocation" && -n "$fixture_uid" && "$(id -u "$fixture" 2>/dev/null)" == "$fixture_uid" && "$current_inv" == "$invocation" && "$current_group" == "$control_group" &&
            "$current_kill" == control-group && "$current_exec" == *"/usr/sbin/sshd -D -f $tmp/sshd.conf -E $tmp/sshd.log"* &&
            "$current_pid" == "$listener_pid" && "$current_port" == *"127.0.0.1:$port"* && "$current_port" == *"pid=$listener_pid,"* && "$(sha256sum "$tmp/sshd.conf" | awk '{print $1}')" == "$config_sha" ]];then
        systemctl stop "$unit" || rc=1
      else
        echo 'unverified disposable SSH unit; no stop' >&2;rc=1
      fi
    elif [[ "$load" != not-found ]];then
      rc=1
    fi
  fi
  if [[ "$created" == 1 ]];then
    # Service cgroup contains listener and all SSH descendants (fixture only
    # UsePAM=no prevents creation of separate pam_systemd user scope).
    # Bounded wait for exact cgroup + newly-created UID to be empty.
    if [[ -n "$fixture_uid" && "$(id -u "$fixture" 2>/dev/null)" == "$fixture_uid" && "$control_group" == "/system.slice/$unit" ]] &&
      python3 -I - "$fixture_uid" "$fixture" "$tmp" "$control_group" <<'PY'
import os,pathlib,sys,time
uid=int(sys.argv[1]);name=sys.argv[2];tmp=sys.argv[3];group=sys.argv[4]
root=pathlib.Path('/sys/fs/cgroup'+group)
def snapshot():
    matches=[]
    for p in pathlib.Path('/proc').iterdir():
        if not p.name.isdecimal():continue
        try:
            status=(p/'status').read_text()
            uids=[int(x) for x in next(l for l in status.splitlines() if l.startswith('Uid:')).split()[1:]]
            if uid not in uids[:2]:continue
            stat=(p/'stat').read_text();fields=stat[stat.rfind(')')+2:].split()
            cmd=(p/'cmdline').read_bytes().replace(b'\x00',b' ').decode(errors='replace')
            comm=(p/'comm').read_text().strip()
            # Only known synthetic fixture title/paths can be displayed.
            safe_cmd=cmd[:240] if name in cmd or tmp in cmd else '<unverified command omitted>'
            matches.append((p.name,uids[0],uids[1],fields[0],fields[19],comm,safe_cmd))
        except (FileNotFoundError,ProcessLookupError,StopIteration):continue
    return matches
def cgroup_pids():
    if not root.exists():return []
    result=[]
    for p in root.rglob('cgroup.procs'):
        try:result.extend(p.read_text().split())
        except FileNotFoundError:continue
    return result
until=time.monotonic()+12
while time.monotonic()<until:
    if not snapshot() and not cgroup_pids():raise SystemExit(0)
    time.sleep(.1)
for row in snapshot():print('fixture residue PID/realUID/effectiveUID/state/starttime/comm/cmd:',*row,file=sys.stderr)
print('fixture cgroup residue PIDs:',cgroup_pids(),file=sys.stderr)
raise SystemExit(1)
PY
    then
      userdel "$fixture" || rc=1
    else
      echo 'fixture UID/cgroup residue or unverified ownership; no forced user deletion' >&2
      rc=1
    fi
  fi
  if [[ "$made_rundir" == 1 ]];then rmdir /run/sshd || rc=1;fi
  if ! getent passwd "$fixture" >/dev/null && [[ "$tmp" == /tmp/aru-seed-ssh-fixture-* && -d "$tmp" && ! -L "$tmp" && "$(stat -c %u "$tmp")" == 0 ]];then rm -rf --one-file-system -- "$tmp" || rc=1;fi
  ! getent passwd "$fixture" >/dev/null || rc=1
  ! getent group "$fixture" >/dev/null || rc=1
  [[ ! -e "$tmp" ]] || rc=1
  # Transient --collect removal is asynchronous; wait only for exact unit.
  local final_load=''
  for _ in {1..30};do
    final_load="$(systemctl show "$unit" -p LoadState --value)" || { rc=1;break; }
    [[ "$final_load" == not-found ]] && break
    sleep .1
  done
  [[ "$final_load" == not-found ]] || rc=1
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
UsePAM no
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
for line in 'usepam no' 'port 22229' 'listenaddress 127.0.0.1:22229' 'authenticationmethods publickey' 'pubkeyauthentication yes' 'pubkeyacceptedalgorithms ssh-ed25519' 'authorizedkeyscommand none' 'authorizedprincipalsfile none' 'authorizedprincipalscommand none' 'trustedusercakeys none' 'permituserenvironment no' 'permittty no' 'disableforwarding yes' 'permituserrc no' "forcecommand $tmp/gate" "authorizedkeysfile $tmp/authorized"; do grep -Fxq "$line" <<<"$effective";done
config_sha="$(sha256sum "$tmp/sshd.conf" | awk '{print $1}')"
systemd-run --quiet --collect --unit="$unit" --property=Type=exec --property=KillMode=control-group --property=TimeoutStopSec=5s --property=SendSIGKILL=yes --property=Restart=no --property=RuntimeMaxSec=60s -- /usr/sbin/sshd -D -f "$tmp/sshd.conf" -E "$tmp/sshd.log"
unit_started=1
invocation="$(systemctl show "$unit" -p InvocationID --value)"
control_group="$(systemctl show "$unit" -p ControlGroup --value)"
listener_pid="$(systemctl show "$unit" -p MainPID --value)"
[[ "$invocation" =~ ^[a-f0-9]{32}$ && "$control_group" == "/system.slice/$unit" && "$listener_pid" =~ ^[1-9][0-9]*$ ]]
[[ "$(systemctl show "$unit" -p KillMode --value)" == control-group ]]
[[ "$(systemctl show "$unit" -p ExecStart --value)" == *"/usr/sbin/sshd -D -f $tmp/sshd.conf -E $tmp/sshd.log"* ]]
for i in {1..30};do if [[ -n "$(ss -H -ltn "sport = :$port")" ]];then break;fi;sleep .1;done
listener="$(ss -H -ltnp "sport = :$port")"
[[ "$listener" == *"127.0.0.1:$port"* && "$listener" == *"pid=$listener_pid,"* ]]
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
