#!/usr/bin/env bash
# PRIVATE SOURCE ONLY: cleanup exact inert installation; actual activated
# service policy/credential needs independently reviewed dedicated cleanup.
set -Eeuo pipefail
set +x
[[ "$(id -u)" == 0 && "$#" == 0 ]]
state=/etc/aru-sit-seed/inert-install-state.json
[[ -f "$state" && ! -L "$state" && "$(stat -c '%u:%a' "$state")" == 0:600 ]]
[[ ! -e /etc/aru-sit-seed/policy.json && ! -e /etc/aru-sit-seed/db-url ]]
! systemctl is-active --quiet aru-sit-seed.socket
! systemctl list-units --state=active --no-legend 'aru-sit-seed-broker@*.service' | grep -q .
for n in aru-sit-seed aru-sit-seed-broker; do ! pgrep -u "$n" >/dev/null; done
python3 - "$state" <<'PY'
import hashlib,json,os,pwd,stat,sys
s=json.load(open(sys.argv[1]))
files=['/etc/ssh/authorized_keys/aru-sit-seed','/etc/ssh/sshd_config.d/90-aru-sit-seed.conf','/opt/aru-sit-seed/gate','/opt/aru-sit-seed/peer.py','/etc/systemd/system/aru-sit-seed.socket','/etc/systemd/system/aru-sit-seed-broker@.service']
dirs=['/opt/aru-sit-seed','/etc/aru-sit-seed','/opt/aru-sit-seed/home']
assert s['state']=='inert' and set(s['files'])==set(files) and set(s['dirs'])==set(dirs)
assert pwd.getpwnam('aru-sit-seed').pw_uid==s['peerUid'] and pwd.getpwnam('aru-sit-seed-broker').pw_uid==s['brokerUid']
for path in files:
    st=os.lstat(path);assert st.st_uid==0 and stat.S_ISREG(st.st_mode)
    assert hashlib.sha256(open(path,'rb').read()).hexdigest()==s['files'][path]
for path in dirs:
    st=os.lstat(path);assert st.st_uid==0 and stat.S_ISDIR(st.st_mode) and st.st_ino==s['dirs'][path]
assert hashlib.sha256(open('/home/ubuntu/.ssh/authorized_keys','rb').read()).hexdigest()==s['legacyKeysSha256']
PY
shared="$(python3 -c 'import json; print(1 if json.load(open("/etc/aru-sit-seed/inert-install-state.json"))["createdSharedKeyDir"] else 0)')"
legacy="$(sha256sum /home/ubuntu/.ssh/authorized_keys | awk '{print $1}')"
# Revoke the exact dedicated key FIRST, then remove dedicated Match/config.
rm -- /etc/ssh/authorized_keys/aru-sit-seed
rm -- /etc/ssh/sshd_config.d/90-aru-sit-seed.conf
sshd -t
systemctl reload ssh
rm -- /opt/aru-sit-seed/gate /opt/aru-sit-seed/peer.py
rm -- /etc/systemd/system/aru-sit-seed.socket /etc/systemd/system/aru-sit-seed-broker@.service
systemctl daemon-reload
userdel aru-sit-seed
userdel aru-sit-seed-broker
rm -rf --one-file-system -- /opt/aru-sit-seed /etc/aru-sit-seed
if [[ "$shared" == 1 ]]; then rmdir -- /etc/ssh/authorized_keys;fi
[[ "$legacy" == "$(sha256sum /home/ubuntu/.ssh/authorized_keys | awk '{print $1}')" ]]
! getent passwd aru-sit-seed >/dev/null
! getent passwd aru-sit-seed-broker >/dev/null
printf 'inert dedicated seed operator removed; original keys unchanged.\n'
