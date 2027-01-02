import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, readdirSync, readlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { createResilientPgPool } from 'src/prisma/database-connection';
import type { PrismaService } from 'src/prisma/prisma.service';
import { executeSelectedSitSeedBrokerPrivate, executeSelectedSitReauthorizationBrokerPrivate, executeSelectedSitReauthorizationRevokeBrokerPrivate } from './selected-sit-seed-broker.private';
import { verifySelectedSitSeedCredential } from './selected-sit-seed-credential.private';

/** Private source-only socket-activated runtime. Do not add to any application
 * module or workflow. Independent review of actual installed fixed policy,
 * peer launcher, socket ACL, source artifact and owner approval is mandatory. */
const POLICY='/etc/aru-sit-seed/policy.json';
const ROOT='/opt/aru-sit-seed/current';
const SOCKET='/run/aru-sit-seed/broker.sock';
const sha=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const deny=():never=>{throw Error('denied');};
function rootImmutable(path:string, directory=false){
  const item=lstatSync(path);
  if(item.uid!==0||item.mode&0o022||(directory?!item.isDirectory():!item.isFile()))return deny();
  return item;
}
function ancestors(path:string){
  for(let p=dirname(path);p!=='/';p=dirname(p))rootImmutable(p,true);
}
function exactUint(s:string|undefined){
  if(!s||!/^\d+$/.test(s))return deny();const n=Number(s);
  if(!Number.isSafeInteger(n)||n<=0)return deny();return n;
}
function immutableArtifactDigest(root:string){
  const hash=createHash('sha256');let count=0,total=0;
  function visit(dir:string){
    for(const name of readdirSync(dir).sort()){
      const path=join(dir,name),rel=relative(root,path);
      if(rel==='reviewed-source-manifest.json')continue;
      const st=lstatSync(path);if(st.uid!==0||++count>200000||!/^[\x00-\x7f]+$/.test(rel))return deny();
      const mode=st.mode&0o7777;
      if(st.isSymbolicLink()){
        const link=readlinkSync(path),target=realpathSync(path);
        if(!/^[\x00-\x7f]+$/.test(link)||link.startsWith('/')||!target.startsWith(root+'/'))return deny();
        hash.update(JSON.stringify([rel,'symlink',link])+'\n');
      }else if(st.isDirectory()){
        if(mode&0o022)return deny();
        hash.update(JSON.stringify([rel,'directory',mode])+'\n');visit(path);
      }else if(st.isFile()){
        if(mode&0o022||st.size>200*1024*1024||(total+=st.size)>2*1024*1024*1024)return deny();
        hash.update(JSON.stringify([rel,'file',mode,sha(readFileSync(path))])+'\n');
      }else return deny();
    }
  }
  visit(root);return hash.digest('hex');
}
function verifySoleEphemeralKey(policy:any,peer:number){
  const path='/etc/ssh/authorized_keys/aru-sit-seed';
  ancestors(path);rootImmutable(path);
  const bytes=readFileSync(path);
  if(sha(bytes)!==policy.authorizedKeyFileSha256)return deny();
  const lines=bytes.toString('utf8').split(/\r?\n/).filter(x=>x.trim());
  if(lines.length!==1)return deny();
  const result=/^restrict,expiry-time="([0-9]{14}Z)",command="\/opt\/aru-sit-seed\/gate" ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(lines[0]);
  if(!result)return deny();
  const expiry=result[1], date=new Date(Date.UTC(+expiry.slice(0,4),+expiry.slice(4,6)-1,+expiry.slice(6,8),+expiry.slice(8,10),+expiry.slice(10,12),+expiry.slice(12,14)));
  if(!Number.isFinite(date.getTime())||date.getTime()<=Date.now()||date.toISOString().replace(/[-:T]/g,'').replace('.000','')!==expiry)return deny();
  const key=Buffer.from(result[2],'base64');
  if(key.toString('base64')!==result[2]||key.length!==51||key.readUInt32BE(0)!==11||key.subarray(4,15).toString('ascii')!=='ssh-ed25519'||key.readUInt32BE(15)!==32)return deny();
  const fingerprint='SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'');
  if(sha(JSON.stringify([peer,fingerprint]))!==policy.machinePrincipalHash)return deny();
  const sshConfig='/etc/ssh/sshd_config.d/90-aru-sit-seed.conf';
  ancestors(sshConfig);rootImmutable(sshConfig);
  if(sha(readFileSync(sshConfig))!==policy.sshConfigSha256)return deny();
}

async function readOne(){
  const chunks:Buffer[]=[];let length=0;
  for await(const raw of process.stdin){const b=Buffer.from(raw);length+=b.length;if(length>4096)return deny();chunks.push(b);}
  const input=Buffer.concat(chunks).toString('utf8');
  if(!input.endsWith('\n')||input.slice(0,-1).includes('\n'))return deny();
  const value=JSON.parse(input);if(!value||typeof value!=='object'||Array.isArray(value))return deny();return value;
}
async function main(){
  let client:PrismaClient|undefined;
  try{
    // Actual SO_PEERCRED must have been checked in root-owned fixed Python
    // launcher, which replaces environment; no caller-controlled argv/env.
    if(process.argv.length!==2||typeof process.getuid!=='function')return deny();
    ancestors(POLICY);const policyStat=rootImmutable(POLICY);if(typeof process.getgid!=='function'||policyStat.gid!==process.getgid()||(policyStat.mode&0o777)!==0o640)return deny();const policy=JSON.parse(readFileSync(POLICY,'utf8'));
    const peer=exactUint(process.env.ARU_SEED_VERIFIED_PEER_UID),uid=process.getuid();
    if(peer!==policy.peerUid||uid!==policy.brokerUid||peer===uid||uid===0)return deny();
    // 'current' is a root-owned directory (NOT mutable symlink), installed
    // by reviewed bootstrap from the exact independently reviewed artifact.
    ancestors(ROOT);rootImmutable(ROOT,true);
    const actualRunner=realpathSync(__filename);
    if(actualRunner!==join(ROOT,'dist/auth/access/selected-sit-seed-broker-runtime.private.js'))return deny();
    ancestors(actualRunner);rootImmutable(actualRunner);
    // Artifact manifest is independently pinned out of band by reviewed
    // bootstrap; runtime re-verifies its own file digest and source identity.
    if(sha(readFileSync(actualRunner))!==policy.runnerSha256)return deny();
    const manifestPath=join(ROOT,'reviewed-source-manifest.json');rootImmutable(manifestPath);
    const manifestBytes=readFileSync(manifestPath);
    if(sha(manifestBytes)!==policy.manifestSha256)return deny();
    const manifest=JSON.parse(manifestBytes.toString('utf8'));
    if(manifest.commit!==policy.commit||manifest.tree!==policy.tree)return deny();
    if(manifest.artifactTreeSha256!==policy.artifactTreeSha256||immutableArtifactDigest(ROOT)!==policy.artifactTreeSha256)return deny();
    verifySoleEphemeralKey(policy,peer);
    const sock=lstatSync(SOCKET);
    if(!sock.isSocket()||sock.uid!==peer||(sock.mode&0o777)!==0o600)return deny();
    const c=await readOne();
    // Systemd credential supplies existing app DB URL only, no other app
    // secrets, and only to isolated broker UID. Never to the SSH principal.
    const credential=verifySelectedSitSeedCredential(process.env.CREDENTIALS_DIRECTORY,uid,process.env.ARU_SEED_VERIFIED_CREDENTIAL_ACL);
    const url=new URL(readFileSync(credential,'utf8').trim());
    const target=sha(JSON.stringify([url.protocol,url.hostname,url.port,url.pathname]));
    if(target!==policy.dbTargetHash||sha(url.toString())!==policy.dbUrlSha256||!['postgres:','postgresql:'].includes(url.protocol))return deny();
    // Deliberately set only reservation/binding flags in this one-shot process;
    // no activation, mail, ingress or normal runtime changes.
    process.env.APP_ENV='sit';
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED='true';
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED='true';
    const pool=createResilientPgPool(url.toString(),()=>{}, {max:1,connectionTimeoutMillis:5000,statement_timeout:15000});
    client=new PrismaClient({adapter:new PrismaPg(pool,{disposeExternalPool:true}),log:[],errorFormat:'minimal'});
    const boundary={
      authenticatedPeerUid:peer,actualBrokerUid:uid,actualCommit:manifest.commit,actualTree:manifest.tree,
      rootOwnedExecutableVerified:true,rootOwnedPolicyVerified:true,endpointAclVerified:true,
      configuredAppEnv:'sit',configuredDbTargetHash:target,clock:()=>new Date(),
    };
    // Reauthorization creates only a pending lease under a distinct pinned
    // commitment; personal verification is always handled separately by the API.
    if(c.version==='aru-selected-sit-reauth-v1'||c.version==='aru-selected-sit-reauth-revoke-v1'){
      process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED='true';
      process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED='true';
      process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED='true';
      if(c.version==='aru-selected-sit-reauth-v1'){
        const result=await executeSelectedSitReauthorizationBrokerPrivate(client as PrismaService,c,policy,boundary);
        process.stdout.write(JSON.stringify({ok:true,state:result.state,leaseId:result.leaseId,bindingId:result.bindingId})+'\n');
      }else{
        const result=await executeSelectedSitReauthorizationRevokeBrokerPrivate(client as PrismaService,c,policy,boundary);
        process.stdout.write(JSON.stringify({ok:true,state:'REAUTHORIZATION_REVOKED',leaseId:result.leaseId})+'\n');
      }
    }else{
      const result=await executeSelectedSitSeedBrokerPrivate(client as PrismaService,c,policy,boundary);
      process.stdout.write(JSON.stringify({ok:true,state:result.state,reservationId:result.reservationId,bindingId:result.bindingId})+'\n');
    }
  }catch{process.stdout.write('{"ok":false}\n');process.exitCode=1;}
  finally{if(client)await client.$disconnect().catch(()=>{});}
}
if(require.main===module)void main();
