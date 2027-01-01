import { generateKeyPairSync, sign } from 'node:crypto';
import { selectedSeedCanonical, verifySelectedSeedClaim, type SelectedSeedClaim } from './selected-sit-seed-attestation.private';
import { seedReservationDigest } from './seeded-superadmin-reservation.stage-a';

describe('source-only selected SIT seed attestation', () => {
  const owner = generateKeyPairSync('ed25519');
  const deployment = generateKeyPairSync('ed25519');
  const claim: SelectedSeedClaim = Object.freeze({
    version:'aru-selected-sit-seed-v1', audience:'aru-sit-selected-superadmin',
    repository:'SotheriaHq/WEAZ_Backend', environment:'sit',
    commit:'a'.repeat(40), tree:'b'.repeat(40), workflow:'protected-seed.yml',
    runId:'12345', runAttempt:1, actor:'fixture-deployer', ownerApprovalId:'fixture-owner-approval',
    email:'selected@example.invalid', cap:2,
    issuedAt:'2027-01-01T00:00:00.000Z', expiresAt:'2027-01-01T00:15:00.000Z', nonce:'a'.repeat(64),
  });
  const context = {
    commit:claim.commit, tree:claim.tree, workflow:claim.workflow, runId:claim.runId,
    runAttempt:claim.runAttempt, actor:claim.actor, ownerIssuer:owner.publicKey,
    deploymentIssuer:deployment.publicKey, now:new Date('2027-01-01T00:01:00.000Z'),
  };
  const signed = (c: SelectedSeedClaim, role:'owner'|'deployment', key = role==='owner'?owner.privateKey:deployment.privateKey) =>
    sign(null,Buffer.from(JSON.stringify(['aru-selected-sit-seed-attestation-v1',role,selectedSeedCanonical(c)])),key).toString('base64url');
  const verify = (c:SelectedSeedClaim=claim, ctx=context) => verifySelectedSeedClaim(c,signed(c,'owner'),signed(c,'deployment'),ctx);
  it('binds exact reviewed source, owner approval, actor, nonce, capped identity and expiry', () => {
    const result=verify();
    expect(result.intent.email).toBe(claim.email);
    expect(result.intent.configuredCap).toBe(2);
    expect(result.intent.nonceDigest).not.toBe(claim.nonce);
    expect(result.authority.ownerAuthorizedRequestDigest).toBe(seedReservationDigest(result.intent));
    expect(Object.isFrozen(result.intent)).toBe(true);
  });
  it.each([
    {environment:'prod'}, {repository:'other/repo'}, {commit:'c'.repeat(40)}, {tree:'c'.repeat(40)},
    {actor:'other'}, {workflow:'other.yml'}, {runId:'12346'}, {runAttempt:2},
    {cap:3}, {email:'SELECTED@example.invalid'}, {nonce:'x'.repeat(64)},
    {issuedAt:'2027-01-01T00:02:00.000Z'}, {expiresAt:'2027-01-01T00:16:00.000Z'},
    {extra:'unexpected'},
  ])('rejects even validly signed out-of-policy claims %j', (patch) => {
    expect(()=>verify({...claim,...patch} as SelectedSeedClaim)).toThrow('denied');
  });
  it('rejects unknown key, duplicate key, wrong role and changed signed content', () => {
    const ownerSig=signed(claim,'owner'), deploySig=signed(claim,'deployment');
    expect(()=>verifySelectedSeedClaim({...claim,email:'different@example.invalid'},ownerSig,deploySig,context)).toThrow('denied');
    expect(()=>verifySelectedSeedClaim(claim,deploySig,ownerSig,context)).toThrow('denied');
    expect(()=>verify(claim,{...context, deploymentIssuer:owner.publicKey})).toThrow('denied');
    expect(()=>verifySelectedSeedClaim(claim,ownerSig.slice(1),deploySig,context)).toThrow('denied');
  });
  it('rejects expired/future and wrong protected runner context',()=>{
    expect(()=>verify(claim,{...context,now:new Date(claim.expiresAt)})).toThrow('denied');
    expect(()=>verify(claim,{...context,actor:'untrusted-deployer'})).toThrow('denied');
    expect(()=>verify(claim,{...context,commit:'c'.repeat(40)})).toThrow('denied');
  });
  // Verification is deliberately not replay consumption. Stage A mandatory
  // disposable tests own nonce concurrency; B1 still rechecks collisions/cap.
});
