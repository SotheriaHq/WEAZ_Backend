const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AdminEmailChangeService } = require('../src/admin/email-change/admin-email-change.service');
const { AdminEmailChangeController } = require('../src/admin/email-change/admin-email-change.controller');

module.exports = async ({ prisma, makeUser, record }) => {
  const [database] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_adaptive_test_[a-f0-9]{32}$/.test(database.name));
  const requester = await makeUser('SuperAdmin'), reviewer = await makeUser('SuperAdmin');
  const notifications = [], emails = [];
  const service = new AdminEmailChangeService(prisma, {
    getAppName: () => 'ARU fixture',
    send: async (recipient) => {
      assert(recipient.endsWith('@example.invalid'), 'Only synthetic loopback fixtures');
      emails.push(recipient);
      return { dispatchStatus: 'QUEUED' };
    },
  }, { create: async (...args) => { notifications.push(args); return {}; } });
  const controller = new AdminEmailChangeController(service);
  const req = (actor) => ({ user: { id: actor.actor.id, role: actor.actor.role } });
  const currentEmail = (await prisma.user.findUniqueOrThrow({ where: { id: requester.actor.id } })).email;
  const request = async () => prisma.adminEmailChangeRequest.create({ data: {
    id: randomUUID(), adminId: requester.actor.id, currentEmail,
    newEmail: `${randomUUID()}@example.invalid`, status: 'PENDING_APPROVAL', otpVerifiedAt: new Date(),
  } });
  const assertUnchanged = async (id) => {
    const persisted = await prisma.adminEmailChangeRequest.findUniqueOrThrow({ where: { id } });
    assert.equal(persisted.status, 'PENDING_APPROVAL');
    assert.equal(persisted.reviewedById, null);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: requester.actor.id } })).email, currentEmail);
    assert.equal(notifications.length, 0);
    assert.equal(emails.length, 0);
  };
  const rejectSelf = await request();
  const approveSelf = await request();
  await assert.rejects(controller.approveRequest(approveSelf.id, req(requester)), err => err.getStatus?.() === 403);
  await assertUnchanged(approveSelf.id);
  await assert.rejects(controller.rejectRequest(rejectSelf.id, { reason: 'synthetic self-review' }, req(requester)), err => err.getStatus?.() === 403);
  await assertUnchanged(rejectSelf.id);
  record('SuperAdmin email-change self-approval and self-rejection deny without mutating verified mailbox, decision, notices or outbox');
  await controller.rejectRequest(rejectSelf.id, { reason: 'independent synthetic review' }, req(reviewer));
  const declined = await prisma.adminEmailChangeRequest.findUniqueOrThrow({ where: { id: rejectSelf.id } });
  assert.equal(declined.status, 'REJECTED');
  assert.equal(declined.reviewedById, reviewer.actor.id);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: requester.actor.id } })).email, currentEmail);
  await controller.approveRequest(approveSelf.id, req(reviewer));
  const approved = await prisma.adminEmailChangeRequest.findUniqueOrThrow({ where: { id: approveSelf.id } });
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.reviewedById, reviewer.actor.id);
  const changed = await prisma.user.findUniqueOrThrow({ where: { id: requester.actor.id } });
  assert.equal(changed.email, approveSelf.newEmail);
  assert.equal(changed.isEmailVerified, true);
  assert.equal(notifications.length, 2);
  assert.equal(emails.length, 2);
  record('distinct SuperAdmin may still reject or approve a verified synthetic email change, with correct review attribution');
};
