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
    issuerAuthVersion: issuer.actor.authVersion, issuerFactorDigest: 'a'.repeat(64), issuedAt: now,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
  };
  const leases = prisma.scopedSitPilotOperatorLease;
  await assert.rejects(() => leases.create({ data: { ...base, issuerId: subject.actor.id } }));
  await assert.rejects(() => leases.create({ data: { ...base, expiresAt: new Date(now.getTime() + 3 * 60 * 60 * 1000) } }));
  await assert.rejects(() => leases.create({ data: { ...base, operatorAuthVersion: 0 } }));
  await assert.rejects(() => leases.create({ data: { ...base, destinationId: 'unknown' } }));
  assert.equal(await leases.count({ where: { operatorId: subject.actor.id } }), 0);
  await leases.create({ data: base });
  const { readScopedPilotSessionAdmission } = require('../src/auth/access/scoped-sit-pilot-session-admission');
  assert.equal((await readScopedPilotSessionAdmission(prisma, subject.actor.id, subject.actor.sid, subject.actor.authVersion, 'GET', '/auth/profile', new Date())).allowed, false);
  assert.equal(await readScopedPilotSessionAdmission(prisma, issuer.actor.id, issuer.actor.sid, issuer.actor.authVersion, 'GET', '/auth/profile', new Date()), null);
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
    data: { activatedAt: new Date(), operatorAuthVersion: 2, operatorFactorDigest: 'b'.repeat(64), operatorSessionId: subject.actor.sid },
  })));
  assert.equal(activation.reduce((count, result) => count + result.count, 0), 1);
  const permit = await prisma.standardDeliveryPilotPermit.create({ data: {
    id: randomUUID(), issuedById: subject.actor.id, issuedByAuthVersion: 2, shopperId: base.shopperId,
    sellerId: base.sellerId, sellerOwnerId: base.sellerOwnerId, variantId: randomUUID(),
    merchant: base.merchantId, destinationCatalog: [], issuedAt: now,
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
  }});
  await assert.rejects(() => leases.update({ where: { id: base.id }, data: { boundPermitId: permit.id } }));
  await prisma.standardDeliveryPilotPermit.update({ where: { id: permit.id }, data: { revokedAt: new Date() } });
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
  await prisma.standardDeliveryPilotPermit.update({ where: { id: exactPermit.id }, data: { revokedAt: new Date() } });
  await assert.rejects(() => leases.update({ where: { id: base.id }, data: { revokedAt: null } }));
  await assert.rejects(() => leases.delete({ where: { id: base.id } }));
  assert.equal((await leases.findUniqueOrThrow({ where: { id: base.id } })).operatorAuthVersion, 2);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: subject.actor.id } })).role, 'User');
  const { TOTP, Secret } = require('otpauth');
  const { readIndependentScopedIssuer } = require('../src/auth/access/scoped-sit-pilot-issuer-authority');
  const { reserveScopedPilotOperator } = require('../src/auth/access/scoped-sit-pilot-operator-issuance');
  const { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } = require('../src/payment/paystack-customer-fee');
  const { securityRequestContext, createSecurityLease } = require('../src/auth/access/security-request-context');
  const { withSecurityTransaction } = require('../src/auth/access/transactional-enforcement');
  const { ADMIN_PERMISSIONS } = require('../src/admin/constants/permissions');
  const route = '/admin/users/scoped-sit-pilot-operator';
  const fixtureEnvironment = { APP_ENV: 'sit', SCOPED_SIT_PILOT_ISSUANCE_ENABLED: 'true',
    SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID: issuer.actor.id, PAYSTACK_DEPLOYMENT: 'sit',
    PAYSTACK_SANDBOX_ACTOR_IDS: base.shopperId, PAYSTACK_MERCHANT_ID: 'scoped-operator-disposable-test',
    PAYSTACK_SECRET_KEY: 'sk_test_' + 'f'.repeat(40), PAYSTACK_CUSTOMER_FEE_MERCHANT_ID: 'scoped-operator-disposable-test',
    PAYSTACK_CUSTOMER_FEE_POLICY: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
  };
  const saved = Object.fromEntries(Object.keys(fixtureEnvironment).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, fixtureEnvironment);
    await prisma.user.update({ where: { id: base.shopperId }, data: { type: 'REGULAR' } });
    await prisma.brand.update({ where: { id: base.sellerId }, data: { verificationStatus: 'APPROVED', isStoreOpen: true } });
    const productId = randomUUID();
    await prisma.product.create({ data: { id: productId, brandId: base.sellerId, name: 'Scoped fixture outfit',
      price: 95000, sizes: ['M'], colors: ['Indigo'], publicationStatus: 'PUBLISHED', isActive: true,
      totalStock: 5, trackInventory: true, allowBackorders: false, firstPublishedAt: now, standardCheckoutEnabled: true } });
    await prisma.productVariant.create({ data: { id: base.variantId, productId, size: 'M', color: 'Indigo', stock: 5, price: 95000 } });
    const enrollmentEmail = await strong.requestEnrollmentEmail(issuer.actor, 'correct fixture password');
    const mailboxProof = await strong.confirmEnrollmentEmail(issuer.actor, enrollmentEmail.challengeId, readSentCode());
    const enrollment = await strong.beginTotp(issuer.actor, 'correct fixture password', mailboxProof.enrollmentProof);
    const totp = new TOTP({ issuer: 'ARU', secret: Secret.fromBase32(enrollment.secret), algorithm: 'SHA1', digits: 6, period: 30 });
    const enabled = await strong.confirmTotp(issuer.actor, enrollment.factorId, totp.generate());
    const raw = { actor: issuer.actor, policy: { sensitivity: 'CRITICAL_CHANGE', scope: 'ADMIN', action: 'admin.critical-change' },
      method: 'POST', route, path: route, body: { email: randomUUID() + '@example.invalid', firstName: 'Scoped', lastName: 'Fixture',
        shopperId: base.shopperId, sellerId: base.sellerId, variantId: base.variantId, destinationId: base.destinationId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(), approved: true, reason: 'Synthetic disposable fixture only' },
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
      () => withSecurityTransaction(prisma, async tx => ({ verifiedIssuer: await readIndependentScopedIssuer(tx), pending: await reserveScopedPilotOperator(tx) })));
    process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED = 'false';
    await assert.rejects(() => run(op));
    process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED = 'true';
    process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID = subject.actor.id;
    await assert.rejects(() => run(op));
    process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID = issuer.actor.id;
    const { verifiedIssuer, pending } = await run(op);
    assert.equal(verifiedIssuer.authority.id, issuer.actor.id);
    assert.equal(verifiedIssuer.proof.operationDigest, op.operationDigest);
    assert.equal(pending.state, 'PENDING');
    assert.equal(Object.keys(pending).sort().join(','), 'expiresAt,leaseId,nextAction,state');
    const createdLease = await leases.findUniqueOrThrow({ where: { id: pending.leaseId } });
    const created = await prisma.user.findUniqueOrThrow({ where: { id: createdLease.operatorId } });
    assert.equal(created.password, null);
    assert.equal(created.isEmailVerified, false);
    assert.equal(created.mustResetPassword, true);
    assert.equal(created.passwordCredentialStatus, 'NOT_SET');
    assert.equal(created.role, 'SuperAdmin');
    assert.equal(await prisma.adminAuditLog.count({ where: { targetId: pending.leaseId, targetType: 'ScopedSitPilotOperatorLease' } }), 1);
    assert.equal(await prisma.refreshToken.count({ where: { userId: created.id } }), 0);
    await assert.rejects(() => run({ ...op, requestId: randomUUID() }));
    const { activateScopedPilotOperator } = require('../src/auth/access/scoped-sit-pilot-operator-activation');
    const activateRaw = { ...raw, route: '/admin/users/scoped-sit-pilot-operator/:id/activate',
      path: '/admin/users/scoped-sit-pilot-operator/' + pending.leaseId + '/activate',
      body: { approved: true, reason: 'Synthetic incomplete onboarding fixture' } };
    const activateOp = { ...activateRaw, operationDigest: access.digest(activateRaw), requestId: randomUUID() };
    let activationChallenge;
    try { await access.authorize(activateOp, { ...risk, observedAt: Date.now() }); assert.fail('Activation needs fresh exact proof'); }
    catch (error) { assert.equal(error.getStatus(), 428); activationChallenge = error.getResponse().challengeId; }
    activateOp.proof = (await strong.verify(issuer.actor, activationChallenge, { recoveryCode: enabled.recoveryCodes[1] })).actionProof;
    await access.authorize(activateOp, { ...risk, observedAt: Date.now() });
    await assert.rejects(() => securityRequestContext.run({ operation: activateOp, request: createSecurityLease() },
      () => withSecurityTransaction(prisma, tx => activateScopedPilotOperator(tx))));
    assert.equal((await leases.findUniqueOrThrow({ where: { id: pending.leaseId } })).activatedAt, null);
    const { revokeScopedPilotOperator } = require('../src/auth/access/scoped-sit-pilot-operator-revocation');
    const revokeRaw = { ...raw, route: '/admin/users/scoped-sit-pilot-operator/:id/revoke',
      path: '/admin/users/scoped-sit-pilot-operator/' + pending.leaseId + '/revoke',
      body: { approved: true, reason: 'Synthetic fixture cleanup only' } };
    const revokeOp = { ...revokeRaw, operationDigest: access.digest(revokeRaw), requestId: randomUUID() };
    let revokeChallenge;
    try { await access.authorize(revokeOp, { ...risk, observedAt: Date.now() }); assert.fail('Revocation needs fresh exact proof'); }
    catch (error) { assert.equal(error.getStatus(), 428); revokeChallenge = error.getResponse().challengeId; }
    revokeOp.proof = (await strong.verify(issuer.actor, revokeChallenge, { recoveryCode: enabled.recoveryCodes[2] })).actionProof;
    await access.authorize(revokeOp, { ...risk, observedAt: Date.now() });
    const revocation = await securityRequestContext.run({ operation: revokeOp, request: createSecurityLease() },
      () => withSecurityTransaction(prisma, tx => revokeScopedPilotOperator(tx)));
    assert.equal(revocation.alreadyRevoked, false);
    assert.ok((await leases.findUniqueOrThrow({ where: { id: pending.leaseId } })).revokedAt);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: created.id } })).authVersion, created.authVersion + 1);
    assert.equal(await prisma.refreshToken.count({ where: { userId: created.id } }), 0);
    assert.equal(await prisma.adminAuditLog.count({ where: { targetId: pending.leaseId, targetType: 'ScopedSitPilotOperatorLease' } }), 2);
    record('scoped issuer authority requires actual mailbox-factor enrollment, exact non-exempt proof consumed inside transaction, independently configured same principal, enabled SIT and no replay');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  record('scoped pilot lease immutable durable marker, exact authority and scope constraints, one atomic activation, mismatched permit refusal, irreversible revocation; no privilege assigned');
};
