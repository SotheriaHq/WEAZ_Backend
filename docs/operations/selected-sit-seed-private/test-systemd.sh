#!/usr/bin/env bash
# Actual systemd socket activation in isolated GitHub-hosted Linux only.
set -Eeuo pipefail
set +x
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(id -u)" == 0 ]]
node="${SELECTED_SIT_FIXTURE_NODE:?absolute fixture Node required}"
[[ "$node" == /* && -x "$node" && "$("$node" -p 'process.versions.node.split(".")[0]')" == 22 ]]
readonly fixture=aru-seed-systemd-fixture
readonly unit=aru-seed-systemd-fixture
! getent passwd "$fixture" >/dev/null
! getent group "$fixture" >/dev/null
for f in "/run/systemd/system/$unit.socket" "/run/systemd/system/$unit@.service";do [[ ! -e "$f" && ! -L "$f" ]];done
tmp="$(mktemp -d /run/aru-seed-systemd-fixture-XXXXXXXX)"
chmod 0755 "$tmp"
src="$(cd "$(dirname "$0")" && pwd)"
# Bind the regression to the actual production install destination names, not fixture-only aliases.
installed_socket="$(sed -n 's|^socket=/etc/systemd/system/||p' "$src/install-inert.sh")"
installed_service="$(sed -n 's|^service=/etc/systemd/system/||p' "$src/install-inert.sh")"
[[ "$installed_socket" == aru-sit-seed-broker.socket && "$installed_service" == "${installed_socket%.socket}@.service" ]]
[[ -f "$src/$installed_socket" && ! -L "$src/$installed_socket" && -f "$src/$installed_service" && ! -L "$src/$installed_service" ]]
! grep -Eq '^Service=' "$src/$installed_socket" # Accept=yes resolves the matching template itself
created=0;units=0
cleanup(){
  local rc=$?
  set +e
  if [[ "$units" == 1 ]];then
    systemctl stop "$unit.socket" || rc=1
    rows="$(systemctl list-units --all --plain --no-legend "$unit@*.service")" || rc=1
    while read -r name rest;do
      [[ -z "$name" ]] && continue
      if [[ "$name" == "$unit@"*.service ]];then systemctl stop "$name" || rc=1;systemctl reset-failed "$name" 2>/dev/null || true;else rc=1;fi
    done <<<"$rows"
    rm -- "/run/systemd/system/$unit.socket" "/run/systemd/system/$unit@.service" || rc=1
    systemctl daemon-reload || rc=1
  fi
  [[ "$created" == 1 ]] && { userdel "$fixture" || rc=1; }
  if [[ "$tmp" == /run/aru-seed-systemd-fixture-* && -d "$tmp" && ! -L "$tmp" && "$(stat -c %u "$tmp")" == 0 ]];then rm -rf --one-file-system -- "$tmp" || rc=1;fi
  ! getent passwd "$fixture" >/dev/null || rc=1
  [[ ! -e "$tmp" ]] || rc=1
  exit "$rc"
}
trap cleanup EXIT
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$fixture"
created=1
peeruid="$(id -u "$fixture")";brokeruid="$(id -u nobody)";brokergid="$(id -g nobody)"
[[ "$peeruid" != "$brokeruid" && "$peeruid" != 0 && "$brokeruid" != 0 ]]
python3 - "$src" "$tmp" "$peeruid" "$brokeruid" "$brokergid" "$unit" "$node" <<'PY'
import hashlib,json,os,pathlib,subprocess,sys
src,tmp,peer,broker,gid,unit,node=sys.argv[1:];root=pathlib.Path(tmp);artifact=root/'artifact';artifact.mkdir(mode=0o755)
policy=root/'policy.json';runner=artifact/'fixed-runner.js'
# Compile the exact dependency-free TypeScript guard into the disposable
# artifact (the full backend build/typecheck remains independently mandatory).
repo=pathlib.Path(src).parents[2]
guard_source=repo/'src/auth/access/selected-sit-seed-credential.private.ts'
guard=artifact/'credential-guard.js'
compile_guard='const fs=require("fs");const ts=require(require.resolve("typescript",{paths:[process.argv[1]]}));const r=ts.transpileModule(fs.readFileSync(process.argv[2],"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},reportDiagnostics:true});if(r.diagnostics?.some(x=>x.category===ts.DiagnosticCategory.Error))process.exit(1);fs.writeFileSync(process.argv[3],r.outputText,{flag:"wx",mode:0o644});'
subprocess.run([node,'-e',compile_guard,str(repo),str(guard_source),str(guard)],check=True)
guard.chmod(0o644)
prefix='/run/credentials/'+unit+'@'
runner.write_text('const fs=require("node:fs");const {verifySelectedSitSeedCredential}=require("./credential-guard.js");(async()=>{const p=verifySelectedSitSeedCredential(process.env.CREDENTIALS_DIRECTORY,process.getuid(),process.env.ARU_SEED_VERIFIED_CREDENTIAL_ACL,'+json.dumps(prefix)+');const chunks=[];for await(const raw of process.stdin)chunks.push(Buffer.from(raw));const mode=fs.lstatSync(p).mode&0o777;const acl=mode!==0o440||Boolean(process.env.ARU_SEED_VERIFIED_CREDENTIAL_ACL);console.log(JSON.stringify({peer:process.env.ARU_SEED_VERIFIED_PEER_UID,broker:process.getuid(),credential:fs.readFileSync(p,"utf8")==="fixture-only\\n",acl,stdinExact:Buffer.concat(chunks).toString("utf8")==="{\\"probe\\":\\"synthetic\\"}\\n"}));})().catch(()=>process.exit(1));\n');runner.chmod(0o644)
code=(pathlib.Path(src)/'aru-sit-seed-peer.py').read_text()
code=code.replace('POLICY="/etc/aru-sit-seed/policy.json"',f'POLICY={str(policy)!r}').replace('NODE="/usr/bin/node"',f'NODE={node!r}')
code=code.replace('RUNNER="/opt/aru-sit-seed/current/dist/auth/access/selected-sit-seed-broker-runtime.private.js"',f'RUNNER={str(runner)!r}').replace('ROOT="/opt/aru-sit-seed/current"',f'ROOT={str(artifact)!r}')
code=code.replace('root_dir("/opt");root_dir("/opt/aru-sit-seed");root_dir(ROOT)',f'root_dir({tmp!r});root_dir(ROOT)').replace('os.chdir("/opt/aru-sit-seed/current")',f'os.chdir({str(artifact)!r})')
code=code.replace('os.execve(NODE,[NODE,"-r","/opt/aru-sit-seed/current/node_modules/module-alias/register",RUNNER],env)','os.execve(NODE,[NODE,RUNNER],env)').replace('/run/credentials/aru-sit-seed-broker@','/run/credentials/'+unit+'@')
ns={'__name__':'fixture'};exec(compile(code,'fixture-peer','exec'),ns)
digest=ns['artifact_digest'](str(artifact));manifest=artifact/'reviewed-source-manifest.json';manifest.write_text(json.dumps({'commit':'a'*40,'tree':'b'*40,'artifactTreeSha256':digest}));manifest.chmod(0o644)
policy.write_text(json.dumps({'peerUid':int(peer),'brokerUid':int(broker),'commit':'a'*40,'tree':'b'*40,'artifactTreeSha256':digest,'manifestSha256':hashlib.sha256(manifest.read_bytes()).hexdigest(),'runnerSha256':hashlib.sha256(runner.read_bytes()).hexdigest()}));os.chown(policy,0,int(gid));policy.chmod(0o640)
launcher=root/'peer.py';launcher.write_text(code);launcher.chmod(0o755)
(root/'credential').write_text('fixture-only\n');(root/'credential').chmod(0o600)
PY
sed -e "s@/run/aru-sit-seed/broker.sock@$tmp/broker.sock@" -e "s/SocketUser=aru-sit-seed/SocketUser=$fixture/" -e "s/SocketGroup=aru-sit-seed/SocketGroup=$fixture/" "$src/$installed_socket" >"/run/systemd/system/$unit.socket"
sed -e "s@ExecStart=/opt/aru-sit-seed/peer.py@ExecStart=$tmp/peer.py@" -e 's/User=aru-sit-seed-broker/User=nobody/' -e 's/Group=aru-sit-seed-broker/Group=nogroup/' -e "s@LoadCredential=db-url:/etc/aru-sit-seed/db-url@LoadCredential=db-url:$tmp/credential@" "$src/$installed_service" >"/run/systemd/system/$unit@.service"
units=1
systemd-analyze verify "/run/systemd/system/$unit.socket" "/run/systemd/system/$unit@.service"
systemctl daemon-reload
systemctl start "$unit.socket"
[[ "$(systemctl show "$unit.socket" -p ActiveState --value)" == active ]]
client='import socket,sys;s=socket.socket(socket.AF_UNIX);s.settimeout(5);s.connect(sys.argv[1]);s.sendall(bytes.fromhex("7b2270726f6265223a2273796e746865746963227d0a"));s.shutdown(socket.SHUT_WR);b=b"";exec("while True:\n x=s.recv(2048)\n if not x:break\n b+=x");print(b.decode(),end="")'
out="$(runuser -u "$fixture" -- python3 -c "$client" "$tmp/broker.sock")"
python3 - "$out" "$peeruid" "$brokeruid" <<'PY'
import json,sys
assert json.loads(sys.argv[1])=={'peer':sys.argv[2],'broker':int(sys.argv[3]),'credential':True,'acl':True,'stdinExact':True}
PY
set +e
runuser -u nobody -- python3 -c "$client" "$tmp/broker.sock" >"$tmp/wrong-peer.out" 2>"$tmp/wrong-peer.err";rc=$?
set -e
[[ "$rc" != 0 && ! -s "$tmp/wrong-peer.out" ]]
grep -Eq 'PermissionError: \[Errno 13\] Permission denied' "$tmp/wrong-peer.err"
set +e
runuser -u "$fixture" -- cat "$tmp/credential" >"$tmp/cred.out" 2>"$tmp/cred.err";rc=$?
set -e
[[ "$rc" != 0 && ! -s "$tmp/cred.out" ]]
grep -qi 'Permission denied' "$tmp/cred.err"
for i in {1..30};do active="$(systemctl list-units --state=active --plain --no-legend "$unit@*.service")";[[ -z "$active" ]] && break;sleep .1;done
[[ -z "$active" ]]
failed_before="$(systemctl list-units --state=failed --plain --no-legend "$unit@*.service")"
[[ -z "$failed_before" ]]
chmod 0666 "$tmp/policy.json"
# Correct peer must actually connect, drain EOF and exit successfully, but
# receive no response. Broker instance must fail due policy rejection.
# Use connect/EOF-only here: the launcher must reject before reading, so a
# payload would leave unread bytes and can reset the socket legitimately.
# The positive case above still proves actual Node consumes exact JSON stdin.
negative_client='import socket,sys;s=socket.socket(socket.AF_UNIX);s.settimeout(5);s.connect(sys.argv[1]);s.shutdown(socket.SHUT_WR);b=b"";exec("while True:\n x=s.recv(2048)\n if not x:break\n b+=x");print(b.decode(),end="")'
runuser -u "$fixture" -- python3 -c "$negative_client" "$tmp/broker.sock" >"$tmp/rejected.out" 2>"$tmp/rejected.err"
[[ ! -s "$tmp/rejected.out" && ! -s "$tmp/rejected.err" ]]
failed=''
for i in {1..50};do failed="$(systemctl list-units --state=failed --plain --no-legend "$unit@*.service")";[[ -n "$failed" ]] && break;sleep .1;done
[[ -n "$failed" && "$(printf '%s\n' "$failed" | wc -l)" == 1 ]]
failed_unit="$(awk '{print $1}' <<<"$failed")"
[[ "$failed_unit" == "$unit@"*.service ]]
[[ "$(systemctl show "$failed_unit" -p ActiveState --value)" == failed ]]
[[ "$(systemctl show "$failed_unit" -p Result --value)" == exit-code ]]
[[ "$(systemctl show "$failed_unit" -p ExecMainStatus --value)" == 1 ]]
printf 'actual disposable systemd canonical socket, real Node credential ACL guard and socket stdin, peer UID and writable-policy denial passed.\n'
