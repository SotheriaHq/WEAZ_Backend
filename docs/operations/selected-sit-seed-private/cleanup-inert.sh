#!/usr/bin/env bash
# PRIVATE SOURCE ONLY. Inert-only exact inventory cleanup, no recursive delete.
set -Eeuo pipefail
set +x
[[ "$(id -u)" == 0 && "$#" == 0 ]]
state=/etc/aru-sit-seed/inert-install-state.json
[[ -f "$state" && ! -L "$state" && "$(stat -c '%u:%a' "$state")" == 0:600 ]]
[[ ! -e /etc/aru-sit-seed/policy.json && ! -L /etc/aru-sit-seed/policy.json && ! -e /etc/aru-sit-seed/db-url && ! -L /etc/aru-sit-seed/db-url ]]
[[ "$(systemctl show aru-sit-seed-broker.socket -p LoadState --value)" == loaded ]]
[[ "$(systemctl show aru-sit-seed-broker.socket -p ActiveState --value)" == inactive ]]
instances="$(systemctl list-units --all --plain --no-legend 'aru-sit-seed-broker@*.service')"
[[ -z "$instances" ]]
for n in aru-sit-seed aru-sit-seed-broker; do
  if pgrep -u "$n" >/dev/null;then exit 1;else [[ "$?" == 1 ]];fi
done
# Validate complete exact inventory BEFORE revoking key; no extra/missing
# entries or changed content/inode/mode accepted. State itself is excluded.
python3 -I - "$state" <<'PY'
import hashlib,json,os,pwd,stat,sys
state=sys.argv[1];s=json.load(open(state))
files=['/etc/ssh/authorized_keys/aru-sit-seed','/etc/ssh/sshd_config.d/90-aru-sit-seed.conf','/opt/aru-sit-seed/gate','/opt/aru-sit-seed/peer.py','/etc/systemd/system/aru-sit-seed-broker.socket','/etc/systemd/system/aru-sit-seed-broker@.service']
dirs=['/opt/aru-sit-seed','/etc/aru-sit-seed','/opt/aru-sit-seed/home']
def fail():raise SystemExit(1)
def digest(path):
    with open(path,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
if s['state']!='inert' or set(s['files'])!=set(files) or set(s['dirs'])!=set(dirs):fail()
if pwd.getpwnam('aru-sit-seed').pw_uid!=s['peerUid'] or pwd.getpwnam('aru-sit-seed-broker').pw_uid!=s['brokerUid']:fail()
for path in files:
    st=os.lstat(path)
    if st.st_uid!=0 or not stat.S_ISREG(st.st_mode) or digest(path)!=s['files'][path]:fail()
for path in dirs:
    st=os.lstat(path)
    if st.st_uid!=0 or not stat.S_ISDIR(st.st_mode) or st.st_ino!=s['dirs'][path]:fail()
def item(path):
    st=os.lstat(path);mode=stat.S_IMODE(st.st_mode)
    if st.st_uid!=0:fail()
    result={'inode':st.st_ino,'uid':st.st_uid,'gid':st.st_gid,'mode':mode}
    if stat.S_ISLNK(st.st_mode):result.update(type='symlink',target=os.readlink(path))
    elif stat.S_ISDIR(st.st_mode):
        if mode&0o022:fail()
        result.update(type='dir')
    elif stat.S_ISREG(st.st_mode):
        if mode&0o022:fail()
        result.update(type='file',sha=digest(path))
    else:fail()
    return result
def inventory(root):
    out={}
    def visit(path):
        if path==state:return
        v=item(path);out[path]=v
        if v['type']=='dir':
            for name in sorted(os.listdir(path)):visit(os.path.join(path,name))
    visit(root);return out
current={}
for root in ('/opt/aru-sit-seed','/etc/aru-sit-seed'):current.update(inventory(root))
if current!=s['inventory'] or digest('/home/ubuntu/.ssh/authorized_keys')!=s['legacyKeysSha256']:fail()
if set(s['externalMetadata'])!=set(files) or {p:item(p) for p in files}!=s['externalMetadata']:fail()
shared_inventory=inventory('/etc/ssh/authorized_keys')
if set(shared_inventory)!={'/etc/ssh/authorized_keys','/etc/ssh/authorized_keys/aru-sit-seed'} or shared_inventory!=s['sharedKeyDirInventory']:fail()
if hashlib.sha256(json.dumps(shared_inventory,sort_keys=True,separators=(',',':')).encode()).hexdigest()!=s['sharedKeyDirSha256']:fail()
# Revoke only exact dedicated key, keep Match until key is gone.
for path in ('/etc/ssh/authorized_keys/aru-sit-seed','/etc/ssh/sshd_config.d/90-aru-sit-seed.conf'):
    if item(path)!=s['externalMetadata'][path]:fail()
    os.unlink(path)
PY
sshd -t
systemctl reload ssh
# Remaining exact file contents and directory entries revalidated immediately
# before unlink/rmdir; unknown new entries make rmdir fail closed. Account IDs
# checked again. Never rm -rf.
python3 -I - "$state" <<'PY'
import hashlib,json,os,pwd,stat,sys
state=sys.argv[1];s=json.load(open(state))
def fail():raise SystemExit(1)
def digest(path):
    with open(path,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
for path in ('/etc/systemd/system/aru-sit-seed-broker.socket','/etc/systemd/system/aru-sit-seed-broker@.service'):
    st=os.lstat(path)
    if st.st_uid!=0 or not stat.S_ISREG(st.st_mode):fail()
    current={'inode':st.st_ino,'uid':st.st_uid,'gid':st.st_gid,'mode':stat.S_IMODE(st.st_mode),'type':'file','sha':digest(path)}
    if current!=s['externalMetadata'][path]:fail()
    os.unlink(path)
if pwd.getpwnam('aru-sit-seed').pw_uid!=s['peerUid'] or pwd.getpwnam('aru-sit-seed-broker').pw_uid!=s['brokerUid']:fail()
PY
systemctl daemon-reload
userdel aru-sit-seed
userdel aru-sit-seed-broker
python3 -I - "$state" <<'PY'
import hashlib,json,os,stat,sys
state=sys.argv[1];s=json.load(open(state));expected=s['inventory']
def fail():raise SystemExit(1)
def item(path):
    st=os.lstat(path);mode=stat.S_IMODE(st.st_mode)
    result={'inode':st.st_ino,'uid':st.st_uid,'gid':st.st_gid,'mode':mode}
    if stat.S_ISLNK(st.st_mode):result.update(type='symlink',target=os.readlink(path))
    elif stat.S_ISDIR(st.st_mode):result.update(type='dir')
    elif stat.S_ISREG(st.st_mode):
        with open(path,'rb') as f:result.update(type='file',sha=hashlib.file_digest(f,'sha256').hexdigest())
    else:fail()
    return result
roots=('/opt/aru-sit-seed','/etc/aru-sit-seed')
def inventory(root):
    out={}
    def visit(path):
        if path==state:return
        v=item(path);out[path]=v
        if v['type']=='dir':
            for name in sorted(os.listdir(path)):visit(os.path.join(path,name))
    visit(root);return out
current={}
for root in roots:current.update(inventory(root))
if current!=expected:fail()
for path in sorted(expected,key=lambda p:(p.count('/'),p),reverse=True):
    if not any(path==r or path.startswith(r+'/') for r in roots) or path==state or item(path)!=expected[path]:fail()
    if expected[path]['type']=='dir':
        if path=='/etc/aru-sit-seed':continue
        os.rmdir(path)
    else:os.unlink(path)
if os.listdir('/etc/aru-sit-seed')!=['inert-install-state.json']:fail()
# Verify state file remained root-owned regular exact mode.
st=os.lstat(state)
if st.st_uid!=0 or not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode)!=0o600:fail()
if hashlib.sha256(open('/home/ubuntu/.ssh/authorized_keys','rb').read()).hexdigest()!=s['legacyKeysSha256']:fail()
shared='/etc/ssh/authorized_keys'
if item(shared)!=s['sharedKeyDirInventory'][shared] or os.listdir(shared):fail()
if s['createdSharedKeyDir']:os.rmdir(shared)
os.unlink(state);os.rmdir('/etc/aru-sit-seed')
PY
! getent passwd aru-sit-seed >/dev/null
! getent passwd aru-sit-seed-broker >/dev/null
printf 'inert dedicated seed operator removed; original keys unchanged.\n'
