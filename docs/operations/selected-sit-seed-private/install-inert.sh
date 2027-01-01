#!/usr/bin/env bash
# PRIVATE SOURCE ONLY. Inert install, no DB credential, no service start, no seed.
set -Eeuo pipefail
set +x
umask 077
[[ "$(id -u)" == 0 && "$#" == 1 && "$1" =~ ^[a-f0-9]{64}$ ]]
# This single digest is provided out-of-band from the independent reviewed artifact record, not the staged manifest itself.
readonly reviewed_manifest_sha="$1"
stage=/run/aru-sit-seed-install
artifact=/opt/aru-sit-seed
policy=/etc/aru-sit-seed
run=/run/aru-sit-seed
sshdir=/etc/ssh/authorized_keys
key="$sshdir/aru-sit-seed"
match=/etc/ssh/sshd_config.d/90-aru-sit-seed.conf
gate=/opt/aru-sit-seed/gate
launcher=/opt/aru-sit-seed/peer.py
socket=/etc/systemd/system/aru-sit-seed-broker.socket
service=/etc/systemd/system/aru-sit-seed-broker@.service
home=/opt/aru-sit-seed/home
state="$policy/inert-install-state.json"
# Fixed root-only staging inputs, independently reviewed out of band; no
# caller path, argv, credential, role or arbitrary source/command.
[[ -d "$stage" && ! -L "$stage" && "$(stat -c '%u:%a' "$stage")" == 0:700 ]]
for f in approved-manifest.json authorized-key gate.py peer.py ssh.conf socket service; do
  [[ -f "$stage/$f" && ! -L "$stage/$f" && "$(stat -c '%u:%a' "$stage/$f")" == 0:600 ]]
done
[[ -d "$stage/artifact" && ! -L "$stage/artifact" ]]
[[ "$(sha256sum "$stage/approved-manifest.json" | awk '{print $1}')" == "$reviewed_manifest_sha" ]]
for n in aru-sit-seed aru-sit-seed-broker; do
  ! getent passwd "$n" >/dev/null; ! getent group "$n" >/dev/null
done
for p in "$artifact" "$policy" "$run" "$key" "$match" "$gate" "$launcher" "$socket" "$service" "$home" /etc/systemd/system/aru-sit-seed.socket; do
  [[ ! -e "$p" && ! -L "$p" ]]
done
# Existing shared dirs, if present, must be trusted; never chmod/replace them.
for d in /opt /etc /etc/ssh /etc/ssh/sshd_config.d /etc/systemd/system; do
  [[ -d "$d" && ! -L "$d" && "$(stat -c %u "$d")" == 0 ]]
  ! find "$d" -maxdepth 0 -perm /022 | grep -q .
done
if [[ -e "$sshdir" ]]; then
  [[ -d "$sshdir" && ! -L "$sshdir" && "$(stat -c %u "$sshdir")" == 0 ]]
  ! find "$sshdir" -maxdepth 0 -perm /022 | grep -q .
  [[ -z "$(find "$sshdir" -mindepth 1 -maxdepth 1 -print -quit)" ]] # no unrelated keys touched
fi
sshd -t
# PermitUserEnvironment is global-only in OpenSSH, not legal under Match.
# Existing effective global value must already be no; never weaken or edit it.
before_effective="$(sshd -T -C user=aru-sit-seed,host=localhost,addr=127.0.0.1)"
grep -Fxq 'permituserenvironment no' <<<"$before_effective"
old_keys_digest="$(sha256sum /home/ubuntu/.ssh/authorized_keys | awk '{print $1}')"
# Verify exact reviewed deployment/host/target and every staged input digest.
# No credentials copied; only safe DB target fingerprint read internally.
python3 - "$stage" <<'PY'
import hashlib,json,os,pathlib,stat,subprocess,sys,urllib.request,re,datetime,base64,struct
s=pathlib.Path(sys.argv[1]); manifest=json.loads((s/'approved-manifest.json').read_bytes())
if manifest.get('environment')!='sit' or not all(len(manifest[k])==40 for k in ('commit','tree')):raise SystemExit(1)
checkout='/home/ubuntu/WEAZ_Backend'
if subprocess.check_output(['git','-C',checkout,'branch','--show-current'],text=True).strip()!='SIT':raise SystemExit(1)
if subprocess.check_output(['git','-C',checkout,'rev-parse','HEAD'],text=True).strip()!=manifest['commit']:raise SystemExit(1)
if subprocess.check_output(['git','-C',checkout,'rev-parse','HEAD^{tree}'],text=True).strip()!=manifest['tree']:raise SystemExit(1)
for key,name in [('instanceHash','id'),('compartmentHash','compartmentId')]:
    req=urllib.request.Request('http://169.254.169.254/opc/v2/instance/'+name,headers={'Authorization':'Bearer Oracle'})
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs):return None
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    with opener.open(req,timeout=5) as r:
        if r.status!=200:raise SystemExit(1)
        value=r.read(1025)
        if not value or len(value)>1024:raise SystemExit(1)
        value=value.strip()
    if hashlib.sha256(value).hexdigest()!=manifest[key]:raise SystemExit(1)
lines=(s/'authorized-key').read_text().splitlines()
if len(lines)!=1:raise SystemExit(1)
m=re.fullmatch(r'restrict,expiry-time="([0-9]{14}Z)",command="/opt/aru-sit-seed/gate" ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?',lines[0])
if not m:raise SystemExit(1)
expiry=datetime.datetime.strptime(m[1],'%Y%m%d%H%M%SZ').replace(tzinfo=datetime.timezone.utc)
if expiry<=datetime.datetime.now(datetime.timezone.utc):raise SystemExit(1)
key=base64.b64decode(m[2],validate=True)
if len(key)!=51 or struct.unpack('>I',key[:4])[0]!=11 or key[4:15]!=b'ssh-ed25519' or struct.unpack('>I',key[15:19])[0]!=32:raise SystemExit(1)
for name in ('authorized-key','gate.py','peer.py','ssh.conf','socket','service'):
    if hashlib.sha256((s/name).read_bytes()).hexdigest()!=manifest['files'][name]:raise SystemExit(1)
# Independently reviewed artifact digest; run only already verified helper
# with __name__ changed so there is NO launcher execution.
ns={'__name__':'fixture'};exec(compile((s/'peer.py').read_bytes(),'verified-peer','exec'),ns)
if ns['artifact_digest'](str(s/'artifact'))!=manifest['artifactTreeSha256']:raise SystemExit(1)
meta=json.loads((s/'artifact'/'reviewed-source-manifest.json').read_bytes())
if meta['commit']!=manifest['commit'] or meta['tree']!=manifest['tree'] or meta['artifactTreeSha256']!=manifest['artifactTreeSha256']:raise SystemExit(1)
if hashlib.sha256((s/'artifact'/'reviewed-source-manifest.json').read_bytes()).hexdigest()!=manifest['manifestSha256']:raise SystemExit(1)
PY
# No seed is possible: the broker has no private policy or DB credential and
# its socket is NOT started. All created names/paths are exact and initially absent.
created=()
declare -A owned_inode owned_hash owned_stat
made_peer=0;made_broker=0;made_shared=0;reloaded=0;peer_uid=0;broker_uid=0;shared_stat=''
record_owned(){
  local p="$1"
  [[ ! -L "$p" && "$(stat -c %u "$p")" == 0 ]]
  created+=("$p");owned_inode["$p"]="$(stat -c %i "$p")";owned_stat["$p"]="$(stat -c "%i:%u:%g:%a:%F" "$p")"
  if [[ -f "$p" ]]; then owned_hash["$p"]="$(sha256sum "$p" | awk '{print $1}')";fi
}
owned_unchanged(){
  local p="$1"
  [[ ! -L "$p" && "$(stat -c %u "$p" 2>/dev/null)" == 0 && "$(stat -c %i "$p" 2>/dev/null)" == "${owned_inode[$p]}" && "$(stat -c "%i:%u:%g:%a:%F" "$p" 2>/dev/null)" == "${owned_stat[$p]}" ]] || return 1
  if [[ -f "$p" ]]; then [[ "$(sha256sum "$p" | awk '{print $1}')" == "${owned_hash[$p]:-}" ]];fi
}
cleanup_on_failure(){
  rc=$?; [[ "$rc" == 0 ]] && return
  set +e
  # Revoke exact dedicated key before removing its Match condition. If the
  # key changed, leave the inert restricted boundary intact for investigation.
  if [[ -n "${owned_inode[$key]:-}" && ( -e "$key" || -L "$key" ) ]]; then
    if owned_unchanged "$key";then rm -- "$key" || exit "$rc";else echo 'changed dedicated key; restricted boundary retained' >&2;exit "$rc";fi
  fi
  for ((i=${#created[@]}-1;i>=0;i--)); do
    p="${created[i]}"
    case "$p" in
      "$artifact"|"$policy"|"$home") if owned_unchanged "$p"; then rmdir -- "$p" 2>/dev/null || echo "nonempty owned path retained for exact review: $p" >&2; else echo "changed path retained: $p" >&2;fi;;
      "$key") :;;
      "$match"|"$gate"|"$launcher"|"$socket"|"$service") if owned_unchanged "$p";then rm -- "$p";else echo "changed path retained: $p" >&2;fi;;
      *) echo 'unexpected cleanup path; refusing' >&2;;
    esac
  done
  [[ "$made_peer" == 1 && "$(id -u aru-sit-seed 2>/dev/null)" == "$peer_uid" ]] && userdel aru-sit-seed
  [[ "$made_broker" == 1 && "$(id -u aru-sit-seed-broker 2>/dev/null)" == "$broker_uid" ]] && userdel aru-sit-seed-broker
  if [[ "$made_shared" == 1 ]]; then
    if [[ ! -L "$sshdir" && "$(stat -c "%i:%u:%g:%a:%F" "$sshdir" 2>/dev/null)" == "$shared_stat" ]];then rmdir -- "$sshdir" || echo "shared key directory retained" >&2;else echo "changed shared key directory retained" >&2;fi
  fi
  systemctl daemon-reload
  if [[ "$reloaded" == 1 ]]; then sshd -t && systemctl reload ssh; fi
  exit "$rc"
}
trap cleanup_on_failure EXIT
useradd --system --user-group --no-create-home --home-dir "$home" --shell /bin/sh aru-sit-seed;made_peer=1;peer_uid="$(id -u aru-sit-seed)"
useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin aru-sit-seed-broker;made_broker=1;broker_uid="$(id -u aru-sit-seed-broker)"
install -d -o root -g root -m 0755 "$artifact";record_owned "$artifact"
install -d -o root -g root -m 0755 "$home";record_owned "$home"
install -d -o root -g aru-sit-seed-broker -m 0750 "$policy";record_owned "$policy"
cp -a --no-preserve=ownership "$stage/artifact" "$artifact/current"
if [[ ! -e "$sshdir" ]]; then install -d -o root -g root -m 0755 "$sshdir";made_shared=1;shared_stat="$(stat -c "%i:%u:%g:%a:%F" "$sshdir")";fi
install -o root -g root -m 0644 "$stage/authorized-key" "$key";record_owned "$key"
install -o root -g root -m 0644 "$stage/ssh.conf" "$match";record_owned "$match"
install -o root -g root -m 0755 "$stage/gate.py" "$gate";record_owned "$gate"
install -o root -g root -m 0755 "$stage/peer.py" "$launcher";record_owned "$launcher"
install -o root -g root -m 0644 "$stage/socket" "$socket";record_owned "$socket"
install -o root -g root -m 0644 "$stage/service" "$service";record_owned "$service"
sshd -t
effective="$(sshd -T -C user=aru-sit-seed,host=localhost,addr=127.0.0.1)"
for line in 'authenticationmethods publickey' 'passwordauthentication no' 'kbdinteractiveauthentication no' 'permittty no' 'disableforwarding yes' 'permituserenvironment no' 'permituserrc no' 'forcecommand /opt/aru-sit-seed/gate' 'authorizedkeysfile /etc/ssh/authorized_keys/%u' 'pubkeyauthentication yes' 'pubkeyacceptedalgorithms ssh-ed25519' 'authorizedkeyscommand none' 'authorizedprincipalsfile none' 'authorizedprincipalscommand none' 'trustedusercakeys none'; do
  grep -Fxq "$line" <<< "$effective"
done
# No generic sudo scope for either account.
for n in aru-sit-seed aru-sit-seed-broker; do
  [[ "$(id -Gn "$n")" == "$n" ]]
  if sudo -n -l -U "$n" 2>/dev/null | grep -Eq 'may run|NOPASSWD|\(ALL'; then exit 1;fi
done
systemctl daemon-reload
[[ "$(systemctl show aru-sit-seed-broker.socket -p LoadState --value)" == loaded ]]
[[ "$(systemctl show aru-sit-seed-broker.socket -p ActiveState --value)" == inactive ]]
instances="$(systemctl list-units --all --plain --no-legend 'aru-sit-seed-broker@*.service')"
[[ -z "$instances" ]]
[[ ! -e "$policy/policy.json" && ! -e "$policy/db-url" ]]
systemctl reload ssh;reloaded=1
[[ "$old_keys_digest" == "$(sha256sum /home/ubuntu/.ssh/authorized_keys | awk '{print $1}')" ]]
# Machine IDs only; no secrets/selected identity. Actual negative SSH and
# broker isolation tests mandatory before any policy/credential injection.
python3 - "$state" "$(id -u aru-sit-seed)" "$(id -u aru-sit-seed-broker)" "$made_shared" "$old_keys_digest" <<'PY'
import hashlib,json,os,stat,sys
path,peer,broker,shared,old=sys.argv[1:]
files=['/etc/ssh/authorized_keys/aru-sit-seed','/etc/ssh/sshd_config.d/90-aru-sit-seed.conf','/opt/aru-sit-seed/gate','/opt/aru-sit-seed/peer.py','/etc/systemd/system/aru-sit-seed-broker.socket','/etc/systemd/system/aru-sit-seed-broker@.service']
dirs=['/opt/aru-sit-seed','/etc/aru-sit-seed','/opt/aru-sit-seed/home']
def inventory(root):
    output={}
    def visit(p):
        st=os.lstat(p);mode=stat.S_IMODE(st.st_mode)
        if st.st_uid!=0:raise SystemExit(1)
        item={'inode':st.st_ino,'uid':st.st_uid,'gid':st.st_gid,'mode':mode}
        if stat.S_ISLNK(st.st_mode):item.update(type='symlink',target=os.readlink(p))
        elif stat.S_ISDIR(st.st_mode):
            if mode&0o022:raise SystemExit(1)
            item.update(type='dir')
        elif stat.S_ISREG(st.st_mode):
            if mode&0o022:raise SystemExit(1)
            item.update(type='file',sha=hashlib.sha256(open(p,'rb').read()).hexdigest())
        else:raise SystemExit(1)
        output[p]=item
        if item['type']=='dir':
            for name in sorted(os.listdir(p)):visit(os.path.join(p,name))
    visit(root);return output
trees={}
for d in ('/opt/aru-sit-seed','/etc/aru-sit-seed'):trees.update(inventory(d))
external={p:inventory(p)[p] for p in files}
shared_inventory=inventory('/etc/ssh/authorized_keys')
if set(shared_inventory)!={'/etc/ssh/authorized_keys','/etc/ssh/authorized_keys/aru-sit-seed'}:raise SystemExit(1)
shared_digest=hashlib.sha256(json.dumps(shared_inventory,sort_keys=True,separators=(',',':')).encode()).hexdigest()
with open(path,'x') as f:json.dump({'externalMetadata':external,'sharedKeyDirInventory':shared_inventory,'sharedKeyDirSha256':shared_digest,'inventory':trees,'state':'inert','peerUid':int(peer),'brokerUid':int(broker),'createdSharedKeyDir':shared=='1','legacyKeysSha256':old,'files':{p:hashlib.sha256(open(p,'rb').read()).hexdigest() for p in files},'dirs':{p:os.lstat(p).st_ino for p in dirs}},f)
PY
chmod 0600 "$state"
trap - EXIT
printf 'inert selected SIT operator prepared; socket inactive; no policy or credential; negative tests required.\n'
