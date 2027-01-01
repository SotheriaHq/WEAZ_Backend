import { createHash, createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { isEmail } from 'class-validator';
import { selectedSeedCanonical, type SelectedSeedClaim } from './selected-sit-seed-attestation.private';
import { seedReservationDigest, type SeedReservationIntent } from './seeded-superadmin-reservation.stage-a';

/** Private, unmounted verifier. Needs a separately restricted SIT runtime and a
 * trusted config/secret provider. Never trust caller-supplied GitHub API responses,
 * actor IDs, DB target, current source/tree/subject or environment settings. */
const repo='SotheriaHq/WEAZ_Backend', repoId='1256034688', ownerId='289674758';
const env='sit-selected-superadmin-seed', envId=32874940435;
const workflow='.github/workflows/selected-sit-superadmin-seed.yml';
const iss='https://token.actions.githubusercontent.com';
const audience='aru-sit-selected-superadmin';
const api='https://api.github.com/repos/'+repo;
const denied=():never=>{throw Error('Selected SIT GitHub authority denied');};
const hex40=/^[a-f0-9]{40}$/;
const hex64=/^[a-f0-9]{64}$/;
const decimal=/^[1-9][0-9]{0,19}$/;
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
type Obj=Record<string,any>;
type Context=Readonly<{
  commit:string; tree:string; actor:string; actorId:string;
  subject:string; // exact actual configured subject, independently verified
  clock:()=>Date; // trusted server clock; no captured/request timestamp
  githubReadToken:string; // dedicated secret-manager read-only token, not caller input
}>;
const decode=(part:string):Obj=>{
  if(!/^[A-Za-z0-9_-]+$/.test(part))return denied();
  const bytes=Buffer.from(part,'base64url');
  if(bytes.toString('base64url')!==part)return denied();
  const out=JSON.parse(bytes.toString('utf8'));
  if(!out||typeof out!=='object'||Array.isArray(out))return denied();
  return out;
};
async function json(url:string, token?:string):Promise<any>{
  const response=await fetch(url,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10_000),headers:{
    Accept:'application/json',...(token?{Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'}:{})
  }});
  if(response.status!==200||!response.body)return denied();
  const reader=response.body.getReader();const chunks:Uint8Array[]=[];let total=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>512*1024){await reader.cancel();return denied();}chunks.push(value);}}
  finally{reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function exactClaim(c:SelectedSeedClaim, t:Context, at:Date){
  const keys=['version','audience','repository','environment','commit','tree','workflow','runId','runAttempt','actor','ownerApprovalId','email','cap','issuedAt','expiresAt','nonce'];
  const time=at.getTime(), start=Date.parse(c.issuedAt), end=Date.parse(c.expiresAt);
  if(Object.keys(c).length!==keys.length||!keys.every(k=>Object.prototype.hasOwnProperty.call(c,k))||
    c.version!=='aru-selected-sit-seed-v1'||c.audience!==audience||c.repository!==repo||c.environment!=='sit'||
    !hex40.test(c.commit)||!hex40.test(c.tree)||c.commit!==t.commit||c.tree!==t.tree||c.workflow!==workflow||
    !decimal.test(c.runId)||c.runAttempt!==1||c.actor!==t.actor||c.ownerApprovalId!=='gh-run-'+c.runId+'-env-'+envId||
    typeof c.email!=='string'||c.email!==c.email.trim().toLowerCase()||c.email.length>254||!isEmail(c.email)||
    (c.cap!==1&&c.cap!==2)||!hex64.test(c.nonce)||!Number.isFinite(time)||!Number.isFinite(start)||!Number.isFinite(end)||
    new Date(start).toISOString()!==c.issuedAt||new Date(end).toISOString()!==c.expiresAt||start>time||end<=time||end<=start||end-start>900000)return denied();
}
export const selectedSeedApprovalComment=(claim:SelectedSeedClaim)=>'ARU SIT seed approval sha256:'+hash(selectedSeedCanonical(claim));

/** Verify actual signed GitHub OIDC and direct GitHub approval/audit responses.
 * Result is not authorization to use arbitrary runtime/DB; the deployment gate
 * must separately prove SIT-only host and DB identity, then Stage A atomically
 * consumes nonce and B1 rechecks collisions/cap. No retry after reservation. */
export async function verifySelectedSeedGithubAuthority(token:string,claim:SelectedSeedClaim,t:Context){
  try{
    // Capture immutable primitive request/target fields before the async trust lookups.
    claim=Object.freeze({...claim});t=Object.freeze({...t});
    const started=new Date(t.clock().getTime());
    exactClaim(claim,t,started);
    if(typeof token!=='string'||token.length>16384||!decimal.test(t.actorId)||t.actorId===ownerId||t.actor==='SotheriaHq'||
       typeof t.githubReadToken!=='string'||!t.githubReadToken||!t.subject)return denied();
    const parts=token.split('.');if(parts.length!==3)return denied();
    const [h,p,s]=parts,header=decode(h),jwt=decode(p);
    if(header.alg!=='RS256'||header.typ!=='JWT'||typeof header.kid!=='string'||!header.kid||header.jku||header.jwk||header.x5u||header.crit)return denied();
    const keys=(await json(iss+'/.well-known/jwks')).keys;
    if(!Array.isArray(keys))return denied();
    const matches=keys.filter((k:Obj)=>k.kid===header.kid&&k.kty==='RSA'&&k.alg==='RS256'&&k.use==='sig');
    if(matches.length!==1||!/^[A-Za-z0-9_-]+$/.test(s))return denied();
    const signature=Buffer.from(s,'base64url');if(signature.toString('base64url')!==s)return denied();
    const publicKey=createPublicKey({key:matches[0] as JsonWebKey,format:'jwk'});
    if(publicKey.asymmetricKeyType!=='rsa'||(publicKey.asymmetricKeyDetails?.modulusLength??0)<2048||
       !verify('RSA-SHA256',Buffer.from(h+'.'+p),publicKey,signature))return denied();
    const now=Math.floor(started.getTime()/1000);
    if(jwt.iss!==iss||jwt.aud!==audience||jwt.sub!==t.subject||jwt.repository!==repo||jwt.repository_id!==repoId||
      jwt.repository_owner_id!==ownerId||jwt.environment!==env||jwt.ref!=='refs/heads/SIT'||jwt.ref_type!=='branch'||
      jwt.event_name!=='push'||jwt.sha!==t.commit||jwt.workflow_ref!==repo+'/'+workflow+'@refs/heads/SIT'||
      jwt.workflow_sha!==t.commit||jwt.actor!==t.actor||jwt.actor_id!==t.actorId||jwt.run_id!==claim.runId||
      jwt.run_attempt!=='1'||jwt.runner_environment!=='github-hosted'||typeof jwt.jti!=='string'||!jwt.jti||
      !Number.isSafeInteger(jwt.iat)||!Number.isSafeInteger(jwt.nbf)||!Number.isSafeInteger(jwt.exp)||
      jwt.iat>now||jwt.nbf>now||jwt.exp<=now||jwt.exp<=jwt.iat||jwt.exp-jwt.iat>600||now-jwt.iat>600)return denied();
    const headers=t.githubReadToken;
    const [run, approvals, environment, branchPolicies, source]=await Promise.all([
      json(api+'/actions/runs/'+claim.runId,headers),
      json(api+'/actions/runs/'+claim.runId+'/approvals',headers),
      json(api+'/environments/'+env,headers),
      json(api+'/environments/'+env+'/deployment-branch-policies',headers),
      json(api+'/git/commits/'+claim.commit,headers),
    ]);
    if(String(run.id)!==claim.runId||run.run_attempt!==1||run.event!=='push'||run.status!=='in_progress'||
      run.head_branch!=='SIT'||run.head_sha!==claim.commit||run.path!==workflow||String(run.repository?.id)!==repoId||
      run.actor?.login!==t.actor||String(run.actor?.id)!==t.actorId||
      run.triggering_actor?.login!==t.actor||String(run.triggering_actor?.id)!==t.actorId||
      source.sha!==claim.commit||source.tree?.sha!==claim.tree)return denied();
    const rules=environment.protection_rules;
    const reviewRules=Array.isArray(rules)?rules.filter((r:Obj)=>r.type==='required_reviewers'):[];
    if(environment.id!==envId||environment.name!==env||environment.can_admins_bypass!==false||
      environment.deployment_branch_policy?.custom_branch_policies!==true||
      environment.deployment_branch_policy?.protected_branches!==false||
      reviewRules.length!==1||reviewRules[0].prevent_self_review!==true||
      !Array.isArray(reviewRules[0].reviewers)||reviewRules[0].reviewers.length!==1||
      reviewRules[0].reviewers[0].type!=='User'||String(reviewRules[0].reviewers[0].reviewer?.id)!==ownerId||
      branchPolicies.total_count!==1||!Array.isArray(branchPolicies.branch_policies)||branchPolicies.branch_policies.length!==1||
      branchPolicies.branch_policies[0].name!=='SIT'||branchPolicies.branch_policies[0].type!=='branch')return denied();
    // Exact owner review of THIS run and scope digest, no alternate/rejected review.
    if(!Array.isArray(approvals)||approvals.length!==1)return denied();
    const a=approvals[0];
    if(a.state!=='approved'||String(a.user?.id)!==ownerId||a.user?.login!=='SotheriaHq'||
      a.comment!==selectedSeedApprovalComment(claim)||!Array.isArray(a.environments)||a.environments.length!==1||
      a.environments[0].id!==envId||a.environments[0].name!==env)return denied();
    // Recheck with the trusted runtime clock after all async issuer/API work.
    const finished=new Date(t.clock().getTime());
    const finishSeconds=Math.floor(finished.getTime()/1000);
    exactClaim(claim,t,finished);
    if(!Number.isFinite(finishSeconds)||finished.getTime()<started.getTime()||jwt.iat>finishSeconds||jwt.nbf>finishSeconds||jwt.exp<=finishSeconds||finishSeconds-jwt.iat>600)return denied();
    const intent:SeedReservationIntent=Object.freeze({email:claim.email,configuredCap:claim.cap,expiresAt:claim.expiresAt,actionExpiresAt:claim.expiresAt,
      nonceDigest:hash(claim.nonce),deploymentActorDigest:hash(JSON.stringify([jwt.iss,jwt.sub,jwt.actor_id,jwt.run_id,jwt.run_attempt,jwt.sha,jwt.jti])),
      ownerAuthorityDigest:hash(JSON.stringify([ownerId,envId,claim.runId,a.comment]))});
    return Object.freeze({intent,authority:Object.freeze({trustedDeploymentVerified:true as const,ownerAuthorizationVerified:true as const,
      ownerAuthorizedRequestDigest:seedReservationDigest(intent)})});
  }catch{return denied();}
}
