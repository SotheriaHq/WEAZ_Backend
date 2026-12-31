'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { StoreService } = require('../src/store/store.service');
const { MessagingService } = require('../src/messaging/messaging.service');

module.exports = async ({prisma,paid,sync,escrow,buyer,foreignOwnerId,posts}) => {
  const [db] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_refund_integrity_[a-f0-9]{32}$/.test(db.name));
  const oldFetch = global.fetch;
  let providerCalls = 0;
  global.fetch = async()=>{providerCalls++;assert.fail('No provider call in standard confirmation fixture');};
  try {
    const ownerId=randomUUID(),brandId=randomUUID(),productId=randomUUID();
    await prisma.user.create({data:{id:ownerId,username:'confirm-'+ownerId,email:ownerId+'@example.invalid',type:'BRAND',status:'ACTIVE'}});
    await prisma.brand.create({data:{id:brandId,ownerId,name:'Synthetic immediate confirmation brand'}});
    await prisma.product.create({data:{id:productId,brandId,name:'Synthetic confirmation product',price:100}});
    const fixture = prospectiveConfirmation=>paid({brandId,amount:100,status:'SHIPPED',productId,prospectiveConfirmation});
    const storeFor = db=>Object.assign(Object.create(StoreService.prototype),{
      prisma:db, standardOrderFinanceSyncService:sync, standardOrderEscrowService:escrow,
      // Isolate the real receipt-confirmation transaction and ledger from postcommit read projections.
      getMyOrder:async()=>({}),
    });
    const store=storeFor(prisma);
    const holdFor=id=>prisma.escrowHold.findUniqueOrThrow({where:{orderId:id}});
    const snapshotFor=id=>prisma.settlementSnapshot.findFirstOrThrow({where:{orderId:id}});
    const releases=id=>prisma.ledgerTransaction.count({where:{idempotencyKey:'ledger:order:'+id+':final_release'}});
    const noRelease=async f=>{
      assert.equal((await holdFor(f.order.id)).secondReleasedAt,null);
      assert.equal(await releases(f.order.id),0);
      assert.equal(posts(f.reference),0);
    };
    const newOrder=await fixture(true), id=newOrder.order.id;
    const snapshot=await snapshotFor(id), initial=await holdFor(id);
    assert.equal(snapshot.buyerConfirmationImmediate,true,'actual capture marker must propagate via finance sync');
    assert.equal(snapshot.settlementDelayHours,48,'existing timeout/dispute schedule is retained');
    assert(initial.secondReleaseAmount.gt(0)); await noRelease(newOrder);
    await assert.rejects(store.confirmOrderDelivery(foreignOwnerId,id),/Order not found/);
    assert.equal((await prisma.order.findUniqueOrThrow({where:{id}})).buyerConfirmedDeliveryAt,null);await noRelease(newOrder);
    // Real simultaneous buyer requests share capture/order/dispute locks, one CAS and one ledger.
    const results=await Promise.allSettled([store.confirmOrderDelivery(buyer,id),store.confirmOrderDelivery(buyer,id)]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.filter(r=>r.status==='rejected').length,1);
    const finished=await holdFor(id), confirmed=await prisma.order.findUniqueOrThrow({where:{id}});
    assert.equal(confirmed.status,'DELIVERED');assert(confirmed.buyerConfirmedDeliveryAt);
    assert.equal(finished.status,'RELEASED');assert(finished.secondReleasedAt);
    assert.equal(finished.secondReleaseCondition,'BUYER_DELIVERY_CONFIRMED');
    assert(finished.secondReleaseEligibleAt.getTime()-confirmed.buyerConfirmedDeliveryAt.getTime()<5000);
    assert.equal(finished.secondReleaseAmount.toString(),initial.secondReleaseAmount.toString());
    assert.equal(finished.secondReleaseNetAmount.toString(),initial.secondReleaseNetAmount.toString());
    assert.equal(await releases(id),1);
    await assert.rejects(store.confirmOrderDelivery(buyer,id),/already been confirmed/);
    assert.equal(await releases(id),1);assert.equal(posts(newOrder.reference),0);
    // Existing, absent/zero-delay legacy snapshots must not acquire immediate authority.
    for(const delay of [48,0,null]){
      const old=await fixture(false), oldId=old.order.id;
      const oldSnapshot=await snapshotFor(oldId);
      assert.equal(oldSnapshot.buyerConfirmationImmediate,false);
      if(delay===null)await prisma.settlementSnapshot.delete({where:{id:oldSnapshot.id}});
      else if(delay===0)await prisma.settlementSnapshot.update({where:{id:oldSnapshot.id},data:{settlementDelayHours:0}});
      await store.confirmOrderDelivery(buyer,oldId);
      const recorded=await holdFor(oldId);await noRelease(old);
      assert.equal(recorded.secondReleaseCondition,'BUYER_DELIVERY_CONFIRMED');
      const received=await prisma.order.findUniqueOrThrow({where:{id:oldId}});
      const expectedMs=(delay===null?48:delay)*3600000;
      assert(Math.abs(recorded.secondReleaseEligibleAt.getTime()-received.buyerConfirmedDeliveryAt.getTime()-expectedMs)<5000);
    }
    const unpaid=await fixture(true);
    await prisma.order.update({where:{id:unpaid.order.id},data:{paymentStatus:'PENDING'}});
    await assert.rejects(store.confirmOrderDelivery(buyer,unpaid.order.id),/Only paid orders/);
    await noRelease(unpaid);
    for(const status of ['FROZEN','REFUND_PENDING']){
      const blocked=await fixture(true);
      if(status==='FROZEN')await prisma.$transaction(tx=>escrow.freezeHold(tx,blocked.order.id,foreignOwnerId,'Synthetic review'));
      else await prisma.escrowHold.update({where:{orderId:blocked.order.id},data:{status}});
      await store.confirmOrderDelivery(buyer,blocked.order.id);
      assert.equal((await holdFor(blocked.order.id)).status,status);await noRelease(blocked);
    }
    const providerDispute=await fixture(true);
    await prisma.paymentAttempt.update({where:{id:providerDispute.capture.id},data:{responseSnapshot:{hasActivePaystackDispute:true}}});
    await store.confirmOrderDelivery(buyer,providerDispute.order.id);await noRelease(providerDispute);
    const providerDeferred=await holdFor(providerDispute.order.id);
    assert.equal(providerDeferred.secondReleaseCondition,'BUYER_DELIVERY_CONFIRMED');
    assert(providerDeferred.secondReleaseEligibleAt>new Date(Date.now()+47*3600000),'blocked immediate release retains existing saved schedule');

    // Real report transaction takes the same lock order before explicit buyer receipt.
    // Hold the report transaction after its dispute create, require actual PG blocking.
    const disputed=await fixture(true), disputedId=disputed.order.id;
    let reportPid,confirmPid,signal,releaseSignal;
    const reportCreated=new Promise(resolve=>{signal=resolve;});
    const releaseReport=new Promise(resolve=>{releaseSignal=resolve;});
    const reporterDb={order:prisma.order,$transaction:work=>prisma.$transaction(async tx=>{
      [{pid:reportPid}]=await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      const proxy=new Proxy(tx,{get(target,key){
        if(key==='dispute')return new Proxy(target.dispute,{get(delegate,method){
          if(method==='create')return async args=>{const row=await delegate.create(args);signal();await releaseReport;return row;};
          const v=Reflect.get(delegate,method);return typeof v==='function'?v.bind(delegate):v;
        }});
        const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;
      }});
      return work(proxy);
    },{timeout:30000})};
    const reporter=Object.assign(Object.create(MessagingService.prototype),{
      prisma:reporterDb,policy:{resolveThreadStatusForOrder:()=> 'OPEN'},logger:{warn:()=>undefined},
      sideEffects:{dispatchMessageOutboxForMessage:async()=>undefined,emitMessageCreated:()=>undefined,emitThreadInvalidation:()=>undefined},
      markDeliveredToConnectedRecipients:async()=>undefined,
    });
    const report=reporter.openOrderDisputeForBuyer(buyer,disputedId,{deliveryProblem:'NON_DELIVERY',description:'Synthetic explicit confirmation race'});
    report.catch(()=>{});
    await Promise.race([reportCreated,report.then(()=>assert.fail('report completed before lock observation'))]);
    const confirmDb={order:prisma.order,$transaction:work=>prisma.$transaction(async tx=>{
      [{pid:confirmPid}]=await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      return work(tx);
    },{timeout:30000})};
    const confirmation=storeFor(confirmDb).confirmOrderDelivery(buyer,disputedId);
    confirmation.catch(()=>{});
    let blocked=false;
    try {
      for(let i=0;i<100&&!blocked;i++){
        if(confirmPid){const [row]=await prisma.$queryRaw`SELECT ${reportPid}::int = ANY(pg_blocking_pids(${confirmPid}::int)) AS blocked`;blocked=row.blocked;}
        if(!blocked)await new Promise(resolve=>setTimeout(resolve,40));
      }
    } finally {releaseSignal();await Promise.allSettled([report,confirmation]);}
    assert.equal(blocked,true,'receipt confirmation must wait on existing report lock');
    await report;await confirmation;
    assert.equal(await prisma.dispute.count({where:{targetId:disputedId,status:'OPEN'}}),1);
    await noRelease(disputed);
    // A newly opted-in order not expressly confirmed still uses the existing timeout delay.
    const timeout=await fixture(true);
    await prisma.order.update({where:{id:timeout.order.id},data:{status:'DELIVERED',deliveredAt:new Date(Date.now()-8*24*3600000)}});
    await escrow.autoConfirmDeliveredOrders();
    const timed=await holdFor(timeout.order.id);await noRelease(timeout);
    assert.equal(timed.secondReleaseCondition,'BUYER_TIMEOUT');
    assert(timed.secondReleaseEligibleAt>new Date(Date.now()+47*3600000));
    // Disposable clock-state fixture: mature only this existing deferred eligibility,
    // then clear the recorded provider dispute (no transport). Real scheduler must
    // release exactly once; while the dispute is open, even mature funds remain held.
    await prisma.escrowHold.update({where:{orderId:providerDispute.order.id},data:{secondReleaseEligibleAt:new Date(Date.now()-1000)}});
    await escrow.releaseEligibleFinalPortions();await noRelease(providerDispute);
    await prisma.paymentAttempt.update({where:{id:providerDispute.capture.id},data:{responseSnapshot:{}}});
    await escrow.releaseEligibleFinalPortions();
    const recovered=await holdFor(providerDispute.order.id);
    assert.equal(recovered.status,'RELEASED');assert(recovered.secondReleasedAt);
    assert.equal(await releases(providerDispute.order.id),1);
    await escrow.releaseEligibleFinalPortions();assert.equal(await releases(providerDispute.order.id),1);
    assert.equal(posts(providerDispute.reference),0);
    assert.equal(providerCalls,0);
    return 'STANDARD_EXPLICIT_CONFIRMATION_PROSPECTIVE: new server-owned immutable snapshot actual immediate one release/ledger, duplicate and foreign/unpaid denied; historical 48h/zero/missing delayed eligibility preserved; frozen/refund/provider and active report PG blocking deny immediate release; mature blocked provider hold stays held, clearing it permits exactly one real scheduled ledger release; automatic confirmation retains timeout delay; zero provider operations';
  } finally {global.fetch=oldFetch;}
};
