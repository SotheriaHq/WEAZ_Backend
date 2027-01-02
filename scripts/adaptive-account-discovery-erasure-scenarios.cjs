'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AuthService } = require('../src/auth/auth.service');
const { AdminDisputesService } = require('../src/admin/disputes/admin-disputes.service');
const { MessagingService } = require('../src/messaging/messaging.service');
const { findAccountDeletionBlockers } = require('../src/auth/access/account-deletion-blockers');
const { isSecurityTransactionConflict } = require('../src/auth/access/security-transaction-error');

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
    // Exact current production blocker and order-dispute writers on the
    // parent-created migrated disposable database. No provider or live account.
    const adminId = randomUUID();
    await prisma.user.create({data:{id:adminId,username:'dispute-admin-'+adminId,email:adminId+'@example.invalid',role:'Admin'}});
    const req={headers:{},socket:{}};
    const older=()=>new Date(Date.now()-8*86400000);
    const oldOrder=async(buyer,seller,id=randomUUID())=>prisma.order.create({data:{
      id,buyerId:buyer.id,brandId:seller.brandId,customerName:'Synthetic old delivery',items:[],totalAmount:1,
      status:'DELIVERED',paymentStatus:'PAID',deliveredAt:older(),createdAt:older()
    }});
    const support=(client=prisma)=>new AdminDisputesService(client);
    const openAdmin=(service,order,reporter)=>service.create({type:'ORDER',reporterId:reporter.id,
      targetType:' order ',targetId:order.id,description:'Synthetic active dispute'},adminId,req);
    const addStored=async(order,reporter,status,targetType='ORDER')=>prisma.dispute.create({data:{
      id:randomUUID(),type:'ORDER',reporterId:reporter.id,targetType,targetId:order.id,
      description:'Disposable scope fixture',status,
    }});
    const disputeBlocker=async actor=>(await findAccountDeletionBlockers(prisma,{userId:actor.id,brandId:actor.brandId})).find(x=>x.code==='OPEN_DISPUTES');
    const checkPair=async()=>{
      const buyer=await make(),seller=await make(true),unrelated=await make(),otherSeller=await make(true);
      const prefix=randomUUID().slice(0,8),a=await oldOrder(buyer,seller,prefix+randomUUID().slice(8)),
        b=await oldOrder(buyer,seller,prefix+randomUUID().slice(8));
      const c=await oldOrder(buyer,seller),d=await oldOrder(buyer,seller),closed=await oldOrder(buyer,seller),
        nonOrder=await oldOrder(buyer,seller),foreignOrder=await oldOrder(unrelated,otherSeller);
      const pa=await prisma.product.create({data:{id:randomUUID(),brandId:seller.brandId,name:'Synthetic disputed product',price:1}});
      const addSizing=async(order,storedBuyer,status)=>{const item=await prisma.orderItem.create({data:{
        orderId:order.id,productId:pa.id,brandId:seller.brandId,buyerId:buyer.id,unitPrice:1,totalPrice:1
      }});return prisma.sizingDispute.create({data:{orderItemId:item.id,brandId:seller.brandId,buyerId:storedBuyer.id,status}})};
      await addSizing(a,buyer,'OPEN');await addSizing(b,unrelated,'IN_PROGRESS');
      await addStored(a,buyer,'OPEN');await addStored(b,buyer,'ASSIGNED');await addStored(c,buyer,'IN_PROGRESS',' order ');
      await addStored(d,buyer,'REOPENED');await addStored(closed,buyer,'RESOLVED');await addStored(closed,buyer,'CLOSED');
      await addStored(nonOrder,buyer,'OPEN','PRODUCT');
      await addStored(foreignOrder,unrelated,'OPEN');
      for(let n=0;n<80;n++)await prisma.dispute.create({data:{id:randomUUID(),type:'ORDER',reporterId:unrelated.id,
        targetType:'ORDER',targetId:randomUUID(),status:'OPEN',description:'Unrelated synthetic historical target'}});
      for(const actor of [buyer,seller]){
        const blocker=await disputeBlocker(actor);
        assert.equal(blocker.count,4);
        assert.ok(blocker.message.includes('#'+prefix.toUpperCase()));
        const before=await snapshot(actor);
        await assert.rejects(remove(actor),e=>e.getStatus?.()===409&&e.getResponse?.().blockers?.some(x=>x.code==='OPEN_DISPUTES'&&x.count===4));
        assert.deepEqual(await snapshot(actor),before);
      }
      const unrelatedBlocker=await disputeBlocker(unrelated);assert.equal(unrelatedBlocker.count,1);
      assert.ok(unrelatedBlocker.message.includes('#'+foreignOrder.id.slice(0,8).toUpperCase()));
      assert.ok(!unrelatedBlocker.message.includes('#'+prefix.toUpperCase()));
      const isolated=await make(),isolatedSeller=await make(true);
      const inactive=await oldOrder(isolated,isolatedSeller);
      await addStored(inactive,isolated,'RESOLVED');await addStored(inactive,isolated,'CLOSED');
      assert.equal(await disputeBlocker(isolated),undefined);
      record('PRIV01 active old standard sizing/admin ORDER disputes block only canonical buyer/owner; all active statuses, exact full-ID count, same-prefix distinct, normalized target, resolved/non-order/foreign exclusions, inconsistent stored sizing actor and 80 unrelated targets');
    };
    await checkPair();

    // Pause inside the real writer or deletion transaction and observe the
    // competing PostgreSQL transaction's exact blocking PID.
    for(const kind of ['shopper-create','admin-create','admin-reopen'])for(const disputeFirst of [true,false])for(const serializable of [false,true]){
      const buyer=await make(),seller=await make(true),order=await oldOrder(buyer,seller);
      const historical=kind==='admin-reopen'?await addStored(order,buyer,'RESOLVED'):null;
      if(historical)await prisma.dispute.update({where:{id:historical.id},data:{assignedToId:adminId}});
      const buyerBefore=await snapshot(buyer);
      const writerStarted=deferred(),deleteStarted=deferred(),ownerReady=deferred(),releaseOwner=deferred();
      let writerTask,deleteTask;
      const instrument=(isWriter)=>new Proxy(prisma,{get(source,name){
        if(name==='$transaction')return(callback,opts)=>source.$transaction(async tx=>{
          (isWriter?writerStarted:deleteStarted).resolve(await backendPid(tx));
          return callback(new Proxy(tx,{get(transaction,field){
            const wanted=isWriter?'dispute':'userProfile';
            const methodName=isWriter?(historical?'update':'create'):'updateMany';
            if(field===wanted)return new Proxy(transaction[field],{get(model,method){
              if(method===methodName)return async args=>{
                const result=await model[method](args);
                if(isWriter===disputeFirst){ownerReady.resolve();await releaseOwner.promise;}
                return result;
              };
              const value=Reflect.get(model,method);return typeof value==='function'?value.bind(model):value;
            }});
            const value=Reflect.get(transaction,field);return typeof value==='function'?value.bind(transaction):value;
          }}));
        },isWriter?opts:{...opts,isolationLevel:serializable?'Serializable':'ReadCommitted'});
        const value=Reflect.get(source,name);return typeof value==='function'?value.bind(source):value;
      }});
      const writer=()=>{
        const client=instrument(true);
        if(kind==='shopper-create'){
          const service=Object.assign(Object.create(MessagingService.prototype),{prisma:client,
            policy:{resolveThreadStatusForOrder:()=> 'OPEN'},createActionMessageForContext:async()=>({id:'synthetic-no-send'}),
          });
          writerTask=service.openStandardOrderDispute(buyer.id,{
            orderId:order.id,status:order.status,brandId:seller.brandId,buyerId:buyer.id,brandOwnerUserId:seller.id
          },'Synthetic old order dispute','BUYER','BUYER');
        }else if(historical)writerTask=support(client).reopen(historical.id,'Synthetic re-open',adminId,'Admin',req);
        else writerTask=openAdmin(support(client),order,buyer);
        writerTask.catch(()=>{});
      };
      const deletion=()=>{deleteTask=remove(buyer,auth(instrument(false)));deleteTask.catch(()=>{})};
      let failure;
      try{
        if(disputeFirst){writer();await Promise.race([ownerReady.promise,writerTask.then(()=>{throw Error('writer failed to hold account lock')})]);
          deletion();await Promise.race([deleteStarted.promise,deleteTask.then(()=>{throw Error('deletion did not enter')})]);
          await waitBlocked(await deleteStarted.promise,await writerStarted.promise);
        }else{deletion();await Promise.race([ownerReady.promise,deleteTask.then(()=>{throw Error('deletion failed to hold account lock')})]);
          writer();await Promise.race([writerStarted.promise,writerTask.then(()=>{throw Error('writer did not enter')})]);
          await waitBlocked(await writerStarted.promise,await deleteStarted.promise);
        }
      }catch(error){failure=error}finally{releaseOwner.resolve()}
      const [wr,del]=await Promise.allSettled([writerTask,deleteTask]);
      if(failure)throw failure;
      if(disputeFirst){
        assert.equal(wr.status,'fulfilled');assert.equal(del.status,'rejected');
        if(serializable)assert.ok(isSecurityTransactionConflict(del.reason)||del.reason.getResponse?.().code==='SECURITY_TRANSACTION_CONFLICT'||del.reason.getResponse?.().code==='ACCOUNT_DELETION_BLOCKED',
          'serializable deletion must fail closed on version conflict or explicit blocker');
        if(serializable)assert.ok(![del.reason,del.reason.meta,del.reason.cause,del.reason.meta?.driverAdapterError?.cause].some(x=>x?.code==='40P01'||x?.originalCode==='40P01'),'no explicit deadlock SQLSTATE');
        else assert.equal(del.reason.getResponse?.().code,'ACCOUNT_DELETION_BLOCKED');
        assert.deepEqual(await snapshot(buyer),buyerBefore);
        assert.equal((await disputeBlocker(buyer)).count,1);
        await assert.rejects(remove(buyer),e=>e.getResponse?.().code==='ACCOUNT_DELETION_BLOCKED');
      }else{
        assert.equal(del.status,'fulfilled');
        assert.equal((await snapshot(buyer)).user.status,'DEACTIVATED');
        if(kind==='shopper-create'){
          assert.equal(wr.status,'rejected');assert.equal(wr.reason.getStatus?.(),403);
          assert.equal(await prisma.dispute.count({where:{targetId:order.id}}),0);
          // An independently authorized active counterparty must still be able
          // to raise support on retained records; do not resurrect the deleted actor.
          const remaining=Object.assign(Object.create(MessagingService.prototype),{prisma,
            policy:{resolveThreadStatusForOrder:()=> 'OPEN'},createActionMessageForContext:async()=>({id:'synthetic-no-send'}),
          });
          const opened=await remaining.openStandardOrderDispute(seller.id,{
            orderId:order.id,status:order.status,brandId:seller.brandId,buyerId:buyer.id,brandOwnerUserId:seller.id
          },'Synthetic active counterparty dispute','BRAND_OWNER','BRAND');
          assert.equal(opened.statusCode,201);
        }else assert.equal(wr.status,'fulfilled');
        assert.equal((await snapshot(buyer)).user.status,'DEACTIVATED');
        assert.equal((await disputeBlocker(seller)).count,1);
      }
      assert.equal(await prisma.dispute.count({where:{targetId:order.id,status:{in:['OPEN','ASSIGNED','IN_PROGRESS','REOPENED']}}}),1);
      assert.deepEqual(await prisma.order.findUniqueOrThrow({where:{id:order.id}}),order);
      record('PRIV01 real PG '+kind+' '+(serializable?'Serializable':'ReadCommitted')+' '+(disputeFirst?'dispute-first blocks deletion':'deletion-first preserves legitimate independent support, denies stale shopper')+' exact blocking PID; no partial order mutation');
    }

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
