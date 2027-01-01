#!/usr/bin/env python3
"""Private systemd socket-activated peer launcher; no CLI or sudo route."""
import json, os, socket, stat, struct
POLICY="/etc/aru-sit-seed/policy.json"
RUNNER="/opt/aru-sit-seed/current/dist/auth/access/selected-sit-seed-broker-runtime.private.js"
NODE="/usr/bin/node"
def main():
    try:
        p=os.lstat(POLICY)
        if not stat.S_ISREG(p.st_mode) or p.st_uid!=0 or p.st_mode&0o022:return 1
        with open(POLICY,"r",encoding="utf-8") as f:
            policy=json.load(f)
        with socket.fromfd(0,socket.AF_UNIX,socket.SOCK_STREAM) as sock:
            pid,uid,gid=struct.unpack("3i",sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("3i")))
        if uid<=0 or uid!=policy["peerUid"] or os.getuid()!=policy["brokerUid"] or uid==os.getuid():return 1
        # Exec fixed audited runner only; never honor caller argv/environment.
        # Node runtime must recheck immutable runner/source/config and target
        # pins, decode bounded input, and use fixed systemd DB credential.
        credentials=os.environ.get("CREDENTIALS_DIRECTORY","")
        if not credentials.startswith("/run/credentials/aru-sit-seed-broker@") or not credentials.endswith(".service") or "/" in credentials[len("/run/credentials/"):]:return 1
        env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","ARU_SEED_VERIFIED_PEER_UID":str(uid),
             "CREDENTIALS_DIRECTORY":credentials}
        os.chdir("/opt/aru-sit-seed/current")
        os.execve(NODE,[NODE,"-r","/opt/aru-sit-seed/current/node_modules/module-alias/register",RUNNER],env)
    except (OSError,ValueError,KeyError,TypeError):return 1
    return 1
if __name__=="__main__":raise SystemExit(main())
