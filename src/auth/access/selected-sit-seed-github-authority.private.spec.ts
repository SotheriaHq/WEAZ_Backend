import {generateKeyPairSync, sign} from 'node:crypto';
import {verifySelectedSeedGithubAuthority,selectedSeedApprovalComment} from './selected-sit-seed-github-authority.private';
import type {SelectedSeedClaim} from './selected-sit-seed-attestation.private';

describe('private GitHub selected SIT authority',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),kid:'fixture-key',alg:'RS256',use:'sig'};
  const commit='a'.repeat(40),tree='b'.repeat(40),runId='12345',actor='fixture-deployer',actorId='12345';
  const environment='sit-selected-superadmin-seed',workflow='.github/workflows/selected-sit-superadmin-seed.yml';
  const repo='SotheriaHq/WEAZ_Backend',subject='repo:'+repo+':environment:'+environment,envId=32874940435;
  const now=new Date('2027-01-01T00:01:00.000Z'),time=Math.floor(now.getTime()/1000);
  const claim:SelectedSeedClaim={version:'aru-selected-sit-seed-v1',audience:'aru-sit-selected-superadmin',repository:repo,environment:'sit',commit,tree,workflow,runId,runAttempt:1,actor,ownerApprovalId:'gh-run-'+runId+'-env-'+envId,email:'fixture@example.invalid',cap:2,issuedAt:'2027-01-01T00:00:00.000Z',expiresAt:'2027-01-01T00:15:00.000Z',nonce:'e'.repeat(64)};
  const context={commit,tree,actor,actorId,subject,clock:()=>new Date(now),githubReadToken:'fixture-read-only-token'};
  const jwt={iss:'https://token.actions.githubusercontent.com',aud:claim.audience,sub:subject,repository:repo,repository_id:'1256034688',repository_owner_id:'289674758',environment,ref:'refs/heads/SIT',ref_type:'branch',event_name:'push',sha:commit,workflow_ref:repo+'/'+workflow+'@refs/heads/SIT',workflow_sha:commit,actor,actor_id:actorId,run_id:runId,run_attempt:'1',runner_environment:'github-hosted',jti:'fixture-jwt-id',iat:time-10,nbf:time-10,exp:time+60};
  const token=(patch:object={})=>{
    const part=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    const data=part({alg:'RS256',typ:'JWT',kid:'fixture-key'})+'.'+part({...jwt,...patch});
    return data+'.'+sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url');
  };
  const owner={login:'SotheriaHq',id:289674758};
  const api='https://api.github.com/repos/'+repo;
  let data:Record<string,any>;
  beforeEach(()=>{
    data={
      'https://token.actions.githubusercontent.com/.well-known/jwks':{keys:[jwk]},
      [api+'/actions/runs/'+runId]:{id:Number(runId),run_attempt:1,event:'push',status:'in_progress',head_branch:'SIT',head_sha:commit,path:workflow,repository:{id:1256034688},actor:{login:actor,id:Number(actorId)},triggering_actor:{login:actor,id:Number(actorId)}},
      [api+'/actions/runs/'+runId+'/approvals']:[{state:'approved',user:owner,comment:selectedSeedApprovalComment(claim),environments:[{id:envId,name:environment}]}],
      [api+'/environments/'+environment]:{id:envId,name:environment,can_admins_bypass:false,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'required_reviewers',prevent_self_review:true,reviewers:[{type:'User',reviewer:owner}]}]},
      [api+'/environments/'+environment+'/deployment-branch-policies']:{total_count:1,branch_policies:[{name:'SIT',type:'branch'}]},
      [api+'/git/commits/'+commit]:{sha:commit,tree:{sha:tree}},
    };
    jest.spyOn(global,'fetch').mockImplementation(async(url,options)=>{
      if(typeof url!=='string'||!(url in data))throw Error('unexpected network');
      expect(options?.redirect).toBe('error');
      if(url.startsWith(api))expect((options?.headers as Record<string,string>).Authorization).toBe('Bearer fixture-read-only-token');
      else expect((options?.headers as Record<string,string>).Authorization).toBeUndefined();
      return new Response(JSON.stringify(data[url]),{status:200});
    });
  });
  afterEach(()=>jest.restoreAllMocks());
  it('accepts exact signed deployment claims and independent owner review of salted scope',async()=>{
    const result=await verifySelectedSeedGithubAuthority(token(),claim,context);
    expect(result.intent.email).toBe(claim.email);expect(result.intent.nonceDigest).not.toBe(claim.nonce);
    expect(result.authority.trustedDeploymentVerified).toBe(true);
  });
  it.each([{ref:'refs/heads/main'},{repository_id:'123'},{actor_id:'289674758'},{run_attempt:'2'},{exp:time},{workflow_sha:'c'.repeat(40)},{aud:'other'}])('rejects signed out-of-scope JWT %j',async patch=>{
    await expect(verifySelectedSeedGithubAuthority(token(patch),claim,context)).rejects.toThrow('denied');
  });
  it('rejects wrong request, missing or self-review, changed target, and policy bypass',async()=>{
    const call=()=>verifySelectedSeedGithubAuthority(token(),claim,context);
    await expect(verifySelectedSeedGithubAuthority(token(),{...claim,email:'different@example.invalid'},context)).rejects.toThrow('denied');
    data[api+'/actions/runs/'+runId+'/approvals'][0].user={id:Number(actorId),login:actor};
    await expect(call()).rejects.toThrow('denied');
    data[api+'/actions/runs/'+runId+'/approvals'][0].user=owner;
    data[api+'/environments/'+environment].can_admins_bypass=true;
    await expect(call()).rejects.toThrow('denied');
    data[api+'/environments/'+environment].can_admins_bypass=false;
    data[api+'/git/commits/'+commit].tree.sha='c'.repeat(40);
    await expect(call()).rejects.toThrow('denied');
  });
  it('rejects proof that expires during async trust lookups and clock rollback',async()=>{
    const delayed=jest.fn().mockReturnValueOnce(new Date(now)).mockReturnValueOnce(new Date((time+61)*1000));
    await expect(verifySelectedSeedGithubAuthority(token(),claim,{...context,clock:delayed})).rejects.toThrow('denied');
    const rollback=jest.fn().mockReturnValueOnce(new Date(now)).mockReturnValueOnce(new Date(now.getTime()-1));
    await expect(verifySelectedSeedGithubAuthority(token(),claim,{...context,clock:rollback})).rejects.toThrow('denied');
  });
  it('rejects absent or corrupted token and unrecognized key without a live request',async()=>{
    await expect(verifySelectedSeedGithubAuthority(token().slice(0,-4),claim,context)).rejects.toThrow('denied');
    await expect(verifySelectedSeedGithubAuthority(token(),claim,{...context,actor:'SotheriaHq',actorId:'289674758'})).rejects.toThrow('denied');
  });
});
