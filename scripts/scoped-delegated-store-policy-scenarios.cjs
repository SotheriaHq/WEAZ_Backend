const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { StoreService } = require('../src/store/store.service');
const { authTokenClaimsSelect } = require('../src/auth/helper/prisma-select.helper');

module.exports = async ({ prisma, makeUser, tokenService, request, response, record }) => {
  const owner = await makeUser();
  const other = await makeUser();
  const managerId = randomUUID();
  await prisma.user.create({ data: { id: managerId, username: 'manager-' + randomUUID(), email: managerId + '@example.invalid',
    password: 'fixture-password-hash', role: 'User', type: 'REGULAR', status: 'ACTIVE', isEmailVerified: true } });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: managerId }, select: authTokenClaimsSelect });
  const tokens = await tokenService.generateTokens(user, request(), response());
  const actor = { id: managerId, sid: tokens.refreshToken.split('.')[0], authVersion: user.authVersion, role: user.role };
  const memberId = randomUUID();
  await prisma.brandMember.create({ data: { id: memberId, brandId: owner.brandId, userId: managerId,
    role: 'MANAGER', status: 'ACTIVE', joinedAt: new Date() } });
  const service = new StoreService(prisma, {}, {}, {});
  assert.equal((await service.getScopedStorePolicies(actor, owner.brandId)).brandId, owner.brandId);
  await assert.rejects(() => service.getScopedStorePolicies(actor, other.brandId));
  const saved = await service.updateScopedStorePolicies(actor, owner.brandId, { returnsAccepted: false });
  assert.equal(saved.brandId, owner.brandId);
  assert.equal(saved.returnsAccepted, false);
  assert.equal((await prisma.storePolicy.findUniqueOrThrow({ where: { brandId: owner.brandId } })).returnsAccepted, false);
  assert.equal((await service.getScopedCustomOrderLeadTimeImpact(actor, owner.brandId, '1-2')).affectedCount, 0);
  await assert.rejects(() => service.updateScopedStorePolicies(actor, owner.brandId, { sizeChart: { url: 'data:image/png;base64,AAAA' } }));
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: managerId } })).type, 'REGULAR');

  let markLocked, unlock;
  const locked = new Promise(resolve => { markLocked = resolve; });
  const release = new Promise(resolve => { unlock = resolve; });
  const revoke = prisma.$transaction(async tx => {
    await tx.brandMember.update({ where: { id: memberId }, data: { status: 'SUSPENDED' } });
    markLocked();
    await release;
  });
  await locked;
  let settled = false;
  const attempt = assert.rejects(() => service.updateScopedStorePolicies(actor, owner.brandId, { returnsAccepted: true }))
    .finally(() => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.equal(settled, false, 'request must not skip the concurrent membership lock');
  } finally { unlock(); }
  await revoke;
  await attempt;
  assert.equal((await prisma.storePolicy.findUniqueOrThrow({ where: { brandId: owner.brandId } })).returnsAccepted, false);
  await assert.rejects(() => service.getScopedStorePolicies(actor, owner.brandId));

  await prisma.brandMember.update({ where: { id: memberId }, data: { status: 'ACTIVE', role: 'VIEWER' } });
  await assert.rejects(() => service.getScopedStorePolicies(actor, owner.brandId));
  await prisma.brandPermissionGrant.create({ data: { id: randomUUID(), brandMemberId: memberId,
    permissionCode: 'settings.update' } });
  assert.equal((await service.getScopedStorePolicies(actor, owner.brandId)).brandId, owner.brandId);
  await prisma.user.update({ where: { id: owner.actor.id }, data: { isEmailVerified: false } });
  await assert.rejects(() => service.updateScopedStorePolicies(actor, owner.brandId, { returnsAccepted: true }));
  await prisma.user.update({ where: { id: owner.actor.id }, data: { isEmailVerified: true } });
  await prisma.user.update({ where: { id: managerId }, data: { isEmailVerified: false } });
  await assert.rejects(() => service.getScopedStorePolicies(actor, owner.brandId));
  await prisma.user.update({ where: { id: managerId }, data: { isEmailVerified: true } });
  assert.equal((await prisma.storePolicy.findUniqueOrThrow({ where: { brandId: owner.brandId } })).returnsAccepted, false);
  record('verified regular manager uses exact explicit delegated brand policies; other scope, size-chart write, concurrent membership revocation, viewer without grant and unverified parties deny without policy mutation');
};
