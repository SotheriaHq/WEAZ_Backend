#!/usr/bin/env python3
"""Private systemd socket-activated peer launcher; no CLI or sudo route."""
import errno, hashlib, json, os, pathlib, re, socket, stat, struct
POLICY="/etc/aru-sit-seed/policy.json"
RUNNER="/opt/aru-sit-seed/current/dist/auth/access/selected-sit-seed-broker-runtime.private.js"
NODE="/usr/bin/node"
ROOT="/opt/aru-sit-seed/current"
def root_dir(path):
    st=os.lstat(path)
    if st.st_uid!=0 or not stat.S_ISDIR(st.st_mode) or st.st_mode&0o022:raise ValueError()
def root_file(path):
    st=os.lstat(path)
    if st.st_uid!=0 or not stat.S_ISREG(st.st_mode) or st.st_mode&0o022:raise ValueError()
def artifact_digest(root):
    h=hashlib.sha256();count=0;total=0
    def add(value):
        h.update((json.dumps(value,ensure_ascii=False,separators=(",",":"))+"\n").encode("utf-8"))
    def visit(directory):
        nonlocal count,total
        for name in sorted(os.listdir(directory)):
            path=os.path.join(directory,name);rel=os.path.relpath(path,root)
            if rel=="reviewed-source-manifest.json":continue
            # Match JS lexical ordering on ASCII path names; fail closed for
            # unsupported Unicode artifact names rather than hash ambiguity.
            if not rel.isascii():raise ValueError()
            st=os.lstat(path);count+=1;mode=stat.S_IMODE(st.st_mode)
            if st.st_uid!=0 or count>200000:raise ValueError()
            if stat.S_ISLNK(st.st_mode):
                link=os.readlink(path);target=os.path.realpath(path,strict=True)
                if not link.isascii() or os.path.isabs(link) or not target.startswith(root+"/"):raise ValueError()
                add([rel,"symlink",link])
            elif stat.S_ISDIR(st.st_mode):
                if mode&0o022:raise ValueError()
                add([rel,"directory",mode]);visit(path)
            elif stat.S_ISREG(st.st_mode):
                total+=st.st_size
                if mode&0o022 or st.st_size>200*1024*1024 or total>2*1024*1024*1024:raise ValueError()
                with open(path,"rb") as f:digest=hashlib.file_digest(f,"sha256").hexdigest()
                add([rel,"file",mode,digest])
            else:raise ValueError()
    visit(root);return h.hexdigest()
def preflight_artifact(policy):
    # Verify all dependency/runtime files BEFORE exec or module-alias import.
    root_dir("/opt");root_dir("/opt/aru-sit-seed");root_dir(ROOT)
    manifest=os.path.join(ROOT,"reviewed-source-manifest.json");root_file(manifest)
    with open(manifest,"rb") as f:raw=f.read()
    if hashlib.sha256(raw).hexdigest()!=policy["manifestSha256"]:raise ValueError()
    meta=json.loads(raw)
    if meta["commit"]!=policy["commit"] or meta["tree"]!=policy["tree"] or meta["artifactTreeSha256"]!=policy["artifactTreeSha256"]:raise ValueError()
    if artifact_digest(ROOT)!=policy["artifactTreeSha256"]:raise ValueError()
    root_file(RUNNER)
    with open(RUNNER,"rb") as f:
        if hashlib.file_digest(f,"sha256").hexdigest()!=policy["runnerSha256"]:raise ValueError()

# Linux systemd 255 mounts LoadCredential root-owned, read-only, with an
# exact POSIX named-user ACL. Group mode bits are the ACL mask, NOT an
# authorization for the base group. Never accept a generic group-read file.
def _credential_acl(path, uid, permission):
    raw=os.getxattr(path,"system.posix_acl_access",follow_symlinks=False)
    expected=[(1,permission,0xffffffff),(2,permission,uid),(4,0,0xffffffff),
              (16,permission,0xffffffff),(32,0,0xffffffff)]
    if len(raw)!=4+8*len(expected) or struct.unpack_from("<I",raw,0)[0]!=2:raise ValueError()
    if [struct.unpack_from("<HHI",raw,i) for i in range(4,len(raw),8)]!=expected:raise ValueError()
def _credential_identity(st, size=False):
    x=[str(st.st_dev),str(st.st_ino),str(st.st_uid),str(st.st_gid),str(stat.S_IMODE(st.st_mode))]
    if size:x.append(str(st.st_size))
    return x
def _credential_mount_readonly(directory):
    matches=[]
    with open("/proc/self/mountinfo","r",encoding="utf-8",errors="strict") as f:
        for line in f:
            fields=line.rstrip("\n").split(" ")
            if len(fields)<10 or "-" not in fields:raise ValueError()
            mount=re.sub(r"\\([0-7]{3})",lambda m:chr(int(m[1],8)),fields[4])
            if mount==directory:matches.append(fields[5].split(","))
    if len(matches)!=1 or "ro" not in matches[0] or not os.statvfs(directory).f_flag&os.ST_RDONLY:raise ValueError()
def verify_systemd_credential(directory, uid):
    if not isinstance(directory,str) or not re.fullmatch(r"/run/credentials/aru-sit-seed-broker@[^/]+\.service",directory):raise ValueError()
    if uid!=os.getuid() or uid<=0:raise ValueError()
    root_dir("/run");root_dir("/run/credentials")
    if os.path.realpath(directory,strict=True)!=directory:raise ValueError()
    path=os.path.join(directory,"db-url")
    if os.path.realpath(path,strict=True)!=path:raise ValueError()
    d=os.lstat(directory);f=os.lstat(path)
    if not stat.S_ISDIR(d.st_mode) or not stat.S_ISREG(f.st_mode) or f.st_dev!=d.st_dev or not 0<f.st_size<=16384:raise ValueError()
    if set(os.listdir(directory))!={"db-url"}:raise ValueError()
    _credential_mount_readonly(directory)
    before=[directory]+_credential_identity(d)+_credential_identity(f,True)
    mode=stat.S_IMODE(f.st_mode)
    if mode==0o440:
        if f.st_uid!=0 or f.st_gid!=0 or d.st_uid!=0 or d.st_gid!=0 or stat.S_IMODE(d.st_mode)!=0o550:raise ValueError()
        _credential_acl(path,uid,4);_credential_acl(directory,uid,5)
        try:os.getxattr(directory,"system.posix_acl_default",follow_symlinks=False)
        except OSError as e:
            if e.errno!=errno.ENODATA:raise
        else:raise ValueError()
        if [directory]+_credential_identity(os.lstat(directory))+_credential_identity(os.lstat(path),True)!=before:raise ValueError()
        _credential_mount_readonly(directory)
        return json.dumps(before,separators=(",",":"))
    # Other systemd versions may use strictly owner-only credentials. Retain
    # that original form without an ACL proof; it must remain private.
    if mode not in (0o400,0o600) or f.st_uid not in (0,uid):raise ValueError()
    if d.st_uid not in (0,uid) or stat.S_IMODE(d.st_mode)&0o027:raise ValueError()
    if [directory]+_credential_identity(os.lstat(directory))+_credential_identity(os.lstat(path),True)!=before:raise ValueError()
    return None

def main():
    try:
        p=os.lstat(POLICY)
        if not stat.S_ISREG(p.st_mode) or p.st_uid!=0 or p.st_gid!=os.getgid() or stat.S_IMODE(p.st_mode)!=0o640:return 1
        with open(POLICY,"r",encoding="utf-8") as f:
            policy=json.load(f)
        with socket.fromfd(0,socket.AF_UNIX,socket.SOCK_STREAM) as sock:
            pid,uid,gid=struct.unpack("3i",sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("3i")))
        if uid<=0 or uid!=policy["peerUid"] or os.getuid()!=policy["brokerUid"] or uid==os.getuid():return 1
        # Exec fixed audited runner only; never honor caller argv/environment.
        # Node runtime must recheck immutable runner/source/config and target
        # pins, decode bounded input, and use fixed systemd DB credential.
        preflight_artifact(policy)
        credentials=os.environ.get("CREDENTIALS_DIRECTORY","")
        credential_acl_proof=verify_systemd_credential(credentials,os.getuid())
        env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","ARU_SEED_VERIFIED_PEER_UID":str(uid),
             "CREDENTIALS_DIRECTORY":credentials}
        if credential_acl_proof is not None:env["ARU_SEED_VERIFIED_CREDENTIAL_ACL"]=credential_acl_proof
        os.chdir("/opt/aru-sit-seed/current")
        os.execve(NODE,[NODE,"-r","/opt/aru-sit-seed/current/node_modules/module-alias/register",RUNNER],env)
    except (OSError,ValueError,KeyError,TypeError):return 1
    return 1
if __name__=="__main__":raise SystemExit(main())
