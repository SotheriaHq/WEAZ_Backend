// CI disposable only; actual Prisma transaction plus synthetic owner/IMDS responses.
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const h=s=>createHash('sha256').update(s).digest('hex');
module.exports=async({prisma})=>{
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST,'1');
  const url=new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1','[::1]'].includes(url.hostname));
  assert(/^\/wiez_seed_reservation_test_[a-f0-9]{32}$/.test(url.pathname));
  const [db]=await prisma.$queryRawUnsafe("SELECT current_database() db, inet_server_addr()::text server, current_user actor");
  assert.equal('/'+db.db,url.pathname);assert(/^127\.0\.0\.1(?:\/32)?$|^::1(?:\/128)?$/.test(db.server));
  const {executeSelectedSitSeedBrokerPrivate,selectedBrokerCommitment,selectedBrokerApprovalComment}=require('../src/auth/access/selected-sit-seed-broker.private');
  const start=new Date(Date.now()-5000),end=new Date(Date.now()+60000),now=new Date();
  const c={version:'aru-selected-sit-broker-v2',repository:'SotheriaHq/WEAZ_Backend',environment:'sit',
    commit:'a'.repeat(40),tree:'b'.repeat(40),email:'existing@example.invalid',cap:2,accountLifetimeMinutes:120,nonce:'f'.repeat(64),
    issuedAt:start.toISOString(),expiresAt:end.toISOString(),commentId:'99999',instanceHash:h('fixture-imds-instance'),
    compartmentHash:h('fixture-imds-compartment'),dbTargetHash:h(JSON.stringify([url.protocol,url.hostname,url.port,url.pathname])),
    dbNameHash:h(url.pathname),dbServerHash:h(db.server),dbActorHash:h(db.actor),machinePrincipalHash:h('fixture-peer')};
  const p={...Object.fromEntries(['commit','tree','instanceHash','compartmentHash','dbTargetHash','dbNameHash','dbServerHash','dbActorHash','machinePrincipalHash'].map(k=>[k,c[k]])),
    allowedCommitment:selectedBrokerCommitment(c),approvalIssueNumber:419,peerUid:2001,brokerUid:2002};
  const b={authenticatedPeerUid:2001,actualBrokerUid:2002,actualCommit:c.commit,actualTree:c.tree,rootOwnedExecutableVerified:true,
    rootOwnedPolicyVerified:true,endpointAclVerified:true,configuredAppEnv:'sit',configuredDbTargetHash:c.dbTargetHash,clock:()=>new Date(now)};
  let owner={id:99999,user:{id:289674758,login:'SotheriaHq'},author_association:'OWNER',
    issue_url:'https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/419',body:selectedBrokerApprovalComment(c),
    created_at:now.toISOString(),updated_at:now.toISOString()};
  const saved=global.fetch;
  let received=0;
  // Network requests mocked; actual host identity handled in separate real SIT verification.
  global.fetch=async(uri,opts)=>{
    received++;
    assert.equal(opts.redirect,'error');
    const data={'http://169.254.169.254/opc/v2/instance/id':'fixture-imds-instance',
      'http://169.254.169.254/opc/v2/instance/compartmentId':'fixture-imds-compartment',
      'https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/comments/99999':JSON.stringify(owner)};
    assert(Object.hasOwn(data,uri));return new Response(data[uri]);
  };
  try{
    const counts=()=>Promise.all([prisma.user.count(),prisma.selectedSitSuperAdminReservation.count(),prisma.selectedSitSuperAdminBinding.count(),prisma.refreshToken.count(),prisma.securityFactor.count(),prisma.emailOutbox.count(),prisma.adminAuditLog.count()]);
    const before=await counts();
    // Exact valid synthetic owner/host + actual DB check, but actual existing User collision.
    await assert.rejects(()=>executeSelectedSitSeedBrokerPrivate(prisma,c,p,b),/denied/);
    assert.equal(received,3);assert.deepEqual(await counts(),before);
    // Wrong owner and wrong actual DB identity both reject, no side effects.
    owner={...owner,author_association:'COLLABORATOR'};
    await assert.rejects(()=>executeSelectedSitSeedBrokerPrivate(prisma,c,p,b),/denied/);
    assert.deepEqual(await counts(),before);
    owner={...owner,author_association:'OWNER'};
    const wrong={...c,dbNameHash:h('/wrong')},wrongPolicy={...p,dbNameHash:wrong.dbNameHash,allowedCommitment:selectedBrokerCommitment(wrong)};
    owner={...owner,body:selectedBrokerApprovalComment(wrong)};
    await assert.rejects(()=>executeSelectedSitSeedBrokerPrivate(prisma,wrong,wrongPolicy,b),/denied/);
    assert.deepEqual(await counts(),before);
    console.log('Actual disposable PG broker collision, invalid owner and wrong database denied; zero side effects; mock external proof only.');
  }finally{global.fetch=saved;}
};
