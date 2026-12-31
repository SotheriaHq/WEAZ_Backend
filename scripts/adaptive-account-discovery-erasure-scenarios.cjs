'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AuthService } = require('../src/auth/auth.service');
const { FeedPreferencesService } = require('../src/users/feed-preferences.service');
const { marketAffinityAccountLockSql, marketAffinityLockSql, marketAffinityRefreshSql } = require('../src/market/intelligence/market-affinity.sql');

module.exports = async ({ prisma, record }) => {
  const [db] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_adaptive_test_[a-f0-9]{32}$/.test(db.name));
  const oldFetch = global.fetch;
  global.fetch = async () => assert.fail('Account erasure fixture must not access network');
  const auth = (client = prisma) => Object.assign(Object.create(AuthService.prototype), {
    prisma: client,
    passwordService: {
      verifyPassword: async (hash, plain) => hash === 'fixture-password-hash' && plain === 'fixture-password',
      hashPassword: async () => 'synthetic-disabled-password',
    },
  });
  const make = async (brand = false, projection = true, signalProductId = null) => {
    const id = randomUUID(), email = id + '@example.invalid';
    await prisma.user.create({ data: { id, username: 'erasure-' + id, email, password: 'fixture-password-hash', type: brand ? 'BRAND' : 'REGULAR' } });
    const brandId = brand ? randomUUID() : null;
    if (brandId) await prisma.brand.create({ data: { id: brandId, ownerId: id, name: 'Synthetic erasure brand' } });
    await prisma.userProfile.create({ data: { userId: id, firstName: 'Synthetic', lastName: 'Erasure', marketRegionalOptIn: true, marketAdultConfirmedAt: new Date(), marketPersonalization: true } });
    const now = new Date();
    if (projection) await prisma.userMarketAffinity.create({ data: { userId: id, sourceWindowStart: new Date(+now - 86400000), sourceWindowEnd: now, expiresAt: new Date(+now + 86400000) } });
    await prisma.userFeedSignal.create({ data: { userId: id, targetType: 'PRODUCT', targetId: signalProductId ?? randomUUID(), signalType: 'PRODUCT_VIEW' } });
    return { id, email, brandId };
  };
  const snapshot = async ({ id, brandId }) => ({
    user: await prisma.user.findUniqueOrThrow({ where: { id } }),
    profile: await prisma.userProfile.findUniqueOrThrow({ where: { userId: id } }),
    affinity: await prisma.userMarketAffinity.findUnique({ where: { userId: id } }),
    raw: await prisma.userFeedSignal.findMany({ where: { userId: id }, orderBy: { id: 'asc' } }),
    brand: brandId ? await prisma.brand.findUniqueOrThrow({ where: { id: brandId } }) : null,
  });
  const remove = (actor, service = auth()) => service.deleteOwnAccount(actor.id, actor.email, 'fixture-password');
  try {
    const foreign = await make(true);
    const untouched = await snapshot(foreign);
    for (const isBrand of [false, true]) {
      const actor = await make(isBrand);
      const before = await snapshot(actor);
      // A previously settled buyer order remains retained as commercial evidence.
      const historical = await prisma.order.create({ data: { id: randomUUID(), brandId: foreign.brandId, buyerId: actor.id, customerName: 'Synthetic retained order', items: [], totalAmount: 1, status: 'DELIVERED', paymentStatus: 'PAID', deliveredAt: new Date(Date.now() - 7 * 86400000) } });
      assert.equal((await remove(actor)).message, 'Your account has been deleted.');
      const after = await snapshot(actor);
      assert.equal(after.user.status, 'DEACTIVATED');
      assert.equal(after.user.passwordCredentialStatus, 'DISABLED');
      assert.equal(after.user.authVersion, before.user.authVersion + 1);
      assert.notEqual(after.user.email, before.user.email);
      assert.equal(after.profile.marketRegionalOptIn, false);
      assert.equal(after.profile.marketPersonalization, before.profile.marketPersonalization);
      assert.deepEqual(after.profile.marketAdultConfirmedAt, before.profile.marketAdultConfirmedAt);
      assert.equal(after.affinity, null);
      assert.deepEqual(after.raw, before.raw);
      assert.deepEqual(await prisma.order.findUniqueOrThrow({ where: { id: historical.id } }), historical);
      if (isBrand) assert.equal(after.brand.isStoreOpen, false);
      assert.deepEqual(await snapshot(foreign), untouched);
      record('PRIV01 actual disposable ' + (isBrand ? 'brand' : 'shopper') + ' deletion erases only own taste projection/region opt-in, preserves raw/settled order and unrelated account');
    }
    for (const isBrand of [false, true]) {
      const blocked = await make(isBrand);
      const pending = await prisma.order.create({ data: { id: randomUUID(), brandId: isBrand ? blocked.brandId : foreign.brandId, buyerId: isBrand ? foreign.id : blocked.id, customerName: 'Synthetic open order', items: [], totalAmount: 1, status: 'PENDING', paymentStatus: 'PAID' } });
      const blockedBefore = await snapshot(blocked);
      await assert.rejects(remove(blocked), error => error.getStatus?.() === 409 && error.getResponse?.().code === 'ACCOUNT_DELETION_BLOCKED');
      assert.deepEqual(await snapshot(blocked), blockedBefore);
      assert.deepEqual(await prisma.order.findUniqueOrThrow({ where: { id: pending.id } }), pending);
      record('PRIV01 actual open paid order blocks ' + (isBrand ? 'brand' : 'shopper') + ' deletion and preserves taste/opt-in/account/raw evidence');
    }

    const rollback = await make(true);
    const rollbackBefore = await snapshot(rollback);
    let writesObserved = false;
    const wrapped = new Proxy(prisma, { get(source, name) {
      if (name === '$transaction') return (callback, opts) => source.$transaction(tx => callback(new Proxy(tx, { get(transaction, field) {
        if (field === 'user') return new Proxy(transaction.user, { get(model, method) {
          if (method === 'update') return async args => {
            assert.equal(args.where.id, rollback.id);
            assert.equal((await transaction.userProfile.findUniqueOrThrow({ where: { userId: rollback.id } })).marketRegionalOptIn, false);
            assert.equal(await transaction.userMarketAffinity.findUnique({ where: { userId: rollback.id } }), null);
            writesObserved = true;
            throw new Error('fixture forced final account write failure');
          };
          const value = Reflect.get(model, method); return typeof value === 'function' ? value.bind(model) : value;
        } });
        const value = Reflect.get(transaction, field); return typeof value === 'function' ? value.bind(transaction) : value;
      } })), opts);
      const value = Reflect.get(source, name); return typeof value === 'function' ? value.bind(source) : value;
    }});
    await assert.rejects(remove(rollback, auth(wrapped)), /fixture forced final account write failure/);
    assert.equal(writesObserved, true);
    assert.deepEqual(await snapshot(rollback), rollbackBefore);
    assert.deepEqual(await snapshot(foreign), untouched);
    record('PRIV01 actual transaction rollback after privacy writes retains same taste/opt-in/account/raw and unrelated account');

    const product = await prisma.product.create({ data: { id: randomUUID(), brandId: foreign.brandId, name: 'Synthetic eligible affinity product', price: 1 } });
    const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
    const backendPid = async tx => (await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid;
    const waitBlocked = async (waiter, owner) => {
      const deadline = Date.now() + 1200;
      do {
        const [row] = await prisma.$queryRaw`SELECT pg_blocking_pids(${waiter}::integer) AS blockers`;
        if (row.blockers.includes(owner)) return;
        await new Promise(done => setTimeout(done, 10));
      } while (Date.now() < deadline);
      assert.fail('Expected precise lock blocker before worker timeout');
    };
    await require('./priv01-order-case-deletion-scenarios.cjs')({ prisma, record, make, snapshot, remove, auth, deferred, backendPid, waitBlocked });
    for (const workerFirst of [true, false]) {
      const actor = await make(false, false, product.id);
      assert.equal(await prisma.userMarketAffinity.findUnique({ where: { userId: actor.id } }), null);
      const before = await snapshot(actor);
      const workerStarted = deferred(), deletionStarted = deferred(), ownerReady = deferred(), releaseOwner = deferred();
      let workerTask, deletionTask;
      const worker = () => {
        workerTask = prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT set_config('lock_timeout','2000',true)`;
          workerStarted.resolve(await backendPid(tx));
          await tx.$queryRaw(marketAffinityAccountLockSql([actor.id]));
          await tx.$queryRaw(marketAffinityLockSql([actor.id]));
          if (workerFirst) { ownerReady.resolve(); await releaseOwner.promise; }
          return (await tx.$queryRaw(marketAffinityRefreshSql([actor.id])))[0];
        }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 10000 });
        workerTask.catch(() => {});
      };
      const deletion = () => {
        const wrapped = new Proxy(prisma, { get(source, name) {
          if (name === '$transaction') return (callback, opts) => source.$transaction(async tx => {
            deletionStarted.resolve(await backendPid(tx));
            return callback(new Proxy(tx, { get(transaction, field) {
              if (field === 'userProfile') return new Proxy(transaction.userProfile, { get(model, method) {
                if (method === 'updateMany') return async args => {
                  const result = await model.updateMany(args);
                  if (!workerFirst) { ownerReady.resolve(); await releaseOwner.promise; }
                  return result;
                };
                const value = Reflect.get(model, method); return typeof value === 'function' ? value.bind(model) : value;
              } });
              const value = Reflect.get(transaction, field); return typeof value === 'function' ? value.bind(transaction) : value;
            } }));
          }, opts);
          const value = Reflect.get(source, name); return typeof value === 'function' ? value.bind(source) : value;
        } });
        deletionTask = remove(actor, auth(wrapped));
        deletionTask.catch(() => {});
      };
      let raceFailure;
      try {
        if (workerFirst) {
          worker();
          await Promise.race([ownerReady.promise, workerTask.then(() => { throw Error('worker did not hold lock'); })]);
          deletion();
          await Promise.race([deletionStarted.promise, deletionTask.then(() => { throw Error('deletion did not enter transaction'); })]);
          await waitBlocked(await deletionStarted.promise, await workerStarted.promise);
        } else {
          deletion();
          await Promise.race([ownerReady.promise, deletionTask.then(() => { throw Error('deletion did not hold lock'); })]);
          worker();
          await Promise.race([workerStarted.promise, workerTask.then(() => { throw Error('worker did not enter transaction'); })]);
          await waitBlocked(await workerStarted.promise, await deletionStarted.promise);
        }
      } catch (error) { raceFailure = error; }
      finally { releaseOwner.resolve(); }
      if (raceFailure) { await Promise.allSettled([workerTask, deletionTask].filter(Boolean)); throw raceFailure; }
      const [counts, result] = await Promise.all([workerTask, deletionTask]);
      assert.equal(counts.written, workerFirst ? 1 : 0);
      assert.equal(result.message, 'Your account has been deleted.');
      const after = await snapshot(actor);
      assert.equal(after.user.status, 'DEACTIVATED');
      assert.equal(after.profile.marketRegionalOptIn, false);
      assert.equal(after.affinity, null);
      assert.deepEqual(after.raw, before.raw);
      assert.deepEqual(await snapshot(foreign), untouched);
      record('PRIV01 actual missing-affinity lock race ' + (workerFirst ? 'worker first' : 'deletion first') + ' exact blocker observed; both commit, no stale taste row');
    }

    const envKeys = ['MARKET_PERSONAL_V1','MARKET_REGIONAL_V1','MARKET_RAW_SIGNAL_RETENTION_HOURS'];
    const oldEnv = Object.fromEntries(envKeys.map(key => [key,process.env[key]]));
    Object.assign(process.env, { MARKET_PERSONAL_V1:'true', MARKET_REGIONAL_V1:'true', MARKET_RAW_SIGNAL_RETENTION_HOURS:'720' });
    try {
      for (const preferenceFirst of [true,false]) {
        const actor = await make();
        await prisma.userProfile.update({ where:{userId:actor.id}, data:{ state:'Lagos', marketRegionalOptIn:false } });
        const before = await snapshot(actor);
        const prefStarted = deferred(), deleteStarted = deferred(), ownerReady = deferred(), releaseOwner = deferred();
        let prefTask, deleteTask, prefWrites=0;
        const instrument = (isPreference) => new Proxy(prisma, { get(source,name) {
          if (name === '$transaction') return (callback, opts) => source.$transaction(async tx => {
            (isPreference ? prefStarted : deleteStarted).resolve(await backendPid(tx));
            return callback(new Proxy(tx,{get(transaction,field) {
              if (field==='userProfile') return new Proxy(transaction.userProfile,{get(model,method) {
                if (method === (isPreference ? 'update' : 'updateMany')) return async args => {
                  const result = await model[method](args);
                  if (isPreference) prefWrites++;
                  if (isPreference === preferenceFirst) { ownerReady.resolve(); await releaseOwner.promise; }
                  return result;
                };
                const value=Reflect.get(model,method);return typeof value==='function'?value.bind(model):value;
              }});
              const value=Reflect.get(transaction,field);return typeof value==='function'?value.bind(transaction):value;
            }}));
          },opts);
          const value=Reflect.get(source,name);return typeof value==='function'?value.bind(source):value;
        }});
        const preference=()=>{prefTask=new FeedPreferencesService(instrument(true)).updateMarketPreferences(actor.id,{regionalOptIn:true});prefTask.catch(()=>{});};
        const deletion=()=>{deleteTask=remove(actor,auth(instrument(false)));deleteTask.catch(()=>{});};
        let failure;
        try {
          if(preferenceFirst){
            preference();
            await Promise.race([ownerReady.promise,prefTask.then(()=>{throw Error('preference did not hold account');})]);
            deletion();
            await Promise.race([deleteStarted.promise,deleteTask.then(()=>{throw Error('deletion transaction absent');})]);
            await waitBlocked(await deleteStarted.promise,await prefStarted.promise);
          }else{
            deletion();
            await Promise.race([ownerReady.promise,deleteTask.then(()=>{throw Error('deletion did not hold account');})]);
            preference();
            await Promise.race([prefStarted.promise,prefTask.then(()=>{throw Error('preference transaction absent');})]);
            await waitBlocked(await prefStarted.promise,await deleteStarted.promise);
          }
        } catch (error) { failure=error; }
        finally { releaseOwner.resolve(); }
        const outcomes=await Promise.allSettled([prefTask,deleteTask].filter(Boolean));
        if(failure)throw failure;
        const [p,d]=outcomes;
        assert.equal(d.status,'fulfilled');
        assert.equal(d.value.message,'Your account has been deleted.');
        if(preferenceFirst){assert.equal(p.status,'fulfilled');assert.equal(p.value.regionalOptIn,true);assert.equal(prefWrites,1);}
        else {assert.equal(p.status,'rejected');assert.equal(p.reason.getStatus?.(),401);assert.equal(prefWrites,0);}
        const after=await snapshot(actor);
        assert.equal(after.user.status,'DEACTIVATED');
        assert.equal(after.profile.marketRegionalOptIn,false);
        assert.equal(after.affinity,null);
        assert.deepEqual(after.raw,before.raw);
        assert.deepEqual(await snapshot(foreign),untouched);
        record('PRIV01 actual '+(preferenceFirst?'preference first':'deletion first')+' lock race exact blocker; inactive account cannot re-enable erased regional opt-in');
      }
    } finally {
      for(const key of envKeys) if(oldEnv[key]===undefined)delete process.env[key];else process.env[key]=oldEnv[key];
    }
  } finally { global.fetch = oldFetch; }
};
