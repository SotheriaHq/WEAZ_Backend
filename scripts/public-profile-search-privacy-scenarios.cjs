const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { SearchService } = require('../src/search/search.service');

module.exports = async ({ prisma, makeUser, record }) => {
  const [database] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_adaptive_test_[a-f0-9]{32}$/.test(database.name));
  const actor = await makeUser();
  const privateName = 'private' + randomBytes(14).toString('hex');
  const hiddenHandle = 'hidden' + randomBytes(14).toString('hex');
  const publicName = 'atelier' + randomBytes(14).toString('hex');
  const personalImage = 'https://example.invalid/private-profile-fixture';
  await prisma.user.update({ where: { id: actor.actor.id }, data: {
    username: hiddenHandle, status: 'ACTIVE', isActive: 'Active', type: 'BRAND',
  } });
  await prisma.brand.update({ where: { id: actor.brandId }, data: { name: publicName, logo: null } });
  await prisma.userProfile.create({ data: { userId: actor.actor.id, firstName: privateName,
    lastName: 'SyntheticPrivate', profileImage: personalImage, showUsername: false,
    profileVisibility: 'UNLOCKED' } });
  const service = new SearchService(prisma, {});
  const lookup = (query) => service.searchProfilesPage(query, [query], 20, 0);
  const present = (result) => result.items.find(item => item.id === actor.actor.id);
  const byPrivateName = await lookup(privateName);
  const byHiddenHandle = await lookup(hiddenHandle);
  assert.equal(present(byPrivateName), undefined);
  assert.equal(byPrivateName.total, 0);
  assert.equal(present(byHiddenHandle), undefined);
  assert.equal(byHiddenHandle.total, 0);
  const byPublicBrand = await lookup(publicName);
  const item = present(byPublicBrand);
  assert(item, 'Public brand name must remain discoverable');
  assert.equal(item.title, publicName);
  assert.equal(item.imageUrl, null);
  assert.equal(item.subtitle, null);
  assert.equal(item.metadata.username, null);
  assert.equal(item.metadata.isBrand, true);
  assert(!JSON.stringify(item).includes(privateName));
  assert(!JSON.stringify(item).includes(personalImage));
  await prisma.userProfile.update({ where: { userId: actor.actor.id }, data: { showUsername: true } });
  const byExplicitHandle = await lookup(hiddenHandle);
  const handleItem = present(byExplicitHandle);
  assert(handleItem, 'Explicit public brand handle stays discoverable');
  assert.equal(handleItem.metadata.username, hiddenHandle);
  assert.equal(handleItem.imageUrl, null);
  assert(!JSON.stringify(handleItem).includes(privateName));
  const admin = await makeUser('SuperAdmin');
  const adminName = 'adminprivate' + randomBytes(14).toString('hex');
  await prisma.user.update({ where: { id: admin.actor.id }, data: { username: adminName, status: 'ACTIVE', isActive: 'Active' } });
  await prisma.brand.update({ where: { id: admin.brandId }, data: { name: adminName } });
  await prisma.userProfile.create({ data: { userId: admin.actor.id, firstName: adminName,
    lastName: 'SyntheticAdmin', showUsername: true, profileVisibility: 'UNLOCKED' } });
  const adminResult = await lookup(adminName);
  assert(!adminResult.items.some(item => item.id === admin.actor.id));
  assert.equal(adminResult.total, 0);
  record('public profile search row and count never use hidden brand-owner identity or administrator profiles; explicit public brand name and opted-in handle remain discoverable');
};
