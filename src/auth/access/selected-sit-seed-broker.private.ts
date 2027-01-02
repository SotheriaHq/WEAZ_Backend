import { createHash } from 'node:crypto';
import { isEmail } from 'class-validator';
import { seedReservationDigest, reserveSelectedSitSuperAdminStageA, type SeedReservationIntent } from './seeded-superadmin-reservation.stage-a';
import { bindSelectedSitSuperAdminStageB1 } from './seeded-superadmin-binding.stage-b1';
import { prepareSelectedSitReauthorization, selectedReauthorizationIntentDigest, revokeSelectedSitReauthorization, selectedReauthorizationRevokeDigest } from './selected-sit-reauthorization.private';
import type { PrismaService } from 'src/prisma/prisma.service';

/**
 * PRIVATE SOURCE ONLY. No executable, module, socket, sudo grant or provider.
 * Intended root-owned fixed one-shot broker. Trusted transport must obtain peer
 * UID from actual SO_PEERCRED/OS, never an input field. Trusted policy is loaded
 * from fixed root-owned immutable config; runtime must be separately verified.
 * Existing broad DB credential never enters caller process or request.
 */
const repo='SotheriaHq/WEAZ_Backend', ownerId=289674758, ownerLogin='SotheriaHq';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const hex40=/^[a-f0-9]{40}$/, hex64=/^[a-f0-9]{64}$/;
const denied=():never=>{throw Error('Selected SIT restricted broker denied');};
type Claim=Readonly<{
  version:'aru-selected-sit-broker-v2'; repository:typeof repo; environment:'sit';
  commit:string; tree:string; email:string; cap:1|2; accountLifetimeMinutes:120; nonce:string;
  issuedAt:string; expiresAt:string; commentId:string;
  instanceHash:string; compartmentHash:string; dbTargetHash:string;
  dbNameHash:string; dbServerHash:string; dbActorHash:string;
  machinePrincipalHash:string;
}>;
type ReauthClaim=Readonly<Omit<Claim,'version'|'email'|'cap'> & {
  version:'aru-selected-sit-reauth-v1'; leaseId:string; bindingId:string; originalActivationId:string; expectedAuthVersion:number;
}>;
type RevokeClaim=Readonly<Omit<Claim,'version'|'email'|'cap'|'accountLifetimeMinutes'> & {
  version:'aru-selected-sit-reauth-revoke-v1'; bindingId:string; leaseId:string;
}>;
type AnyClaim=Claim|ReauthClaim|RevokeClaim;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
type RootOwnedPolicy=Readonly<{
  commit:string;tree:string;instanceHash:string;compartmentHash:string;
  dbTargetHash:string;dbNameHash:string;dbServerHash:string;dbActorHash:string;
  machinePrincipalHash:string; allowedCommitment:string;
  approvalIssueNumber:number; peerUid:number; brokerUid:number;
}>;
type ActualBoundary=Readonly<{
  // Must be obtained by trusted transport and verified immutable deployment,
  // not request fields or self-computed claims; no production or generic shell.
  authenticatedPeerUid:number; actualBrokerUid:number; actualCommit:string; actualTree:string;
  rootOwnedExecutableVerified:boolean; rootOwnedPolicyVerified:boolean; endpointAclVerified:boolean;
  configuredAppEnv:string; configuredDbTargetHash:string;
  clock:()=>Date;
}>;
const canonical=(c:AnyClaim)=>JSON.stringify(c.version==='aru-selected-sit-broker-v2'
  ? [c.version,c.repository,c.environment,c.commit,c.tree,c.email,c.cap,c.accountLifetimeMinutes,c.nonce,c.issuedAt,c.expiresAt,c.instanceHash,c.compartmentHash,c.dbTargetHash,c.dbNameHash,c.dbServerHash,c.dbActorHash,c.machinePrincipalHash]
  : c.version==='aru-selected-sit-reauth-v1'
    ? [c.version,c.repository,c.environment,c.commit,c.tree,c.leaseId,c.bindingId,c.originalActivationId,c.expectedAuthVersion,c.accountLifetimeMinutes,c.nonce,c.issuedAt,c.expiresAt,c.instanceHash,c.compartmentHash,c.dbTargetHash,c.dbNameHash,c.dbServerHash,c.dbActorHash,c.machinePrincipalHash]
    : [c.version,c.repository,c.environment,c.commit,c.tree,c.bindingId,c.leaseId,c.nonce,c.issuedAt,c.expiresAt,c.instanceHash,c.compartmentHash,c.dbTargetHash,c.dbNameHash,c.dbServerHash,c.dbActorHash,c.machinePrincipalHash]);
// Comment ID is a lookup reference assigned only after the owner posts; the
// commitment covers the full preapproved scope but not that later assigned ID.
export const selectedBrokerCommitment=(c:AnyClaim)=>sha(canonical(c));
export const selectedBrokerApprovalComment=(c:AnyClaim)=>(c.version==='aru-selected-sit-broker-v2'?'ARU SIT selected seed approval sha256:':c.version==='aru-selected-sit-reauth-v1'?'ARU SIT selected reauthorization approval sha256:':'ARU SIT selected reauthorization revocation approval sha256:')+selectedBrokerCommitment(c);

const pairs=['commit','tree','instanceHash','compartmentHash','dbTargetHash','dbNameHash','dbServerHash','dbActorHash','machinePrincipalHash'] as const;
function check(c:AnyClaim,p:RootOwnedPolicy,b:ActualBoundary,now:Date){
  const start=Date.parse(c.issuedAt),end=Date.parse(c.expiresAt),ms=now.getTime();
  const claimValid=c.version==='aru-selected-sit-broker-v2'
    ? Object.keys(c).length===19 && typeof c.email==='string' && c.email===c.email.trim().toLowerCase() && c.email.length<=254 && isEmail(c.email) && (c.cap===1||c.cap===2) && c.accountLifetimeMinutes===120
    : c.version==='aru-selected-sit-reauth-v1' ? Object.keys(c).length===21 && uuid.test(c.leaseId) && uuid.test(c.bindingId) && uuid.test(c.originalActivationId) && Number.isSafeInteger(c.expectedAuthVersion) && c.expectedAuthVersion>=0 && c.accountLifetimeMinutes===120
    : c.version==='aru-selected-sit-reauth-revoke-v1' && Object.keys(c).length===18 && uuid.test(c.bindingId) && uuid.test(c.leaseId);
  if(!claimValid||c.repository!==repo||c.environment!=='sit'||!hex40.test(c.commit)||!hex40.test(c.tree)||
    !pairs.every(k=>c[k]===p[k])||!pairs.slice(2).every(k=>hex64.test(c[k]))||
    !hex64.test(c.nonce)||!/^([1-9][0-9]{0,19})$/.test(c.commentId)||
    !Number.isSafeInteger(p.approvalIssueNumber)||p.approvalIssueNumber<=0||
    !Number.isFinite(ms)||!Number.isFinite(start)||!Number.isFinite(end)||new Date(start).toISOString()!==c.issuedAt||new Date(end).toISOString()!==c.expiresAt||
    start>ms||end<=ms||end<=start||end-start>900000||
    p.allowedCommitment!==selectedBrokerCommitment(c)||
    !Number.isSafeInteger(p.peerUid)||p.peerUid<=0||!Number.isSafeInteger(p.brokerUid)||p.brokerUid<=0||p.peerUid===p.brokerUid||
    b.authenticatedPeerUid!==p.peerUid||b.actualBrokerUid!==p.brokerUid||
    b.rootOwnedExecutableVerified!==true||b.rootOwnedPolicyVerified!==true||b.endpointAclVerified!==true||
    b.actualCommit!==p.commit||b.actualTree!==p.tree||b.configuredAppEnv!=='sit'||b.configuredDbTargetHash!==p.dbTargetHash)return denied();
}
async function boundedText(url:string,headers?:Record<string,string>):Promise<string>{
  const res=await fetch(url,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5000),headers});
  if(res.status!==200||!res.body)return denied();
  const reader=res.body.getReader();let n=0;const chunks:Uint8Array[]=[];
  try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>65536){await reader.cancel();return denied();}chunks.push(value);}}
  finally{reader.releaseLock();}
  return Buffer.concat(chunks).toString('utf8');
}
/** Direct authenticated owner record, no agent-posted comment or self-issued
 * owner token. Source-review record must be pinned and owner manually enters
 * only the salted commitment after seeing exact private selected scope. */
async function ownerReview(c:AnyClaim,p:RootOwnedPolicy){
  const url='https://api.github.com/repos/'+repo+'/issues/comments/'+c.commentId;
  const a=JSON.parse(await boundedText(url,{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}));
  const created=Date.parse(a.created_at);
  if(!Number.isFinite(created)||String(a.id)!==c.commentId||a.user?.id!==ownerId||a.user?.login!==ownerLogin||
    a.author_association!=='OWNER'||a.issue_url!=='https://api.github.com/repos/'+repo+'/issues/'+p.approvalIssueNumber||
    a.body!==selectedBrokerApprovalComment(c)||typeof a.created_at!=='string'||a.updated_at!==a.created_at||
    created<Date.parse(c.issuedAt)||created>=Date.parse(c.expiresAt))return denied();
  return sha(JSON.stringify([a.id,a.user.id,a.created_at,a.body,a.issue_url]));
}
/** Actual provider instance metadata queried only by individual fields. Never
 * read arbitrary metadata/user_data, credentials, instance principal tokens. */
async function hostCheck(c:AnyClaim){
  const base='http://169.254.169.254/opc/v2/instance/';
  const headers={Authorization:'Bearer Oracle'};
  const [id,compartment]=await Promise.all([boundedText(base+'id',headers),boundedText(base+'compartmentId',headers)]);
  if(!id||!compartment||sha(id.trim())!==c.instanceHash||sha(compartment.trim())!==c.compartmentHash)return denied();
}
async function dbCheck(prisma:PrismaService,c:AnyClaim){
  return prisma.$transaction(async tx=>{
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const [x]=await tx.$queryRawUnsafe<{db:string;server:string|null;actor:string;ro:string;now:Date}[]>('SELECT current_database() db, inet_server_addr()::text server, current_user actor, current_setting($$transaction_read_only$$) ro, clock_timestamp() now');
    if(!x||x.ro!=='on'||sha('/'+encodeURIComponent(x.db))!==c.dbNameHash||sha(x.server??'local-socket')!==c.dbServerHash||sha(x.actor)!==c.dbActorHash||!(x.now instanceof Date)||!Number.isFinite(x.now.getTime()))return denied();
    return x.now;
  });
}
export async function executeSelectedSitSeedBrokerPrivate(prisma:PrismaService,claim:Claim,policy:RootOwnedPolicy,boundary:ActualBoundary){
  // Caller never receives DB credential or arbitrary query access. This is a
  // single purpose broker with existing app DB privilege, not DB-role least
  // privilege; explicit independent approval of that boundary is required.
  try{
    const c=Object.freeze({...claim}),p=Object.freeze({...policy}),b=Object.freeze({...boundary});
    if(c.version!=='aru-selected-sit-broker-v2')return denied();
    const started=new Date(b.clock().getTime());check(c,p,b,started);
    const [,ownerDigest,dbNow]=await Promise.all([hostCheck(c),ownerReview(c,p),dbCheck(prisma,c)]);
    const finished=new Date(b.clock().getTime());check(c,p,b,finished);
    if(finished.getTime()<started.getTime()||Math.abs(finished.getTime()-dbNow.getTime())>5000)return denied();
    // Owner authorizes a fixed two-hour maximum from actual seed preparation,
    // not a renewable lease or an extension of the personal proof deadline.
    const accountExpiresAt=new Date(Math.min(finished.getTime(),dbNow.getTime())+c.accountLifetimeMinutes*60_000).toISOString();
    const intent:SeedReservationIntent=Object.freeze({email:c.email,configuredCap:c.cap,expiresAt:accountExpiresAt,actionExpiresAt:c.expiresAt,
      nonceDigest:sha(c.nonce),deploymentActorDigest:sha(JSON.stringify([c.machinePrincipalHash,c.instanceHash,c.commit,c.tree,p.peerUid])),
      ownerAuthorityDigest:ownerDigest});
    const authority=Object.freeze({trustedDeploymentVerified:true as const,ownerAuthorizationVerified:true as const,ownerAuthorizedRequestDigest:seedReservationDigest(intent)});
    // Stage A performs atomic nonce+cap/collision reservation. B1 rechecks
    // current DB identity collisions under locks. A failed bind is occupied
    // quarantine; never retry or mint another request inside this function.
    const reserved=await reserveSelectedSitSuperAdminStageA(prisma,intent,authority);
    const bound=await bindSelectedSitSuperAdminStageB1(prisma,reserved.id,intent,authority);
    return Object.freeze({reservationId:reserved.id,bindingId:bound.id,state:bound.state});
  }catch{return denied();}
}

/** Separately typed broker path: never forwards to reservation/binding or changes the User. */
export async function executeSelectedSitReauthorizationBrokerPrivate(prisma:PrismaService,claim:ReauthClaim,policy:RootOwnedPolicy,boundary:ActualBoundary){
  try{
    const c=Object.freeze({...claim}),p=Object.freeze({...policy}),b=Object.freeze({...boundary});
    if(c.version!=='aru-selected-sit-reauth-v1')return denied();
    const started=new Date(b.clock().getTime());check(c,p,b,started);
    const [,ownerDigest,dbNow]=await Promise.all([hostCheck(c),ownerReview(c,p),dbCheck(prisma,c)]);
    const finished=new Date(b.clock().getTime());check(c,p,b,finished);
    if(finished.getTime()<started.getTime()||Math.abs(finished.getTime()-dbNow.getTime())>5000)return denied();
    const expiresAt=new Date(Math.min(finished.getTime(),dbNow.getTime())+c.accountLifetimeMinutes*60_000).toISOString();
    const intent=Object.freeze({leaseId:c.leaseId,bindingId:c.bindingId,originalActivationId:c.originalActivationId,expectedAuthVersion:c.expectedAuthVersion,
      expiresAt,actionExpiresAt:c.expiresAt,nonceDigest:sha(c.nonce),
      deploymentActorDigest:sha(JSON.stringify([c.machinePrincipalHash,c.instanceHash,c.commit,c.tree,p.peerUid])),
      ownerAuthorityDigest:ownerDigest});
    return await prepareSelectedSitReauthorization(prisma,intent,Object.freeze({
      trustedDeploymentVerified:true as const,ownerAuthorizationVerified:true as const,
      ownerAuthorizedRequestDigest:selectedReauthorizationIntentDigest(intent),
    }));
  }catch{return denied();}
}

/** Distinct one-use owner proof revokes only the named reauthorization lease. */
export async function executeSelectedSitReauthorizationRevokeBrokerPrivate(prisma:PrismaService,claim:RevokeClaim,policy:RootOwnedPolicy,boundary:ActualBoundary){
  try{
    const c=Object.freeze({...claim}),p=Object.freeze({...policy}),b=Object.freeze({...boundary});
    if(c.version!=='aru-selected-sit-reauth-revoke-v1')return denied();
    const started=new Date(b.clock().getTime());check(c,p,b,started);
    const [,ownerDigest,dbNow]=await Promise.all([hostCheck(c),ownerReview(c,p),dbCheck(prisma,c)]);
    const finished=new Date(b.clock().getTime());check(c,p,b,finished);
    if(finished.getTime()<started.getTime()||Math.abs(finished.getTime()-dbNow.getTime())>5000)return denied();
    const intent=Object.freeze({bindingId:c.bindingId,leaseId:c.leaseId,nonceDigest:sha(c.nonce),ownerAuthorityDigest:ownerDigest,actionExpiresAt:c.expiresAt});
    return await revokeSelectedSitReauthorization(prisma,intent,Object.freeze({
      trustedDeploymentVerified:true as const,ownerAuthorizationVerified:true as const,
      ownerAuthorizedRequestDigest:selectedReauthorizationRevokeDigest(intent),
    }));
  }catch{return denied();}
}
