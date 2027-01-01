#!/usr/bin/env python3
"""Disposable GH Linux actual SO_PEERCRED and distinct UID transport fixture.
No real accounts/keys, network, systemd installation, database or live host."""
import hashlib, json, os, pathlib, socket, struct, subprocess, sys, tempfile, time
from unittest.mock import patch
if os.environ.get("GITHUB_ACTIONS")!="true" or os.environ.get("RUNNER_ENVIRONMENT")!="github-hosted" or os.getuid()!=0:
    raise SystemExit("isolated runner required")
peer_uid=int(os.environ["SUDO_UID"])
broker_uid=65534
if peer_uid<=0 or peer_uid==broker_uid:raise SystemExit("distinct disposable UIDs required")
source=pathlib.Path(__file__).with_name("aru-sit-seed-peer.py").read_text()
# Pure ACL parser vectors: actual systemd mount/UID/Node proof is separately mandatory.
acl_ns={"__name__":"fixture"};exec(compile(source,"fixture-acl-source","exec"),acl_ns)
undefined=0xffffffff
valid=[(1,4,undefined),(2,4,broker_uid),(4,0,undefined),(16,4,undefined),(32,0,undefined)]
def encoded(entries):return struct.pack("<I",2)+b"".join(struct.pack("<HHI",*x) for x in entries)
with patch.object(os,"getxattr",return_value=encoded(valid)):acl_ns["_credential_acl"]("/fixture",broker_uid,4)
for bad in ([valid[0],(2,4,peer_uid),*valid[2:]], [*valid[:2],(4,4,undefined),*valid[3:]], [*valid[:3],(16,6,undefined),valid[4]], [*valid[:4],(32,4,undefined)], [*valid[:2],(8,4,broker_uid),*valid[2:]], valid[:-1]):
    with patch.object(os,"getxattr",return_value=encoded(bad)):
        try:acl_ns["_credential_acl"]("/fixture",broker_uid,4)
        except ValueError:pass
        else:raise AssertionError("ambiguous or broader credential ACL accepted")
print("exact POSIX credential ACL parser rejects wrong UID/group/mask/world/extra/missing")
with tempfile.TemporaryDirectory(prefix="aru-seed-peer-fixture-") as raw:
    root=pathlib.Path(raw);root.chmod(0o755)
    policy=root/"policy.json";artifact=root/"artifact";artifact.mkdir(mode=0o755)
    target=artifact/"fixed-runner.py";target.write_text('import json,os;print(json.dumps({"peer":os.environ.get("ARU_SEED_VERIFIED_PEER_UID"),"broker":os.getuid(),"extra":os.environ.get("UNTRUSTED_INJECTED")}))\n');target.chmod(0o644)
    launcher=root/"peer.py"
    # Rewrite only fixed compiled artifact location / interpreter for inert fixture;
    # SO_PEERCRED, real distinct UIDs, root-owned policy and env replacement unchanged.
    code=source.replace('POLICY="/etc/aru-sit-seed/policy.json"',f'POLICY={str(policy)!r}').replace('NODE="/usr/bin/node"',f'NODE={sys.executable!r}')
    code=code.replace('RUNNER="/opt/aru-sit-seed/current/dist/auth/access/selected-sit-seed-broker-runtime.private.js"',f'RUNNER={str(target)!r}')
    code=code.replace('os.chdir("/opt/aru-sit-seed/current")',f'os.chdir({str(root)!r})').replace('os.execve(NODE,[NODE,"-r","/opt/aru-sit-seed/current/node_modules/module-alias/register",RUNNER],env)','os.execve(NODE,[NODE,RUNNER],env)')
    assert code!=source and "SO_PEERCRED" in code and str(target) in code
    # This test exercises actual SO_PEERCRED without systemd; the credential
    # verifier runs unchanged in the separate actual socket/LoadCredential test.
    code=code.replace("credential_acl_proof=verify_systemd_credential(credentials,os.getuid())","credential_acl_proof=None")
    assert "credential_acl_proof=None" in code
    code=code.replace('ROOT="/opt/aru-sit-seed/current"',f'ROOT={str(artifact)!r}').replace('root_dir("/opt");root_dir("/opt/aru-sit-seed");root_dir(ROOT)',f'root_dir({str(root)!r});root_dir(ROOT)')
    # Compute fixture artifact manifest using the exact pre-exec hash logic.
    namespace={'__name__':'fixture'};exec(compile(code,'fixture-peer','exec'),namespace)
    digest=namespace['artifact_digest'](str(artifact));manifest=artifact/'reviewed-source-manifest.json'
    manifest.write_text(json.dumps({'commit':'a'*40,'tree':'b'*40,'artifactTreeSha256':digest}));manifest.chmod(0o644)
    policy.write_text(json.dumps({'peerUid':peer_uid,'brokerUid':broker_uid,'commit':'a'*40,'tree':'b'*40,'artifactTreeSha256':digest,'manifestSha256':hashlib.sha256(manifest.read_bytes()).hexdigest(),'runnerSha256':hashlib.sha256(target.read_bytes()).hexdigest()}));os.chown(policy,0,broker_uid);policy.chmod(0o640)
    launcher.write_text(code);launcher.chmod(0o644)
    path=root/"socket"
    def setids(uid):
        os.setgroups([]);os.setgid(uid);os.setuid(uid)
    def run(client_uid,service_uid,expected,policy_writable=False):
        policy.chmod(0o666 if policy_writable else 0o640)
        if path.exists():path.unlink()
        listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);listener.bind(str(path));os.chmod(path,0o666);listener.listen(1);listener.settimeout(5)
        client_script='import socket,sys;s=socket.socket(socket.AF_UNIX);s.connect(sys.argv[1]);s.shutdown(socket.SHUT_WR);out=b"";\nwhile True:\n b=s.recv(1024)\n if not b:break\n out+=b\nprint(out.decode(),end="")'
        cp=subprocess.Popen([sys.executable,"-c",client_script,str(path)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,preexec_fn=lambda:setids(client_uid))
        accepted,_=listener.accept()
        env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","CREDENTIALS_DIRECTORY":"/run/credentials/aru-sit-seed-broker@fixture.service","UNTRUSTED_INJECTED":"must-not-pass"}
        process=subprocess.Popen([sys.executable,str(launcher)],stdin=accepted,stdout=accepted,stderr=subprocess.PIPE,env=env,preexec_fn=lambda:setids(service_uid));accepted.close();listener.close()
        result,_=cp.communicate(timeout=5);_,error=process.communicate(timeout=5)
        assert cp.returncode==0
        if expected:
            assert process.returncode==0, error.decode()
            assert json.loads(result)=={"peer":str(peer_uid),"broker":broker_uid,"extra":None}
        else:
            assert process.returncode!=0 and result==b""
    run(peer_uid,broker_uid,True)
    run(broker_uid,broker_uid,False)
    run(peer_uid,peer_uid,False)
    run(peer_uid,broker_uid,False,policy_writable=True)
    target.write_text(target.read_text()+'# tampered\n');run(peer_uid,broker_uid,False)
print("actual disposable Linux peer credentials: distinct UID, wrong peer/service, writable policy denied")
