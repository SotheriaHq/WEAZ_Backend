import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { createResilientPgPool } from 'src/prisma/database-connection';
import type { PrismaService } from 'src/prisma/prisma.service';
import { executeSelectedSitSeedBrokerPrivate } from './selected-sit-seed-broker.private';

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
    ancestors(POLICY);rootImmutable(POLICY);const policy=JSON.parse(readFileSync(POLICY,'utf8'));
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
    const sock=lstatSync(SOCKET);
    if(!sock.isSocket()||sock.uid!==peer||(sock.mode&0o777)!==0o600)return deny();
    const c=await readOne();
    // Systemd credential supplies existing app DB URL only, no other app
    // secrets, and only to isolated broker UID. Never to the SSH principal.
    const credentialDir=process.env.CREDENTIALS_DIRECTORY;
    if(!credentialDir||!/^\/run\/credentials\/aru-sit-seed-broker@[^/]+\.service$/.test(credentialDir))return deny();
    const credential=join(credentialDir,'db-url'),st=lstatSync(credential);
    if(!st.isFile()||![0,uid].includes(st.uid)||st.mode&0o077)return deny();
    const url=new URL(readFileSync(credential,'utf8').trim());
    const target=sha(JSON.stringify([url.protocol,url.hostname,url.port,url.pathname]));
    if(target!==policy.dbTargetHash||!['postgres:','postgresql:'].includes(url.protocol))return deny();
    // Deliberately set only reservation/binding flags in this one-shot process;
    // no activation, mail, ingress or normal runtime changes.
    process.env.APP_ENV='sit';
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED='true';
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED='true';
    const pool=createResilientPgPool(url.toString(),()=>{}, {max:1,connectionTimeoutMillis:5000,statement_timeout:15000});
    client=new PrismaClient({adapter:new PrismaPg(pool,{disposeExternalPool:true}),log:[],errorFormat:'minimal'});
    const result=await executeSelectedSitSeedBrokerPrivate(client as PrismaService,c,policy,{
      authenticatedPeerUid:peer,actualBrokerUid:uid,actualCommit:manifest.commit,actualTree:manifest.tree,
      rootOwnedExecutableVerified:true,rootOwnedPolicyVerified:true,endpointAclVerified:true,
      configuredAppEnv:'sit',configuredDbTargetHash:target,clock:()=>new Date(),
    });
    // No credentials, scope, DB details or private email in response or logs.
    process.stdout.write(JSON.stringify({ok:true,state:result.state,reservationId:result.reservationId,bindingId:result.bindingId})+'\n');
  }catch{process.stdout.write('{"ok":false}\n');process.exitCode=1;}
  finally{if(client)await client.$disconnect().catch(()=>{});}
}
if(require.main===module)void main();
