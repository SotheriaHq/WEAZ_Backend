#!/usr/bin/env bash
# PRIVATE SOURCE ONLY: off-host ARM64 artifact builder. No deployment or secrets.
set -Eeuo pipefail
set +x
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(uname -m)" == aarch64 && "$(id -u)" != 0 ]]
[[ "$#" == 2 && "$1" =~ ^[a-f0-9]{40}$ && "$2" =~ ^[a-f0-9]{40}$ ]]
readonly commit="$1" tree="$2"
# Exact current released SIT push only; no draft/other branch retagging.
[[ "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF:-}" == refs/heads/SIT && "${GITHUB_SHA:-}" == "$commit" ]]
[[ "$(git rev-parse HEAD)" == "$commit" && "$(git rev-parse HEAD^{tree})" == "$tree" ]]
[[ "$(node --version)" == v22.23.5 && "$(node -p 'process.platform+":"+process.arch')" == linux:arm64 ]]
readonly checkout="$(pwd)"
scratch="$(mktemp -d /tmp/aru-seed-arm-build-XXXXXXXX)"
readonly scratch
stage=''
cleanup(){
  local rc=$?
  set +e
  if [[ -n "$stage" && "$stage" == /tmp/aru-seed-arm-root-* && -d "$stage" && ! -L "$stage" ]];then sudo -n rm -rf --one-file-system -- "$stage" || rc=1;fi
  if [[ "$scratch" == /tmp/aru-seed-arm-build-* && -d "$scratch" && ! -L "$scratch" ]];then rm -rf --one-file-system -- "$scratch" || rc=1;fi
  exit "$rc"
}
trap cleanup EXIT
mkdir "$scratch/source" "$scratch/home" "$scratch/npm-cache" "$scratch/payload"
# No .git, credentials or mutable checkout data in build.
git archive "$commit" | tar -x -C "$scratch/source"
cd "$scratch/source"
[[ ! -e .env && ! -e .env.local ]]
export HOME="$scratch/home" npm_config_cache="$scratch/npm-cache" NPM_CONFIG_USERCONFIG=/dev/null
export DATABASE_URL='postgresql://fixture:fixture@127.0.0.1:1/fixture'
export THREADLY_PRISMA_SKIP_SEED=true
lock_before="$(sha256sum package-lock.json | awk '{print $1}')"
npm ci --no-audit --no-fund
npm run build
runner_path=dist/auth/access/selected-sit-seed-broker-runtime.private.js
[[ -f "$runner_path" ]]
runner_before="$(sha256sum "$runner_path" | awk '{print $1}')"
# Use the already reviewed lock again. npm prune re-resolves upstream peers
# and can diverge from the successful clean lock install; npm ci never
# rewrites the lock and leaves compiled dist untouched.
npm ci --omit=dev --no-audit --no-fund
[[ "$lock_before" == "$(sha256sum package-lock.json | awk '{print $1}')" ]]
[[ "$runner_before" == "$(sha256sum "$runner_path" | awk '{print $1}')" ]]
[[ -f dist/auth/access/selected-sit-seed-broker-runtime.private.js && -d node_modules && ! -e .env ]]
# Inspect native runtime dependencies on the actual target architecture; do
# not import the broker entrypoint (no live process, DB or setup invocation).
cp -a dist node_modules package.json package-lock.json "$scratch/payload/"
# Actual inert native require smoke from the final curated payload, never
# instantiate Prisma, run the broker, make a network call or use a DB.
(
  cd "$scratch/payload"
  node -e 'if(process.arch!=="arm64")process.exit(1);const prisma=require("@prisma/client"),adapter=require("@prisma/adapter-pg"),argon=require("argon2"),bcrypt=require("bcrypt"),sharp=require("sharp");require("@sentry/profiling-node");require("module-alias/register");if(typeof prisma.PrismaClient!=="function"||typeof adapter.PrismaPg!=="function"||typeof argon.hash!=="function"||typeof bcrypt.hash!=="function"||typeof sharp!=="function")process.exit(1);console.log("Actual ARM64 native runtime require smoke passed; no invocation")'
)
# All dependency modes normalized without granting new access; preserve
# owner execution bits. Symlinks remain links, later confined by hash helper.
find "$scratch/payload" -xdev -type d -exec chmod 0755 -- {} +
find "$scratch/payload" -xdev -type f -perm /111 -exec chmod 0755 -- {} +
find "$scratch/payload" -xdev -type f ! -perm /111 -exec chmod 0644 -- {} +
# Root changes only the disposable CI staging copy, never builds dependencies.
stage="$(sudo -n mktemp -d /tmp/aru-seed-arm-root-XXXXXXXX)"
sudo -n chmod 0755 "$stage"
sudo -n cp -a --no-preserve=ownership "$scratch/payload" "$stage/artifact"
sudo -n chown -R root:root "$stage/artifact"
# Exact same independently reviewed pre-exec artifact digest algorithm.
sudo -n python3 -I - "$stage/artifact" "$commit" "$tree" "$lock_before" <<'PY'
import hashlib,json,os,pathlib,stat,sys
root,commit,tree,lock=sys.argv[1:]
root=pathlib.Path(root)
# Exact reviewed runtime digest algorithm; no root execution of dependencies.
h=hashlib.sha256();count=0;total=0
def add(v):h.update((json.dumps(v,ensure_ascii=False,separators=(',',':'))+'\n').encode())
def visit(directory):
    global count,total
    for name in sorted(os.listdir(directory)):
        p=pathlib.Path(directory)/name;rel=str(p.relative_to(root))
        if rel=='reviewed-source-manifest.json':raise SystemExit(1)
        if not rel.isascii():raise SystemExit(1)
        st=p.lstat();count+=1;mode=stat.S_IMODE(st.st_mode)
        if st.st_uid!=0 or count>200000:raise SystemExit(1)
        if stat.S_ISLNK(st.st_mode):
            link=os.readlink(p);target=os.path.realpath(p,strict=True)
            if not link.isascii() or os.path.isabs(link) or not target.startswith(str(root)+'/'):raise SystemExit(1)
            add([rel,'symlink',link])
        elif stat.S_ISDIR(st.st_mode):
            if mode&0o022:raise SystemExit(1)
            add([rel,'directory',mode]);visit(p)
        elif stat.S_ISREG(st.st_mode):
            total+=st.st_size
            if mode&0o022 or st.st_size>200*1024*1024 or total>2*1024*1024*1024:raise SystemExit(1)
            with open(p,'rb') as f:d=hashlib.file_digest(f,'sha256').hexdigest()
            add([rel,'file',mode,d])
        else:raise SystemExit(1)
visit(root);digest=h.hexdigest()
runner=root/'dist/auth/access/selected-sit-seed-broker-runtime.private.js'
manifest={'commit':commit,'tree':tree,'artifactTreeSha256':digest,'runnerSha256':hashlib.sha256(runner.read_bytes()).hexdigest(),'packageLockSha256':lock,'architecture':'linux-arm64','nodeVersion':'22.23.5'}
path=root/'reviewed-source-manifest.json'
with open(path,'x') as f:json.dump(manifest,f,sort_keys=True,separators=(',',':'))
path.chmod(0o644)
print(json.dumps({'source':commit,'tree':tree,'artifactTreeSha256':digest,'manifestSha256':hashlib.sha256(path.read_bytes()).hexdigest(),'runnerSha256':manifest['runnerSha256'],'architecture':manifest['architecture'],'nodeVersion':manifest['nodeVersion']}))
PY
# No host-specific credential, .env, private identity or nonce is packaged.
# Normalize archive metadata; hardlinks materialized, symlinks preserved.
archive="$checkout/aru-sit-seed-arm64.tar.gz"
[[ ! -e "$archive" && ! -L "$archive" ]]
sudo -n tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --hard-dereference --format=gnu -C "$stage" -cf - artifact | gzip -n >"$archive"
sha256sum "$archive" >"$archive.sha256"
printf 'ARM64 source-bound artifact built; no runtime/credential/seed.\n'
