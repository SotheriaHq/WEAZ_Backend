const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = async ({ prisma, makeUser, record, tokenService, request, response, access, strong, readSentCode }) => {
  const issuer = await makeUser('SuperAdmin');
  const subject = await makeUser('User');
  const shopper = await makeUser('User');
  const seller = await makeUser('User');
  const now = new Date();
  const base = {
    id: randomUUID(), operatorId: subject.actor.id, issuerId: issuer.actor.id,
    shopperId: shopper.actor.id, sellerId: seller.brandId, sellerOwnerId: seller.actor.id,
    variantId: randomUUID(), destinationId: 'ng-la', merchantId: 'synthetic-disposable-fixture',
    issuerAuthVersion: issuer.actor.authVersion, issuedAt: now,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
  };
  const leases = prisma.scopedSitPilotOperatorLease;
  await assert.rejects(() => leases.create({ data: { ...base, issuerId: subject.actor.id } }));
  await assert.rejects(() => leases.create({ data: { ...base, expiresAt: new Date(now.getTime() + 3 * 60 * 60 * 1000) } }));
  await assert.rejects(() => leases.create({ data: { ...base, operatorAuthVersion: 0 } }));
  await assert.rejects(() => leases.create({ data: { ...base, destinationId: 'unknown' } }));
  assert.equal(await leases.count({ where: { operatorId: subject.actor.id } }), 0);
  await leases.create({ data: base });
  const { resolveCurrentPrincipal } = require('../src/auth/access/current-principal');
  const { lockCurrentSecurityActor } = require('../src/auth/access/security-actor');
  await assert.rejects(() => resolveCurrentPrincipal(prisma, { sub: subject.actor.id, sid: subject.actor.sid,
    authVersion: subject.actor.authVersion, role: subject.actor.role, type: subject.user.type }));
  await assert.rejects(() => prisma.$transaction(tx => lockCurrentSecurityActor(tx, subject.actor)));
  await assert.rejects(() => tokenService.generateTokens(subject.user, request(), response()));
  await assert.rejects(() => tokenService.refreshToken(subject.tokens.refreshToken, request(), response()));
  assert.equal((await resolveCurrentPrincipal(prisma, { sub: issuer.actor.id, sid: issuer.actor.sid,
    authVersion: issuer.actor.authVersion, role: issuer.actor.role, type: issuer.user.type })).id, issuer.actor.id);
  await assert.rejects(() => leases.create({ data: { ...base, id: randomUUID() } }));
  await assert.rejects(() => leases.update({ where: { id: base.id }, data: { shopperId: randomUUID() } }));
  const activation = await Promise.all(Array.from({ length: 4 }, () => leases.updateMany({
    where: { id: base.id, activatedAt: null, revokedAt: null },
    data: { activatedAt: new Date(), operatorAuthVersion: 2 },
  })));
  assert.equal(activation.reduce((count, result) => count + result.count, 0), 1);
  const permit = await prisma.standardDeliveryPilotPermit.create({ data: {
    id: randomUUID(), issuedById: subject.actor.id, issuedByAuthVersion: 2, shopperId: base.shopperId,
    sellerId: base.sellerId, sellerOwnerId: base.sellerOwnerId, variantId: randomUUID(),
    merchant: base.merchantId, destinationCatalog: [], issuedAt: now,
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
  }});
  await assert.rejects(() => leases.update({ where: { id: base.id }, data: { boundPermitId: permit.id } }));
  const exactPermit = await prisma.standardDeliveryPilotPermit.create({ data: {
    id: randomUUID(), issuedById: subject.actor.id, issuedByAuthVersion: 2, shopperId: base.shopperId,
    sellerId: base.sellerId, sellerOwnerId: base.sellerOwnerId, variantId: base.variantId,
    merchant: base.merchantId, destinationCatalog: [], issuedAt: now,
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
  }});
  const binding = await Promise.all(Array.from({ length: 4 }, () => leases.updateMany({
    where: { id: base.id, boundPermitId: null, revokedAt: null },
    data: { boundPermitId: exactPermit.id },
  })));
  assert.equal(binding.reduce((count, result) => count + result.count, 0), 1);
  await assert.rejects(() => leases.update({ where: { id: base.id }, data: { boundPermitId: null } }));
  await leases.update({ where: { id: base.id }, data: { revokedAt: new Date() } });
  await assert.rejects(() => leases.update({ where: { id: base.id }, data: { revokedAt: null } }));
  await assert.rejects(() => leases.delete({ where: { id: base.id } }));
  assert.equal((await leases.findUniqueOrThrow({ where: { id: base.id } })).operatorAuthVersion, 2);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: subject.actor.id } })).role, 'User');
  const { TOTP, Secret } = require('otpauth');
  const { readIndependentScopedIssuer } = require('../src/auth/access/scoped-sit-pilot-issuer-authority');
  const { securityRequestContext, createSecurityLease } = require('../src/auth/access/security-request-context');
  const { withSecurityTransaction } = require('../src/auth/access/transactional-enforcement');
  const { ADMIN_PERMISSIONS } = require('../src/admin/constants/permissions');
  const route = '/admin/users/scoped-sit-pilot-operator';
  const saved = { APP_ENV: process.env.APP_ENV, SCOPED_SIT_PILOT_ISSUANCE_ENABLED: process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED,
    SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID: process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID };
  try {
    process.env.APP_ENV = 'sit';
    process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED = 'true';
    process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID = issuer.actor.id;
    const enrollmentEmail = await strong.requestEnrollmentEmail(issuer.actor, 'correct fixture password');
    const mailboxProof = await strong.confirmEnrollmentEmail(issuer.actor, enrollmentEmail.challengeId, readSentCode());
    const enrollment = await strong.beginTotp(issuer.actor, 'correct fixture password', mailboxProof.enrollmentProof);
    const totp = new TOTP({ issuer: 'ARU', secret: Secret.fromBase32(enrollment.secret), algorithm: 'SHA1', digits: 6, period: 30 });
    const enabled = await strong.confirmTotp(issuer.actor, enrollment.factorId, totp.generate());
    const raw = { actor: issuer.actor, policy: { sensitivity: 'CRITICAL_CHANGE', scope: 'ADMIN', action: 'admin.critical-change' },
      method: 'POST', route, path: route, body: { scope: { shopperId: base.shopperId, sellerId: base.sellerId, variantId: base.variantId, destinationId: base.destinationId } },
      requiredAdminPermissions: [ADMIN_PERMISSIONS.USERS_ROLE_ASSIGN_ADMIN], requiredRoles: ['SuperAdmin'] };
    const op = { ...raw, operationDigest: access.digest(raw), requestId: randomUUID() };
    const risk = { actorId: issuer.actor.id, sessionId: issuer.actor.sid, authVersion: issuer.actor.authVersion,
      sequence: 1, observedAt: Date.now(), state: 'NORMAL', score: 0, reasons: [] };
    let challengeId;
    try { await access.authorize(op, risk); assert.fail('Exact independent issuer proof required'); }
    catch (error) { assert.equal(error.getStatus(), 428); challengeId = error.getResponse().challengeId; }
    assert.ok(challengeId);
    op.proof = (await strong.verify(issuer.actor, challengeId, { recoveryCode: enabled.recoveryCodes[0] })).actionProof;
    await access.authorize(op, { ...risk, observedAt: Date.now() });
    const run = value => securityRequestContext.run({ operation: value, request: createSecurityLease() },
      () => withSecurityTransaction(prisma, tx => readIndependentScopedIssuer(tx)));
    process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED = 'false';
    await assert.rejects(() => run(op));
    process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED = 'true';
    process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID = subject.actor.id;
    await assert.rejects(() => run(op));
    process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID = issuer.actor.id;
    const verifiedIssuer = await run(op);
    assert.equal(verifiedIssuer.authority.id, issuer.actor.id);
    assert.equal(verifiedIssuer.proof.operationDigest, op.operationDigest);
    await assert.rejects(() => run({ ...op, requestId: randomUUID() }));
    record('scoped issuer authority requires actual mailbox-factor enrollment, exact non-exempt proof consumed inside transaction, independently configured same principal, enabled SIT and no replay');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  record('scoped pilot lease immutable durable marker, exact authority and scope constraints, one atomic activation, mismatched permit refusal, irreversible revocation; no privilege assigned');
};
