import {createHash} from 'node:crypto';
import {executeSelectedSitSeedBrokerPrivate, selectedBrokerApprovalComment, selectedBrokerCommitment} from './selected-sit-seed-broker.private';
import {reserveSelectedSitSuperAdminStageA} from './seeded-superadmin-reservation.stage-a';
import {bindSelectedSitSuperAdminStageB1} from './seeded-superadmin-binding.stage-b1';

jest.mock('./seeded-superadmin-reservation.stage-a',()=>({
  seedReservationDigest:jest.fn(()=> 'a'.repeat(64)),
  reserveSelectedSitSuperAdminStageA:jest.fn(async()=>({id:'fixture-reservation'})),
}));
jest.mock('./seeded-superadmin-binding.stage-b1',()=>({
  bindSelectedSitSuperAdminStageB1:jest.fn(async()=>({id:'fixture-binding',state:'PENDING_QUARANTINE'})),
}));
describe('private fixed seed broker authority',()=>{
  const h=(v:string)=>createHash('sha256').update(v).digest('hex');
  const now=new Date('2027-01-01T00:01:00.000Z');
  const c={version:'aru-selected-sit-broker-v2',repository:'SotheriaHq/WEAZ_Backend',environment:'sit',commit:'a'.repeat(40),tree:'b'.repeat(40),
    email:'fixture@example.invalid',cap:2,accountLifetimeMinutes:120,nonce:'e'.repeat(64),issuedAt:'2027-01-01T00:00:00.000Z',expiresAt:'2027-01-01T00:15:00.000Z',commentId:'12345',
    instanceHash:h('fixture-instance'),compartmentHash:h('fixture-compartment'),dbTargetHash:h('fixture-configured-target'),
    dbNameHash:h('/fixture'),dbServerHash:h('127.0.0.1'),dbActorHash:h('fixture-db-role'),machinePrincipalHash:h('fixture-restricted-peer')} as const;
  const p={commit:c.commit,tree:c.tree,instanceHash:c.instanceHash,compartmentHash:c.compartmentHash,dbTargetHash:c.dbTargetHash,dbNameHash:c.dbNameHash,dbServerHash:c.dbServerHash,dbActorHash:c.dbActorHash,machinePrincipalHash:c.machinePrincipalHash,
    allowedCommitment:selectedBrokerCommitment(c),approvalIssueNumber:419,peerUid:2001,brokerUid:2002};
  const b={authenticatedPeerUid:2001,actualBrokerUid:2002,actualCommit:c.commit,actualTree:c.tree,rootOwnedExecutableVerified:true,rootOwnedPolicyVerified:true,endpointAclVerified:true,configuredAppEnv:'sit',configuredDbTargetHash:c.dbTargetHash,clock:()=>new Date(now)};
  let owner:any;let db:any;
  beforeEach(()=>{
    jest.clearAllMocks();
    owner={id:12345,user:{id:289674758,login:'SotheriaHq'},author_association:'OWNER',issue_url:'https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/419',body:selectedBrokerApprovalComment(c),created_at:'2027-01-01T00:00:30Z',updated_at:'2027-01-01T00:00:30Z'};
    const tx={$executeRawUnsafe:jest.fn().mockResolvedValue(0),$queryRawUnsafe:jest.fn().mockResolvedValue([{db:'fixture',server:'127.0.0.1',actor:'fixture-db-role',ro:'on',now}])};
    db={$transaction:jest.fn(async f=>f(tx))};
    jest.spyOn(global,'fetch').mockImplementation(async(url,options)=>{
      expect(options?.redirect).toBe('error');
      const values:Record<string,string>={
        'http://169.254.169.254/opc/v2/instance/id':'fixture-instance',
        'http://169.254.169.254/opc/v2/instance/compartmentId':'fixture-compartment',
        'https://api.github.com/repos/SotheriaHq/WEAZ_Backend/issues/comments/12345':JSON.stringify(owner),
      };
      if(typeof url!=='string'||!(url in values))throw Error('unexpected network');
      return new Response(values[url],{status:200});
    });
  });
  afterEach(()=>jest.restoreAllMocks());
  it('only fixed reserved/bind path after exact private commitment, owner, host and DB checks',async()=>{
    expect(selectedBrokerCommitment({...c,commentId:'98765'})).toBe(p.allowedCommitment);
    const result=await executeSelectedSitSeedBrokerPrivate(db,c,p,b);
    expect(result).toEqual({reservationId:'fixture-reservation',bindingId:'fixture-binding',state:'PENDING_QUARANTINE'});
    expect(reserveSelectedSitSuperAdminStageA).toHaveBeenCalledTimes(1);
    expect(reserveSelectedSitSuperAdminStageA).toHaveBeenCalledWith(db,expect.objectContaining({expiresAt:'2027-01-01T02:01:00.000Z',actionExpiresAt:c.expiresAt}),expect.anything());
    expect(bindSelectedSitSuperAdminStageB1).toHaveBeenCalledTimes(1);
  });
  it.each([{authenticatedPeerUid:0},{actualBrokerUid:2001},{rootOwnedPolicyVerified:false},{endpointAclVerified:false},{configuredAppEnv:'prod'},{configuredDbTargetHash:'c'.repeat(64)}])('denies out-of-scope boundary %j',async patch=>{
    await expect(executeSelectedSitSeedBrokerPrivate(db,c,p,{...b,...patch})).rejects.toThrow('denied');
    expect(reserveSelectedSitSuperAdminStageA).not.toHaveBeenCalled();
  });
  it.each([{author_association:'COLLABORATOR'},{user:{id:12,login:'someone'}},{updated_at:'2027-01-01T00:00:31Z'},{created_at:'invalid',updated_at:'invalid'},{body:'different request'}])('denies altered owner record %j',async patch=>{
    owner={...owner,...patch};await expect(executeSelectedSitSeedBrokerPrivate(db,c,p,b)).rejects.toThrow('denied');
    expect(reserveSelectedSitSuperAdminStageA).not.toHaveBeenCalled();
  });
  it('denies changed lifetime, stale proof and DB clock skew',async()=>{
    const changed={...c,accountLifetimeMinutes:121} as unknown as typeof c;
    await expect(executeSelectedSitSeedBrokerPrivate(db,changed,{...p,allowedCommitment:selectedBrokerCommitment(changed)},b)).rejects.toThrow('denied');
    db.$transaction.mockImplementationOnce(async f=>f({$executeRawUnsafe:jest.fn(),$queryRawUnsafe:jest.fn().mockResolvedValue([{db:'fixture',server:'127.0.0.1',actor:'fixture-db-role',ro:'on',now:new Date(now.getTime()+6000)}])}));
    await expect(executeSelectedSitSeedBrokerPrivate(db,c,p,b)).rejects.toThrow('denied');
    expect(reserveSelectedSitSuperAdminStageA).not.toHaveBeenCalled();
  });
  it('denies changed email, stale proof and wrong DB',async()=>{
    await expect(executeSelectedSitSeedBrokerPrivate(db,{...c,email:'other@example.invalid'},p,b)).rejects.toThrow('denied');
    const clock=jest.fn().mockReturnValueOnce(now).mockReturnValueOnce(new Date(c.expiresAt));
    await expect(executeSelectedSitSeedBrokerPrivate(db,c,p,{...b,clock})).rejects.toThrow('denied');
    db.$transaction.mockImplementationOnce(async f=>f({$executeRawUnsafe:jest.fn(),$queryRawUnsafe:jest.fn().mockResolvedValue([{db:'other',server:'127.0.0.1',actor:'fixture-db-role',ro:'on'}])}));
    await expect(executeSelectedSitSeedBrokerPrivate(db,c,p,b)).rejects.toThrow('denied');
    expect(reserveSelectedSitSuperAdminStageA).not.toHaveBeenCalled();
  });
  it('does not retry a failed bind or release occupied reservation',async()=>{
    (bindSelectedSitSuperAdminStageB1 as jest.Mock).mockRejectedValueOnce(Error('fixture failure'));
    await expect(executeSelectedSitSeedBrokerPrivate(db,c,p,b)).rejects.toThrow('denied');
    expect(reserveSelectedSitSuperAdminStageA).toHaveBeenCalledTimes(1);
    expect(bindSelectedSitSuperAdminStageB1).toHaveBeenCalledTimes(1);
  });
});
