#!/usr/bin/env python3
"""PRIVATE SOURCE ONLY. Verify and stage exact ARM artifact; never install/seed."""
import hashlib,json,os,pathlib,posixpath,shutil,stat,sys,tarfile
STAGE=pathlib.Path('/run/aru-sit-seed-install')
def deny():raise SystemExit('artifact staging denied')
def digest(path):
    with open(path,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def root_file(p,mode=None):
    x=p.lstat()
    if not stat.S_ISREG(x.st_mode) or x.st_uid!=0 or (mode is not None and stat.S_IMODE(x.st_mode)!=mode):deny()
def valid_name(n):
    return n.isascii() and n==posixpath.normpath(n) and not n.startswith('/') and n.split('/')[0]=='artifact' and all(x not in ('','.','..') for x in n.split('/'))
def artifact_digest(root):
    h=hashlib.sha256();count=0;total=0
    def add(v):h.update((json.dumps(v,ensure_ascii=False,separators=(',',':'))+'\n').encode())
    def visit(directory):
        nonlocal count,total
        for name in sorted(os.listdir(directory)):
            p=pathlib.Path(directory)/name;rel=str(p.relative_to(root))
            if rel=='reviewed-source-manifest.json':continue
            if not rel.isascii():deny()
            x=p.lstat();count+=1;mode=stat.S_IMODE(x.st_mode)
            if x.st_uid!=0 or count>200000:deny()
            if stat.S_ISLNK(x.st_mode):
                link=os.readlink(p);target=os.path.realpath(p,strict=True)
                if not link.isascii() or os.path.isabs(link) or not target.startswith(str(root)+'/'):deny()
                add([rel,'symlink',link])
            elif stat.S_ISDIR(x.st_mode):
                if mode&0o022:deny()
                add([rel,'directory',mode]);visit(p)
            elif stat.S_ISREG(x.st_mode):
                total+=x.st_size
                if mode&0o022 or x.st_size>200*1024*1024 or total>2*1024*1024*1024:deny()
                add([rel,'file',mode,digest(p)])
            else:deny()
    visit(root);return h.hexdigest()
def main():
    # Exact archive and source manifest SHA from independent reviewed CI
    # artifact/provenance record, not self-computed from the staged archive.
    if os.getuid()!=0 or len(sys.argv)!=3:deny()
    expected,expected_manifest=sys.argv[1:]
    if any(len(x)!=64 or any(c not in '0123456789abcdef' for c in x) for x in (expected,expected_manifest)):deny()
    s=STAGE.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid!=0 or stat.S_IMODE(s.st_mode)!=0o700:deny()
    archive=STAGE/'aru-sit-seed-arm64.tar.gz';root_file(archive,0o600)
    if digest(archive)!=expected:deny()
    root=STAGE/'artifact'
    if root.exists() or root.is_symlink():deny()
    # Full archive member validation BEFORE any extraction; no hardlinks,
    # special files, duplicate paths, symlink parents or traversal.
    with tarfile.open(archive,'r:gz') as tf:
        members={};total=0
        for m in tf:
            n=m.name
            if not valid_name(n) or n in members or len(members)>=200000:deny()
            if m.uid!=0 or m.gid!=0:deny()
            if m.isdir():
                if m.mode!=0o755:deny()
            elif m.isfile() and not m.islnk():
                total+=m.size
                if m.mode not in (0o644,0o755) or m.size>200*1024*1024 or total>2*1024*1024*1024:deny()
            elif m.issym():
                if not m.linkname.isascii() or m.linkname.startswith('/'):deny()
                target=posixpath.normpath(posixpath.join(posixpath.dirname(n),m.linkname))
                if not valid_name(target):deny()
            else:deny()
            members[n]=m
        if not members.get('artifact') or not members['artifact'].isdir():deny()
        tops={n.split('/')[1] for n in members if '/' in n}
        if tops!={'dist','node_modules','package.json','package-lock.json','reviewed-source-manifest.json'}:deny()
        for n,m in members.items():
            if n!='artifact':
                parent=posixpath.dirname(n)
                if parent not in members or not members[parent].isdir():deny()
            if m.issym():
                target=posixpath.normpath(posixpath.join(posixpath.dirname(n),m.linkname))
                if target not in members:deny()
        # No tar.extractall, no following symlinks. Directories/files first,
        # symlinks last; exact exclusive file creation and fixed stage only.
        for n,m in sorted(members.items(),key=lambda x:(x[0].count('/'),x[0])):
            if m.isdir():
                p=STAGE/n;p.mkdir(mode=0o755);p.chmod(0o755)
        for n,m in members.items():
            if m.isfile() and not m.islnk():
                p=STAGE/n
                fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,m.mode)
                with os.fdopen(fd,'wb') as out,tf.extractfile(m) as src:
                    shutil.copyfileobj(src,out);out.flush();os.fchmod(out.fileno(),m.mode)
        for n,m in members.items():
            if m.issym():os.symlink(m.linkname,STAGE/n)
        for n,m in members.items():
            if m.issym() and not os.path.realpath(STAGE/n,strict=True).startswith(str(root)+'/'):deny()
    manifest=root/'reviewed-source-manifest.json';root_file(manifest,0o644)
    if digest(manifest)!=expected_manifest:deny()
    meta=json.loads(manifest.read_bytes())
    if meta.get('architecture')!='linux-arm64' or meta.get('nodeVersion')!='22.23.5':deny()
    if artifact_digest(root)!=meta.get('artifactTreeSha256'):deny()
    if digest(root/'dist/auth/access/selected-sit-seed-broker-runtime.private.js')!=meta.get('runnerSha256'):deny()
    if digest(root/'package-lock.json')!=meta.get('packageLockSha256'):deny()
    print('exact ARM artifact staged and verified; no credentials, install or activation')
if __name__=='__main__':main()
