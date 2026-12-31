const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ContentIntegrityService } = require('../src/content-integrity/content-integrity.service');
const { NotificationsService } = require('../src/notifications/notifications.service');
const { PushNotificationsService } = require('../src/notifications/push-notifications.service');
const { NotificationRegistry } = require('../src/notifications/notifications.registry');
const { DEFAULT_NOTIFICATION_SETTINGS } = require('../src/notifications/notifications.types');

module.exports = async function verifyContentReviewConcurrency({prisma}) {
  // Disposable-fixture diagnostics only: fixed names and allowlisted classifications.
  let stage = 'content-review:setup';
  const markStage = next => { stage = next; console.log('CONTENT_REVIEW_STAGE', stage); };
  const prismaCodes = new Set(['P2000','P2002','P2003','P2004','P2010','P2025','P2028','P2034','P2039','ERR_ASSERTION']);
  const sqlStates = new Set(['23502','23503','23505','23514','22P02','22001','25P02','40001','40P01','55P03','57014','42601','42703','42P01','42883','0A000','08003','08006','53300']);
  try {
  markStage('content-review:setup');
  const [database] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_checkout_media_[a-f0-9]{32}$/.test(database.name));
  const cases = [], owner = randomUUID(), admin = randomUUID(), brandId = randomUUID(); let providerCalls = 0;
  await prisma.user.createMany({data: [owner,admin].map(id => ({id, username: id, email: `${id}@example.invalid`, type: id === owner ? 'BRAND' : 'REGULAR', notificationSettings: DEFAULT_NOTIFICATION_SETTINGS}))});
  await prisma.brand.create({data: {id: brandId, ownerId: owner, name: 'Review concurrency fixture'}});
  const registry = NotificationRegistry.createDefault(), push = new PushNotificationsService(prisma, registry);
  push.getExpoClient = async () => {providerCalls++; throw Error('No provider delivery in review fixture');};
  const notifications = new NotificationsService(prisma, {}, {}, registry, {}, {}, push);
  const service = new ContentIntegrityService(prisma, notifications);
  service.getSubmission = id => prisma.contentSubmission.findUniqueOrThrow({where: {id}});
  const slots = ['FRONT','BACK','LEFT_SIDE','RIGHT_SIDE'];
  const files = slots.map((_, i) => ({id: randomUUID(), userId: owner, originalName: 'review.jpg', fileName: 'review.jpg', s3Key: randomUUID(), s3Url: `https://example.invalid/review-${i}.jpg`, fileType: 'POST_IMAGE', mimeType: 'image/jpeg', size: 100, processingStatus: 'READY'}));
  await prisma.fileUpload.createMany({data: files});
  const make = async () => {
    const id = randomUUID();
    await prisma.product.create({data: {id, brandId, name: 'Current review version', price: 1000, publicationStatus: 'IN_REVIEW', isActive: false, images: files.map(file => file.s3Url), thumbnail: files[0].s3Url}});
    await prisma.productMedia.createMany({data: slots.map((viewSlot, orderIndex) => ({id: randomUUID(), productId: id, fileUploadId: files[orderIndex].id, viewSlot, orderIndex, brandId, createdById: owner}))});
    const submission = await prisma.$transaction(tx => service.createSubmission(tx, {entityType: 'PRODUCT', productId: id, brandId, submittedById: owner, previousStatus: 'DRAFT'}));
    return {id, submission};
  };
  const decide = (submission, extra={}) => service.reviewSubmission({submissionId: submission.id, adminUserId: admin, action: 'approve', ...extra});
  const notices = id => prisma.notification.count({where: {payload: {path: ['submissionId'], equals: id}}});
  const audits = id => prisma.adminAuditLog.count({where: {action: 'ADMIN_CONTENT_REVIEW_ACTION', metadata: {path: ['submissionId'], equals: id}}});
  markStage('content-review:competing-decisions');
  const first = await make();
  const results = await Promise.allSettled(Array.from({length: 26}, (_, i) => decide(first.submission, i%2 ? {action: 'reject', reasonCode: 'OTHER', reasonNote: 'Review fixture rejection'} : {})));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert(results.filter(result => result.status === 'rejected').every(result => /no longer awaiting review/.test(result.reason.message)));
  assert.equal(await audits(first.submission.id), 1); assert.equal(await notices(first.submission.id), 1);
  const notice = await prisma.notification.findFirstOrThrow({where: {payload: {path: ['submissionId'], equals: first.submission.id}}});
  assert.equal(await prisma.notificationChannelOutbox.count({where: {id: notice.id}}), 1);
  const outcome = await prisma.contentSubmission.findUniqueOrThrow({where: {id: first.submission.id}});
  const product = await prisma.product.findUniqueOrThrow({where: {id: first.id}});
  assert.equal(product.publicationStatus, outcome.status === 'APPROVED' ? 'PUBLISHED' : 'REJECTED');
  assert.equal(product.isActive, outcome.status === 'APPROVED');
  assert.equal(await prisma.brandTrustEvent.count({where: {brandId, eventType: {in: ['CONTENT_APPROVED','CONTENT_REJECTED','CONTENT_CHANGES_REQUESTED']}, metadata: {path: ['submissionId'], equals: first.submission.id}}}), 1);
  cases.push('26 competing approve/reject decisions yield one current source/submission decision, one audit, one trust event and one durable inbox/channel intent');

  markStage('content-review:withdrawn-draft');
  const draft = await make();
  await prisma.product.update({where: {id: draft.id}, data: {publicationStatus: 'DRAFT'}});
  await assert.rejects(decide(draft.submission), /withdrawn, changed or already reviewed/);
  assert.equal(await notices(draft.submission.id), 0); assert.equal(await audits(draft.submission.id), 0);
  assert.equal((await prisma.product.findUniqueOrThrow({where: {id: draft.id}})).publicationStatus, 'DRAFT');
  cases.push('a saved draft cannot be published by a still-open old submission');

  markStage('content-review:changed-fingerprint');
  const changed = await make();
  await prisma.product.update({where: {id: changed.id}, data: {name: 'A different submitted version'}});
  await assert.rejects(decide(changed.submission), /changed after submission/);
  assert.equal(await audits(changed.submission.id), 0);
  cases.push('a changed review fingerprint refuses an old approval until the current source is resubmitted');

  markStage('content-review:media-readiness');
  const unready = await make();
  await prisma.fileUpload.update({where: {id: files[0].id}, data: {processingStatus: 'PENDING'}});
  await assert.rejects(decide(unready.submission), /fully processed/);
  assert.equal((await prisma.contentSubmission.findUniqueOrThrow({where: {id: unready.submission.id}})).status, 'IN_REVIEW');
  assert.equal(await notices(unready.submission.id), 0);
  await prisma.fileUpload.update({where: {id: files[0].id}, data: {processingStatus: 'READY'}});
  cases.push('approval rechecks required media readiness and rolls back without notification when processing is incomplete');

  markStage('content-review:self-or-deleted');
  const own = await make();
  await assert.rejects(decide(own.submission, {adminUserId: owner}), /own content/);
  assert.equal(await audits(own.submission.id), 0);
  const deleted = await make();
  await prisma.product.delete({where: {id: deleted.id}});
  await assert.rejects(decide(deleted.submission), /no longer exists/);
  cases.push('self-review and a deleted source cannot produce a decision or review audit');

  markStage('content-review:channel-rollback');
  const atomic = await make();
  const {v5} = require('uuid'), notificationId = v5(`content-reviewed:${atomic.submission.id}:${owner}`, v5.URL);
  await prisma.$executeRawUnsafe(`ALTER TABLE "NotificationChannelOutbox" ADD CONSTRAINT review_failure_fixture CHECK (id<>'${notificationId}'::uuid)`);
  try { await assert.rejects(decide(atomic.submission)); }
  finally { await prisma.$executeRawUnsafe('ALTER TABLE "NotificationChannelOutbox" DROP CONSTRAINT review_failure_fixture'); }
  assert.equal((await prisma.contentSubmission.findUniqueOrThrow({where: {id: atomic.submission.id}})).status, 'IN_REVIEW');
  assert.equal((await prisma.product.findUniqueOrThrow({where: {id: atomic.id}})).publicationStatus, 'IN_REVIEW');
  assert.equal(await audits(atomic.submission.id), 0); assert.equal(await notices(atomic.submission.id), 0);
  await decide(atomic.submission);
  assert.equal(await notices(atomic.submission.id), 1);
  assert.equal(await audits(atomic.submission.id), 1);
  cases.push('a real channel-intent CHECK failure atomically rolls back decision, media, audit, trust event and inbox; retry commits one complete outcome');

  const waitForSourceLock = async () => {
    const deadline = Date.now()+5000;
    while (Date.now()<deadline) {
      const blocked = await prisma.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%content-review-source-lock%'`;
      if (blocked.length) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Review did not wait on the real source row lock');
  };
  for (const resubmit of [false,true]) {
    markStage(resubmit ? 'content-review:resubmit-lock' : 'content-review:withdrawal-lock');
    const target = await make(); let release, ready;
    const readyPromise = new Promise(resolve => {ready=resolve;}), releasePromise = new Promise(resolve => {release=resolve;});
    let replacement;
    const editing = prisma.$transaction(async tx => {
      await tx.product.update({where: {id: target.id}, data: {publicationStatus: resubmit ? 'IN_REVIEW' : 'DRAFT', name: 'Winning edit'}});
      if (resubmit) replacement = await service.createSubmission(tx, {entityType: 'PRODUCT', productId: target.id, brandId, submittedById: owner});
      ready(); await releasePromise;
    }, {timeout: 15000});
    editing.catch(() => {});
    await Promise.race([readyPromise, editing]);
    const pending = decide(target.submission); pending.catch(() => {});
    try { await waitForSourceLock(); } finally {release();}
    await editing;
    await assert.rejects(pending, resubmit ? /no longer awaiting review/ : /withdrawn, changed or already reviewed/);
    assert.equal(await audits(target.submission.id), 0);
    if (resubmit) {
      assert.equal((await prisma.contentSubmission.findUniqueOrThrow({where: {id: target.submission.id}})).status, 'SUPERSEDED');
      await decide(replacement);
      assert.equal((await prisma.product.findUniqueOrThrow({where: {id: target.id}})).publicationStatus, 'PUBLISHED');
    }
    cases.push(resubmit ? 'a real lock waiter sees the superseding submission and refuses its stale decision while the current review can be approved' : 'a real lock waiter reads a committed withdrawal and preserves the saved draft');
  }
  markStage('content-review:concurrent-resubmits');
  const concurrent = await make();
  await Promise.all(Array.from({length: 26}, () => prisma.$transaction(tx => service.createSubmission(tx, {entityType: 'PRODUCT', productId: concurrent.id, brandId, submittedById: owner}), {timeout: 15000})));
  assert.equal(await prisma.contentSubmission.count({where: {productId: concurrent.id, status: 'IN_REVIEW'}}), 1);
  assert.equal(await prisma.contentSubmission.count({where: {productId: concurrent.id, status: 'SUPERSEDED'}}), 26);
  assert.equal(providerCalls, 0);
  cases.push('26 concurrent resubmissions share the source lock and retain exactly one current submission without provider calls');
  const storage = {deleteS3ObjectByKey: async () => {providerCalls++; throw Error('No storage deletion before commit');}, deleteS3ObjectsByKeys: async () => {providerCalls++; throw Error('No storage deletion before commit');}};
  const catalog = new (require('../src/store/store.service').StoreService)(prisma, {}, storage, {});
  catalog.contentIntegrity = service;
  const collections = new (require('../src/collections/collections.service').CollectionsService)(prisma, {}, {}, storage, catalog);
  collections.contentIntegrity = service;
  markStage('content-review:product-approval-removal');
  const removal = await make();
  const deleteVsApprove = await Promise.allSettled([decide(removal.submission), catalog.deleteProductMedia(owner, removal.id, files[0].id)]);
  assert.equal(deleteVsApprove.filter(row => row.status === 'fulfilled').length, 1);
  const removalState = await prisma.product.findUniqueOrThrow({where: {id: removal.id}});
  assert(removalState.publicationStatus !== 'PUBLISHED' || await prisma.productMedia.count({where: {productId: removal.id}}) === 4);
  cases.push('competing product approval and required-media deletion serialize; an approved product retains all required slots, otherwise deletion wins and approval is refused');

  markStage('content-review:product-clear-reorder');
  const clear = await make();
  const clearVsApprove = await Promise.allSettled([decide(clear.submission), catalog.reorderProductMedia(owner, clear.id, [], files.map(file => file.id))]);
  assert.equal(clearVsApprove[0].status, 'fulfilled');
  assert.equal(clearVsApprove[1].status, 'rejected');
  assert.match(clearVsApprove[1].reason.message, /Provide the complete current and new media order/);
  const clearState = await prisma.product.findUniqueOrThrow({where: {id: clear.id}});
  assert.equal(clearState.publicationStatus, 'PUBLISHED');
  assert.deepEqual(clearState.images, files.map(file => file.s3Url));
  assert.equal(clearState.thumbnail, files[0].s3Url);
  assert.equal(await prisma.productMedia.count({where: {productId: clear.id}}), 4);
  cases.push('clear-all reorder is rejected even while approval proceeds, retaining all published media and cover');

  markStage('content-review:product-concurrent-removal');
  const twoDeletes = await make();
  await Promise.all([0,1].map(i => catalog.deleteProductMedia(owner, twoDeletes.id, files[i].id)));
  assert.deepEqual((await prisma.product.findUniqueOrThrow({where: {id: twoDeletes.id}})).images.sort(), files.slice(2).map(file => file.s3Url).sort());
  assert.equal(await prisma.productMedia.count({where: {productId: twoDeletes.id}}), 2);
  assert(await prisma.fileUpload.findUnique({where: {id: files[0].id}}));
  cases.push('two concurrent product removals retain both changes and keep a file still referenced by other content');

  const stageKey = id => `POST_IMAGE/${owner}/product-attachment-staging/${id}/${randomUUID()}.jpg`;
  const stageFile = (overrides = {}) => { const id = randomUUID(), s3Key = stageKey(id); return {...files[0], id, s3Key, s3Url: `https://example.invalid/${s3Key}`, ...overrides}; };
  const recordStagedIntent = row => prisma.presignedUpload.create({data:{id:row.id,userId:owner,originalName:'fixture.jpg',contentType:'image/jpeg',fileType:'POST_IMAGE',s3Key:`POST_IMAGE/${owner}/product-attachment-input/${row.id}/fixture.jpg`,status:'USED',expiresAt:new Date(Date.now()+60_000),finalizedAt:new Date()}});
  let postCommitProcessing = 0;
  storage.dispatchPresignedImageProcessing = async id => {
    const file = await prisma.fileUpload.findUniqueOrThrow({where:{id}});
    const intent = await prisma.presignedUpload.findUniqueOrThrow({where:{id}});
    assert.equal(file.productAttachmentPendingAt,null); assert(intent.processingRequestedAt instanceof Date);
    assert.equal(await prisma.productMedia.count({where:{fileUploadId:id}}),1);
    postCommitProcessing++;
  };
  for (const primary of [true,false]) {
    markStage(primary ? 'content-review:primary-upload' : 'content-review:reorder-upload');
    const target = await make(), extra = stageFile();
    await prisma.fileUpload.create({data: {...extra, productAttachmentPendingAt: new Date()}});
    await recordStagedIntent(extra);
    storage.uploadFile = async () => ({id: extra.id, url: extra.s3Url});
    const expectedIds = files.map(file => file.id);
    const desiredIds = [expectedIds[0], ...expectedIds.slice(1).reverse()];
    const changes = await Promise.allSettled([
      catalog.uploadProductMedia(owner, target.id, {originalname: 'fixture.jpg'}, false, 'DETAIL'),
      primary ? catalog.setPrimaryProductMedia(owner, target.id, files[1].id) : catalog.reorderProductMedia(owner, target.id, desiredIds, expectedIds),
    ]);
    assert.equal(changes[0].status, 'fulfilled');
    const current = await prisma.product.findUniqueOrThrow({where: {id: target.id}});
    assert.equal(current.images.length, 5); assert(current.images.includes(extra.s3Url));
    assert.equal(await prisma.productMedia.count({where: {productId: target.id}}), 5);
    assert.equal((await prisma.fileUpload.findUniqueOrThrow({where: {id: extra.id}})).productAttachmentPendingAt, null, 'Attachment clears marker atomically');
    const admittedProcessing = await prisma.presignedUpload.findUniqueOrThrow({where:{id:extra.id}});
    assert(admittedProcessing.processingRequestedAt instanceof Date); assert.equal(admittedProcessing.processingEnqueuedAt, null);
    if (primary) {assert.equal(changes[1].status, 'fulfilled'); assert.equal(current.thumbnail, files[1].s3Url);}
    else {
      if (changes[1].status === 'rejected') assert.match(changes[1].reason.message, /Saved image order changed/);
      const committedOrder = changes[1].status === 'fulfilled' ? desiredIds : expectedIds;
      const expectedImages = [...committedOrder.map(id => files.find(file => file.id === id).s3Url), extra.s3Url];
      assert.deepEqual(current.images, expectedImages);
      assert.equal(current.thumbnail, files[0].s3Url);
      const actualLinks = await prisma.productMedia.findMany({where: {productId: target.id}, orderBy:[{orderIndex:'asc'},{createdAt:'asc'}], select:{fileUploadId:true}});
      assert.deepEqual(actualLinks.map(row => row.fileUploadId), [...committedOrder, extra.id]);
    }
    cases.push(primary ? 'primary selection uses the current locked image list and cannot overwrite a concurrent upload' : 'a stale reorder cannot silently drop a concurrent upload; a complete reorder that wins first remains valid');
  }

  assert.equal(postCommitProcessing,2,'Direct attach dispatch observes only committed marker, intent and product link');
  markStage('content-review:published-design-removal');
  const design = randomUUID();
  await prisma.collection.create({data: {id: design, ownerId: owner, title: 'Protected published design', status: 'PUBLISHED', visibility: 'PUBLIC'}});
  const designMedia = slots.map((viewSlot, orderIndex) => ({id: randomUUID(), collectionId: design, fileUploadId: files[orderIndex].id, viewSlot, orderIndex, mediaType: 'POST_IMAGE'}));
  await prisma.collectionMedia.createMany({data: designMedia});
  await prisma.collection.update({where: {id: design}, data: {coverMediaId: designMedia[0].id}});
  await assert.rejects(collections.deleteCollectionMedia(design, designMedia[0].id, owner), /Published designs cannot remove required/);
  await assert.rejects(collections.deleteCollectionItem(design, files[0].id, owner), /Published designs cannot remove required/);
  assert.equal(await prisma.collectionMedia.count({where: {collectionId: design}}), 4);
  cases.push('both collection deletion entry points preserve required published-design media and perform no storage I/O');
  markStage('content-review:draft-design-removal');
  await prisma.collection.update({where: {id: design}, data: {status: 'DRAFT'}});
  const detached = await collections.deleteCollectionMedia(design, designMedia[0].id, owner);
  assert(detached.coverReassigned); assert(!detached.deletedCollection);
  assert(await prisma.fileUpload.findUnique({where: {id: files[0].id}}));
  assert.equal(await prisma.storageObjectDeletion.count({where: {s3Key: files[0].s3Key}}), 0);
  cases.push('draft design removal reassigns its cover atomically while preserving media shared with another source');

  markStage('content-review:detach-rollback');
  const onlyDesign = randomUUID(), onlyFile = {...files[0], id: randomUUID(), s3Key: randomUUID(), s3Url: `https://example.invalid/${randomUUID()}.jpg`}, onlyMedia = randomUUID();
  await prisma.fileUpload.create({data: onlyFile});
  await prisma.collection.create({data: {id: onlyDesign, ownerId: owner, title: 'Atomic detach design', status: 'DRAFT'}});
  await prisma.collectionMedia.create({data: {id: onlyMedia, collectionId: onlyDesign, fileUploadId: onlyFile.id, mediaType: 'POST_IMAGE', viewSlot: 'FRONT', orderIndex: 0}});
  await prisma.collection.update({where: {id: onlyDesign}, data: {coverMediaId: onlyMedia}});
  await prisma.$executeRawUnsafe(`ALTER TABLE "StorageObjectDeletion" ADD CONSTRAINT review_storage_failure_fixture CHECK ("s3Key"<>'${onlyFile.s3Key}')`);
  try {await assert.rejects(collections.deleteCollectionItem(onlyDesign, onlyFile.id, owner));}
  finally {await prisma.$executeRawUnsafe('ALTER TABLE "StorageObjectDeletion" DROP CONSTRAINT review_storage_failure_fixture');}
  assert(await prisma.collectionMedia.findUnique({where: {id: onlyMedia}}));
  assert(await prisma.fileUpload.findUnique({where: {id: onlyFile.id}}));
  assert.equal((await prisma.collection.findUniqueOrThrow({where: {id: onlyDesign}})).coverMediaId, onlyMedia);
  const removed = await collections.deleteCollectionItem(onlyDesign, onlyFile.id, owner);
  assert(removed.deletedCollection);
  assert.equal(await prisma.fileUpload.findUnique({where: {id: onlyFile.id}}), null);
  assert.equal(await prisma.storageObjectDeletion.count({where: {s3Key: onlyFile.s3Key}}), 1);
  assert.equal(providerCalls, 0);
  cases.push('a storage-queue CHECK failure preserves design, cover, file and media; retry queues the key exactly once and soft-deletes the now-empty design without a storage request');
  markStage('content-review:permanent-detach');
  const permanent = randomUUID(), unique = {...files[0], id: randomUUID(), s3Key: randomUUID(), s3Url: `https://example.invalid/${randomUUID()}.jpg`};
  await prisma.fileUpload.create({data: unique});
  await prisma.fileVariant.create({data: {id: randomUUID(), fileUploadId: unique.id, variantKind: 'CARD', format: 'WEBP', assetVersion: 1, width: 100, height: 100, sizeBytes: 100, quality: 95, s3Key: `${unique.s3Key}/card`, s3Url: `https://example.invalid/${unique.s3Key}/card`}});
  await prisma.collection.create({data: {id: permanent, ownerId: owner, title: 'Permanent detach fixture', deletedAt: new Date()}});
  const permanentMedia = [unique,files[0]].map((file, i) => ({id: randomUUID(), collectionId: permanent, fileUploadId: file.id, viewSlot: slots[i], orderIndex: i, mediaType: 'POST_IMAGE'}));
  await prisma.collectionMedia.createMany({data: permanentMedia});
  await prisma.$executeRawUnsafe(`ALTER TABLE "StorageObjectDeletion" ADD CONSTRAINT permanent_storage_failure_fixture CHECK ("s3Key"<>'${unique.s3Key}')`);
  try {await assert.rejects(collections.permanentlyDeleteCollection(permanent, owner, 'design'));}
  finally {await prisma.$executeRawUnsafe('ALTER TABLE "StorageObjectDeletion" DROP CONSTRAINT permanent_storage_failure_fixture');}
  assert(await prisma.collection.findUnique({where: {id: permanent}}));
  assert.equal(await prisma.collectionMedia.count({where: {collectionId: permanent}}), 2);
  assert(await prisma.fileUpload.findUnique({where: {id: unique.id}}));
  const permanentRuns = await Promise.allSettled(Array.from({length: 6}, () => collections.permanentlyDeleteCollection(permanent, owner, 'design')));
  assert.equal(permanentRuns.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(await prisma.collection.findUnique({where: {id: permanent}}), null);
  assert.equal(await prisma.fileUpload.findUnique({where: {id: unique.id}}), null);
  assert(await prisma.fileUpload.findUnique({where: {id: files[0].id}}));
  assert.equal(await prisma.storageObjectDeletion.count({where: {s3Key: {in: [unique.s3Key,`${unique.s3Key}/card`]}}}), 2);
  assert.equal(await prisma.storageObjectDeletion.count({where: {s3Key: files[0].s3Key}}), 0);
  cases.push('permanent design deletion rolls back on storage-queue failure; six competitors produce one deletion, preserve shared files and queue the unused original plus its variant once');

  for (const store of [false,true]) {
    markStage(store ? 'content-review:store-restore-lock' : 'content-review:design-restore-lock');
    const restored = randomUUID(), delegate = store ? prisma.storeCollection : prisma.collection;
    await delegate.create({data: {id: restored, ownerId: owner, title: 'Restore wins', deletedAt: new Date()}});
    let release, ready;
    const readyPromise = new Promise(resolve => {ready=resolve;}), releasePromise = new Promise(resolve => {release=resolve;});
    const restoring = prisma.$transaction(async tx => {
      const current = store ? tx.storeCollection : tx.collection;
      await current.update({where: {id: restored}, data: {deletedAt: null}});
      ready(); await releasePromise;
    }, {timeout: 15000});
    restoring.catch(() => {});
    await Promise.race([readyPromise, restoring]);
    const deleting = collections.permanentlyDeleteCollection(restored, owner, store ? 'store' : 'design'); deleting.catch(() => {});
    try {
      const deadline = Date.now()+5000;
      for (;;) {
        const waiting = await prisma.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND (query LIKE '%content-review-source-lock%' OR query LIKE '%FROM "StoreCollection"%FOR UPDATE%')`;
        if (waiting.length) break;
        assert(Date.now()<deadline, 'Permanent deletion did not wait on the source row');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally {release();}
    await restoring;
    await assert.rejects(deleting, /must be deleted before permanent removal/);
    assert.equal((await delegate.findUniqueOrThrow({where: {id: restored}})).deletedAt, null);
    cases.push(store ? 'a real store-collection deletion lock waiter observes a committed restore and refuses permanent deletion' : 'a real design deletion lock waiter observes a committed restore and refuses permanent deletion');
  }
  // Characterization: a staged product upload succeeds but the guarded replacement is stale.
  // The only HTTP endpoint is an in-process loopback fixture; no real file or provider is used.
  markStage('content-review:staged-transfer-rejection');
  const rejectedReplacement = await make();
  await decide(rejectedReplacement.submission);
  await prisma.product.update({where: {id: rejectedReplacement.id}, data: {publicationStatus: 'DRAFT', isActive: false}});
  const readReplacementState = async () => ({
    product: await prisma.product.findUniqueOrThrow({where: {id: rejectedReplacement.id}}),
    media: await prisma.productMedia.findMany({where: {productId: rejectedReplacement.id}, orderBy: {orderIndex: 'asc'}}),
    history: await prisma.contentSubmission.findUniqueOrThrow({where: {id: rejectedReplacement.submission.id}}),
    oldFiles: await prisma.fileUpload.findMany({where: {id: {in: files.map(file => file.id)}}, orderBy: {id: 'asc'}}),
    oldDeletionIntents: await prisma.storageObjectDeletion.count({where: {s3Key: {in: files.map(file => file.s3Key)}}}),
  });
  const existing = await readReplacementState();
  const staged = stageFile({productAttachmentPendingAt: new Date()});
  let loopbackRequests = 0;
  const syntheticBytes = Buffer.from('synthetic product upload characterization');
  const server = require('node:http').createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || req.url !== '/stage' || !Buffer.concat(chunks).equals(syntheticBytes)) {
      res.writeHead(400); res.end(); return;
    }
    loopbackRequests++;
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({id: staged.id, url: staged.s3Url}));
  });
  await new Promise((resolve, reject) => {server.once('error', reject); server.listen(0, '127.0.0.1', resolve);});
  try {
    const stagedCatalog = new (require('../src/store/store.service').StoreService)(prisma, {}, {
      uploadFile: async (_input, actorId, fileType, options) => {
        assert.equal(actorId, owner);
        assert.equal(fileType, 'POST_IMAGE');
        assert.equal(options.productAttachmentPending, true);
        const result = await fetch(`http://127.0.0.1:${server.address().port}/stage`, {method: 'POST', body: syntheticBytes, redirect: 'error'});
        assert.equal(result.status, 200);
        const receipt = await result.json();
        assert.deepEqual(receipt, {id: staged.id, url: staged.s3Url});
        await prisma.fileUpload.create({data: staged});
        await recordStagedIntent(staged);
        return receipt;
      },
    }, {});
    stagedCatalog.contentIntegrity = service;
    await assert.rejects(stagedCatalog.uploadProductMedia(owner, rejectedReplacement.id,
      {originalname: 'synthetic.jpg', buffer: syntheticBytes}, false, 'FRONT', randomUUID()), /selected image changed/);
    assert.equal(loopbackRequests, 1);
    assert.deepEqual(await readReplacementState(), existing, 'Rejected replacement preserves original cover, slots, stock, review history and original uploads');
    assert.equal(await prisma.productMedia.count({where: {fileUploadId: staged.id}}), 0);
    assert.equal(await prisma.collectionMedia.count({where: {fileUploadId: staged.id}}), 0);
    const stagedRow = await prisma.fileUpload.findUnique({where: {id: staged.id}});
    const cleanupIntent = await prisma.storageObjectDeletion.count({where: {s3Key: staged.s3Key}});
    assert.equal((await prisma.presignedUpload.findUniqueOrThrow({where:{id:staged.id}})).processingRequestedAt,null);
    assert.equal(providerCalls, 0);
    assert.equal(stagedRow, null, 'Idle staged file metadata is removed only with durable cleanup intent');
    // No deletion-provider mock is invoked in this fixture. Durable intent is
    // therefore the only admissible evidence of recovery of the exact staged key.
    // Merely removing FileUpload metadata must not let orphaned bytes pass.
    assert.equal(cleanupIntent, 1,
      'Successful synthetic staged transfer followed by stale replacement must durably queue the exact staged key; original media/history unchanged');
    cases.push('stale replacement after successful synthetic staged transfer preserves original media/history and does not leave an untracked upload');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  // Recovery covers process death or an active image-processing lease without
  // classifying any unmarked upload or shared reference as abandoned.
  markStage('content-review:staged-cleanup-setup');
  const {deletePendingProductAttachment, deleteAbandonedProductAttachments} = require('../src/upload/file-deletion-query');
  const oldMarker = new Date(Date.now() - 2 * 60 * 60_000);
  const makeCleanupFile = stageFile;
  const busy = makeCleanupFile({productAttachmentPendingAt: oldMarker, processingLeaseToken: randomUUID(), processingLeaseUntil: new Date(Date.now()+60_000)});
  const crash = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  const unmarked = makeCleanupFile();
  const referenced = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  const fresh = makeCleanupFile({productAttachmentPendingAt: new Date()});
  const legacyUrl = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  await prisma.fileUpload.createMany({data:[busy,crash,unmarked,referenced,fresh,legacyUrl]});
  const legacyProduct = randomUUID();
  await prisma.product.create({data:{id:legacyProduct,brandId,name:'Legacy URL attachment fixture',price:1000,publicationStatus:'DRAFT',isActive:false,images:[legacyUrl.s3Url],thumbnail:legacyUrl.s3Url}});
  await prisma.fileVariant.create({data:{id:randomUUID(),fileUploadId:busy.id,variantKind:'CARD',format:'WEBP',assetVersion:1,width:100,height:100,sizeBytes:100,quality:95,s3Key:`${busy.s3Key}/card`,s3Url:`https://example.invalid/${busy.s3Key}/card`}});
  const referenceDesign = randomUUID();
  await prisma.collection.create({data:{id:referenceDesign,ownerId:owner,title:'Shared marked reference fixture'}});
  await prisma.collectionMedia.create({data:{id:randomUUID(),collectionId:referenceDesign,fileUploadId:referenced.id,viewSlot:'FRONT',orderIndex:0,mediaType:'POST_IMAGE'}});
  // Non-FK legacy representations must conservatively retain existing references.
  const legacyPost = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  const legacyFeatured = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  const legacySnapshot = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  await prisma.fileUpload.createMany({data:[legacyPost, legacyFeatured, legacySnapshot]});
  await prisma.post.create({data:{id:randomUUID(),userId:owner,imageIds:[legacyPost.id]}});
  await prisma.featuredItem.create({data:{id:randomUUID(),entityType:'PRODUCT',entityId:legacyProduct,brandId,startsAt:new Date(),expiresAt:new Date(Date.now()+60_000),featuredById:admin,displayImages:[legacyFeatured.s3Url]}});
  await prisma.contentSubmission.create({data:{id:randomUUID(),entityType:'PRODUCT',productId:legacyProduct,brandId,submittedById:owner,targetStatus:'PUBLISHED',contentSnapshot:{media:[{fileUploadId:legacySnapshot.id}]}}});
  const cutoff = new Date(Date.now() - 60 * 60_000);
  markStage('content-review:staged-cleanup-rollback');
  const sweep = () => prisma.$transaction(tx => deleteAbandonedProductAttachments(tx, cutoff, 100));
  assert.equal(await prisma.$transaction(tx=>deletePendingProductAttachment(tx,busy.id,owner)),0);
  assert.equal(await prisma.$transaction(tx=>deletePendingProductAttachment(tx,unmarked.id,owner)),0);
  assert.equal(await prisma.$transaction(tx=>deletePendingProductAttachment(tx,crash.id,admin)),0);
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:busy.s3Key}}),0);
  await prisma.$executeRawUnsafe(`ALTER TABLE "StorageObjectDeletion" ADD CONSTRAINT staged_cleanup_failure_fixture CHECK ("s3Key"<>'${crash.s3Key}')`);
  try {await assert.rejects(sweep());} finally {await prisma.$executeRawUnsafe('ALTER TABLE "StorageObjectDeletion" DROP CONSTRAINT staged_cleanup_failure_fixture');}
  assert((await prisma.fileUpload.findUniqueOrThrow({where:{id:crash.id}})).productAttachmentPendingAt);
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:crash.s3Key}}),0);
  // Real service admissions reject a staged ID on both sides of a concurrent cleanup.
  markStage('content-review:staged-reference-admission');
  const { PostsService } = require('../src/posts/posts.service');
  const posts = new PostsService(prisma);
  const reuse = makeCleanupFile({productAttachmentPendingAt:oldMarker});
  await prisma.fileUpload.create({data:reuse});
  const {assertCommittedProductAttachmentReferences} = require('../src/upload/product-attachment-reference');
  const {UserProfileService} = require('../src/users/user-profile.service');
  const profile = Object.assign(Object.create(UserProfileService.prototype),{prisma});
  const {ReviewsService} = require('../src/reviews/reviews.service');
  const reviews = Object.assign(Object.create(ReviewsService.prototype),{prisma});
  const {MessagingAttachmentService} = require('../src/messaging/messaging-attachment.service');
  const messaging = Object.assign(Object.create(MessagingAttachmentService.prototype),{prisma});
  const tryReuse = () => Promise.all([
    assert.rejects(profile.assertOwnedProfileMediaId(owner,reuse.id,'profileImageId'), /must reference a file you uploaded/),
    assert.rejects(reviews.validateMedia(owner,[reuse.id])),
    assert.rejects(messaging.resolveValidatedAttachments(owner,[reuse.id]), /attachments are invalid or not owned/),
    assert.rejects(posts.create(owner,{imageIds:[reuse.id]}), /not found or not owned/),
    assert.rejects(assertCommittedProductAttachmentReferences(prisma,[reuse.s3Url],owner), /Product media is not available/),
    assert.rejects(service.validateProductMediaInputs({actorUserId:owner,ownerUserId:owner,entries:[{fileUploadId:reuse.id,viewSlot:'FRONT'}],requireComplete:false}), /media files were not found/),
  ]);
  await tryReuse();
  await Promise.all([sweep(),tryReuse()]);
  await tryReuse();
  assert.equal(await prisma.fileUpload.findUnique({where:{id:reuse.id}}),null);
  assert.equal(await prisma.post.count({where:{imageIds:{has:reuse.id}}}),0);
  assert.equal(await prisma.productMedia.count({where:{fileUploadId:reuse.id}}),0);
  for(const retained of [legacyPost,legacyFeatured,legacySnapshot]) {
    assert(await prisma.fileUpload.findUnique({where:{id:retained.id}}));
    assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:retained.s3Key}}),0);
  }
  assert.equal(await prisma.fileUpload.findUnique({where:{id:crash.id}}),null);
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:crash.s3Key}}),1);
  for(const retained of [busy,unmarked,referenced,fresh,legacyUrl]) {assert(await prisma.fileUpload.findUnique({where:{id:retained.id}}));assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:retained.s3Key}}),0);}
  markStage('content-review:staged-cleanup-concurrency');
  await prisma.fileUpload.update({where:{id:busy.id},data:{processingLeaseUntil:null,processingLeaseToken:null}});
  await Promise.all([sweep(),sweep()]);
  assert.equal(await prisma.fileUpload.findUnique({where:{id:busy.id}}),null);
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:{in:[busy.s3Key,`${busy.s3Key}/card`]}}}),2);
  assert(await prisma.fileUpload.findUnique({where:{id:referenced.id}}));
  assert(await prisma.fileUpload.findUnique({where:{id:legacyUrl.id}}));
  // Attachment and cleanup serialize through the same FileUpload row. A sweep
  // cannot claim an in-flight attachment; once attached, the marker is gone.
  markStage('content-review:attachment-cleanup-lock');
  const attaching = makeCleanupFile({productAttachmentPendingAt: oldMarker});
  await prisma.fileUpload.create({data:attaching});
  await recordStagedIntent(attaching);
  const attachTarget = await make();
  await prisma.product.update({where:{id:attachTarget.id},data:{publicationStatus:'DRAFT',isActive:false}});
  let releaseAttachment, signalAttachment;
  const attachmentReady = new Promise(resolve=>{signalAttachment=resolve;});
  const attachmentRelease = new Promise(resolve=>{releaseAttachment=resolve;});
  const attachment = prisma.$transaction(async tx=>{
    const claimed = await tx.fileUpload.updateMany({where:{id:attaching.id,userId:owner,fileType:'POST_IMAGE',productAttachmentPendingAt:{not:null}},data:{productAttachmentPendingAt:null}});
    assert.equal(claimed.count,1);
    assert.equal((await tx.presignedUpload.updateMany({where:{id:attaching.id,userId:owner,status:'USED',processingRequestedAt:null,processingEnqueuedAt:null},data:{processingRequestedAt:new Date()}})).count,1);
    await tx.productMedia.create({data:{id:randomUUID(),productId:attachTarget.id,fileUploadId:attaching.id,brandId,createdById:owner,viewSlot:'DETAIL',orderIndex:4,reviewStatus:'APPROVED'}});
    await tx.product.update({where:{id:attachTarget.id},data:{images:[...files.map(f=>f.s3Url),attaching.s3Url]}});
    signalAttachment(); await attachmentRelease;
  },{timeout:15000});
  attachment.catch(()=>{});
  await Promise.race([attachmentReady,attachment]);
  try {await sweep();assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:attaching.s3Key}}),0);}
  finally {releaseAttachment();}
  await attachment;
  assert.equal((await prisma.fileUpload.findUniqueOrThrow({where:{id:attaching.id}})).productAttachmentPendingAt,null);
  await assertCommittedProductAttachmentReferences(prisma,[attaching.s3Url],owner);
  markStage('content-review:delegated-attachment');
  const delegate=randomUUID();
  await prisma.user.create({data:{id:delegate,username:delegate,email:`${delegate}@example.invalid`,type:'REGULAR',notificationSettings:DEFAULT_NOTIFICATION_SETTINGS}});
  const delegateFile=stageFile({userId:delegate,productAttachmentPendingAt:null});
  delegateFile.s3Key=`POST_IMAGE/${delegate}/product-attachment-staging/${delegateFile.id}/${randomUUID()}.jpg`;delegateFile.s3Url=`https://example.invalid/${delegateFile.s3Key}`;
  await prisma.fileUpload.create({data:delegateFile});
  await assertCommittedProductAttachmentReferences(prisma,[delegateFile.s3Url],[owner,delegate]);
  await assert.rejects(assertCommittedProductAttachmentReferences(prisma,[delegateFile.s3Url],[owner,admin]),/Product media is not available/);
  await prisma.fileUpload.update({where:{id:delegateFile.id},data:{productAttachmentPendingAt:new Date()}});
  await assert.rejects(assertCommittedProductAttachmentReferences(prisma,[delegateFile.s3Url],[owner,delegate]),/Product media is not available/);
  cases.push('committed direct image raw compatibility matches existing actor or brand-owner authorization; foreign or pending delegate media is denied');
  assert((await prisma.presignedUpload.findUniqueOrThrow({where:{id:attaching.id}})).processingRequestedAt instanceof Date);
  await sweep();
  assert.equal(await prisma.productMedia.count({where:{fileUploadId:attaching.id}}),1);
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:attaching.s3Key}}),0);

  markStage('content-review:expired-attachment');
  const expiredStage = makeCleanupFile({productAttachmentPendingAt:oldMarker});
  await prisma.fileUpload.create({data:expiredStage}); await sweep();
  assert.equal(await prisma.fileUpload.findUnique({where:{id:expiredStage.id}}),null);
  const cleanupWins = await make();
  await prisma.product.update({where:{id:cleanupWins.id},data:{publicationStatus:'DRAFT',isActive:false}});
  const originalCleanupWins = await prisma.product.findUniqueOrThrow({where:{id:cleanupWins.id}});
  storage.uploadFile = async () => ({id:expiredStage.id,url:expiredStage.s3Url});
  await assert.rejects(catalog.uploadProductMedia(owner,cleanupWins.id,{originalname:'fixture.jpg'},false,'DETAIL'),/new image is no longer available/);
  assert.deepEqual(await prisma.product.findUniqueOrThrow({where:{id:cleanupWins.id}}),originalCleanupWins);
  assert.equal(await prisma.productMedia.count({where:{productId:cleanupWins.id}}),4);
  cases.push('attachment marker lock protects an in-flight and committed attach; cleanup winner causes a safe explicit conflict with original product unchanged');
  cases.push('bounded staged-product recovery retains unmarked, fresh, shared and actively processed files; durable-intent failure rolls back, then exact original and variant keys queue once after idle');

  markStage('manifest:entry');
  cases.push(await require('./design-media-manifest-scenarios.cjs')({prisma,integrity:service,owner,admin,brandId,markStage}));
  markStage('content-review:complete');
  assert.equal(providerCalls, 0);
  return {cases, providerCalls};
  } catch (error) {
    const driver = error?.meta?.driverAdapterError?.cause;
    const candidates = [driver?.originalCode, driver?.code, error?.meta?.code, error?.cause?.code, error?.code];
    const sqlState = candidates.find(code => sqlStates.has(code)) ?? 'OTHER';
    const prismaCode = prismaCodes.has(error?.code) ? error.code : 'OTHER';
    console.log('CONTENT_REVIEW_FAILURE', JSON.stringify({stage, prismaCode, sqlState}));
    throw error;
  }
};
