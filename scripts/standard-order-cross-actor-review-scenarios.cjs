'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {OrderService}=require('../src/order/order.service');
const {MessagingService}=require('../src/messaging/messaging.service');
const {StoreService}=require('../src/store/store.service');
const {ReviewEligibilityService}=require('../src/reviews/review-eligibility.service');
const {ReviewsService}=require('../src/reviews/reviews.service');
const {REVIEW_FEATURE_FLAGS}=require('../src/reviews/review.constants');

module.exports=async function verifyStandardCrossActorReview({prisma,paid,sync,escrow,buyer,foreignOwnerId,posts}){
  const [db]=await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_refund_integrity_[a-f0-9]{32}$/.test(db.name));
  const oldFetch=global.fetch;let transportCalls=0;
  global.fetch=async()=>{transportCalls++;assert.fail('No provider or network operation allowed in ORDER01 projection fixture');};
  try {
    // Private disposable fixture only. No live payment, delivery, moderation,
    // settlement or provider action. Seed lifecycle state for projection reads.
    const ownerId=randomUUID(),brandId=randomUUID(),productId=randomUUID();
    await prisma.user.create({data:{id:ownerId,username:'order-review-'+ownerId,email:ownerId+'@example.invalid',type:'BRAND',status:'ACTIVE'}});
    await prisma.brand.create({data:{id:brandId,ownerId,name:'Synthetic standard review brand'}});
    await prisma.product.create({data:{id:productId,brandId,name:'Synthetic review product',price:100}});
    const fixture=await paid({brandId,amount:100,status:'PENDING',productId});
    const orderId=fixture.order.id,ref=fixture.reference;
    await sync.syncPaidOrdersByOrderIds([orderId]);
    const receipt=await prisma.financialDocument.findFirstOrThrow({where:{type:'BUYER_RECEIPT',paymentAttemptId:fixture.capture.id}});
    const initialJournals=await prisma.ledgerTransaction.findMany({where:{referenceId:orderId},orderBy:{id:'asc'}});
    const initialHold=await prisma.escrowHold.findUniqueOrThrow({where:{orderId}});
    const initialPosts=posts(ref);
    assert.equal(initialPosts,0);
    const flags={isEnabled:async key=>[
      REVIEW_FEATURE_FLAGS.CAPTURE,REVIEW_FEATURE_FLAGS.PROMPT_AFTER_COMPLETION,
      REVIEW_FEATURE_FLAGS.MODERATION_REQUIRED,REVIEW_FEATURE_FLAGS.ADMIN_MODERATION,
    ].includes(key)};
    const eligibility=new ReviewEligibilityService(prisma,flags);
    const reviews=new ReviewsService(prisma,null,flags,null,null,{recordWrite:()=>undefined},{getNumber:async()=>24},eligibility,null);
    const orders=new OrderService(prisma,null,null,escrow,sync);
    const store=Object.assign(Object.create(StoreService.prototype),{prisma,standardOrderFinanceSyncService:sync,standardOrderEscrowService:escrow});
    const buyerView=()=>store.getMyOrder(buyer,orderId);
    const brandView=()=>orders.findOne(ownerId,orderId);
    const adminView=()=>orders.findOneForAdmin(orderId);
    const sameReceipt=(view)=>{
      assert(view.buyerReceipt);
      assert.equal(view.buyerReceipt.id,receipt.id);
      assert.equal(view.buyerReceipt.documentNumber,receipt.documentNumber);
      assert.equal(view.buyerReceipt.paymentAttemptId,fixture.capture.id);
      assert.equal(view.buyerReceipt.paymentReference,ref);
      assert.equal(view.buyerReceipt.currency,'NGN');
      assert.equal(view.buyerReceipt.grossAmount,100);
      assert.equal(view.buyerReceipt.settlementAmount,100);
      assert.equal(view.buyerReceipt.lineItems.reduce((sum,item)=>sum+item.amount,0),100);
    };
    const exactViews=async(status,deliveredAt=null)=>{
      // Serialize reads: each role's real read includes idempotent finance sync.
      for(const read of [buyerView,brandView,adminView]){
        const view=await read();
        assert.equal(view.id,orderId);
        assert.equal(view.status,status);
        assert.equal(view.paymentStatus,'PAID');
        assert.equal(Number(view.totalAmount),100);
        assert.equal(view.currency,'NGN');
        assert.equal(+view.paidAt,+fixture.order.paidAt);
        assert.equal(view.deliveredAt?+view.deliveredAt:null,deliveredAt?+deliveredAt:null);
        assert.equal(view.buyerConfirmedDeliveryAt?+view.buyerConfirmedDeliveryAt:null,deliveredAt?+deliveredAt:null);
        assert.equal(view.financeBreakdown.grossAmount,100);
        sameReceipt(view);
      }
    };

    // Actual disposable PG delivery-dispute case, separate from the projection order.
    // Report, message/outbox and finance transactions are real; dispatch is a local stub.
    const reportService=(db,dispatch=async()=>undefined)=>Object.assign(Object.create(MessagingService.prototype),{
      prisma:db,policy:{resolveThreadStatusForOrder:()=> 'OPEN'}, logger:{warn:()=>undefined},
      sideEffects:{dispatchMessageOutboxForMessage:dispatch,emitMessageCreated:()=>undefined,emitThreadInvalidation:()=>undefined},
      markDeliveredToConnectedRecipients:async()=>undefined,
    });
    const deliveryDto={deliveryProblem:'NON_DELIVERY',description:'Synthetic parcel did not reach the shopper.'};
    const plainReport=reportService(prisma);
    await assert.rejects(plainReport.openOrderDisputeForBuyer(buyer,orderId,deliveryDto),/only for paid shipped orders/);
    assert.equal(await prisma.dispute.count({where:{targetId:orderId}}),0);
    const shipment=await paid({brandId,amount:100,status:'SHIPPED',productId});
    const shippedId=shipment.order.id;
    const shippedHold=await prisma.escrowHold.findUniqueOrThrow({where:{orderId:shippedId}});
    assert(['HELD','PARTIALLY_RELEASED'].includes(shippedHold.status));
    assert(shippedHold.secondReleaseAmount.gt(0));assert.equal(shippedHold.secondReleasedAt,null);
    const shippedJournals=await prisma.ledgerTransaction.findMany({where:{referenceId:shippedId},orderBy:{id:'asc'}});
    await assert.rejects(plainReport.openOrderDisputeForBuyer(foreignOwnerId,shippedId,deliveryDto),/Not allowed/);
    assert.equal(await prisma.dispute.count({where:{targetId:shippedId}}),0);
    let reportPid,releasePid,signalCreated,allowCommit;
    const created=new Promise(resolve=>{signalCreated=resolve;});
    const commitAllowed=new Promise(resolve=>{allowCommit=resolve;});
    const pausedDb={
      order:prisma.order,
      $transaction:work=>prisma.$transaction(async tx=>{
        [{pid:reportPid}]=await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
        const guardedTx=new Proxy(tx,{get(target,key){
          if(key==='message') return new Proxy(target.message,{get(delegate,method){
            if(method==='create')return async()=>{throw Error('synthetic precommit message failure');};
            const v=Reflect.get(delegate,method);return typeof v==='function'?v.bind(delegate):v;
          }});
          if(key==='dispute') return new Proxy(target.dispute,{get(delegate,method){
            if(method==='create')return async args=>{const row=await delegate.create(args);signalCreated();await commitAllowed;return row;};
            const v=Reflect.get(delegate,method);return typeof v==='function'?v.bind(delegate):v;
          }});
          const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;
        }});
        return work(guardedTx);
      },{timeout:30000}),
    };
    let postCalls=0;
    const report=reportService(pausedDb,async()=>{postCalls++;assert.fail('precommit failure cannot dispatch');})
      .openOrderDisputeForBuyer(buyer,shippedId,deliveryDto);
    report.catch(()=>{});
    await Promise.race([created,report.then(()=>assert.fail('report completed before lock was held'))]);
    const release=prisma.$transaction(async tx=>{
      [{pid:releasePid}]=await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      return escrow.releaseFinalPortionNow(tx,shippedId);
    },{timeout:30000});
    release.catch(()=>{});
    let blocked=false;
    try{
      for(let i=0;i<100&&!blocked;i++){
        if(releasePid){const [row]=await prisma.$queryRaw`SELECT ${reportPid}::int = ANY(pg_blocking_pids(${releasePid}::int)) AS blocked`;blocked=row.blocked;}
        if(!blocked)await new Promise(resolve=>setTimeout(resolve,40));
      }
    }finally{allowCommit();await Promise.allSettled([report,release]);}
    const [reported]=await Promise.all([report,release]);
    assert.equal(blocked,true,'release must actually wait on the reporting transaction');
    assert.equal(reported.statusCode,201);assert.equal(reported.reviewPending,true);
    assert.equal(reported.messagePosted,null);assert.equal(reported.messageId,null);assert.equal(postCalls,0);
    assert.equal(reported.finalReleaseAlreadyRecorded,false);
    assert.equal(await prisma.message.count({where:{orderId:shippedId}}),0);
    const persisted=await prisma.dispute.findUniqueOrThrow({where:{id:reported.disputeId}});
    assert.equal(persisted.status,'OPEN');assert.equal(persisted.reporterId,buyer);assert.equal(persisted.targetId,shippedId);
    assert.equal(persisted.description,'Non-delivery: '+deliveryDto.description);
    await assert.rejects(plainReport.openOrderDisputeForBuyer(buyer,shippedId,{...deliveryDto,deliveryProblem:'DAMAGE'}),/active dispute already exists/);
    assert.equal(await prisma.dispute.count({where:{targetId:shippedId}}),1);
    assert.deepEqual(await prisma.escrowHold.findUniqueOrThrow({where:{orderId:shippedId}}),shippedHold);
    assert.deepEqual(await prisma.ledgerTransaction.findMany({where:{referenceId:shippedId},orderBy:{id:'asc'}}),shippedJournals);
    assert.equal(await prisma.standardOrderRefund.count({where:{orderId:shippedId}}),0);
    const stillShipped=await prisma.order.findUniqueOrThrow({where:{id:shippedId}});
    assert.equal(stillShipped.status,'SHIPPED');assert.equal(stillShipped.buyerConfirmedDeliveryAt,null);
    assert.equal(posts(shipment.reference),0);

    const damage=await paid({brandId,amount:100,status:'SHIPPED',productId});
    // Reverse ordering: a separately authorized *synthetic* manual release has
    // already finished before the shopper reports. Do not claim funds are held.
    await prisma.$transaction(tx=>escrow.releaseFinalPortionNow(tx,damage.order.id));
    const alreadyReleased=await prisma.escrowHold.findUniqueOrThrow({where:{orderId:damage.order.id}});
    assert(alreadyReleased.secondReleasedAt);
    const afterReleaseJournals=await prisma.ledgerTransaction.findMany({where:{referenceId:damage.order.id},orderBy:{id:'asc'}});
    let dispatchedMessage;
    const damageReport=await reportService(prisma,async messageId=>{dispatchedMessage=messageId;throw Error('synthetic postcommit dispatch failure');})
      .openOrderDisputeForBuyer(buyer,damage.order.id,{deliveryProblem:'DAMAGE',description:'Synthetic parcel arrived visibly damaged.'});
    assert.equal(damageReport.reviewPending,true);assert.equal(damageReport.messagePosted,null);
    assert.equal(damageReport.finalReleaseAlreadyRecorded,true);
    assert(dispatchedMessage,'actual postcommit dispatch attempted');
    const damageMessage=await prisma.message.findUniqueOrThrow({where:{id:dispatchedMessage}});
    assert.equal(damageMessage.orderId,damage.order.id);
    assert.equal(damageMessage.metadataJson.deliveryProblem,'DAMAGE');
    assert.equal(damageMessage.metadataJson.disputeId,damageReport.disputeId);
    assert.equal(await prisma.messageNotificationOutbox.count({where:{messageId:dispatchedMessage,recipientId:ownerId}}),1);
    assert.equal((await prisma.dispute.findUniqueOrThrow({where:{id:damageReport.disputeId}})).description,'Damage: Synthetic parcel arrived visibly damaged.');
    assert.deepEqual(await prisma.escrowHold.findUniqueOrThrow({where:{orderId:damage.order.id}}),alreadyReleased);
    assert.deepEqual(await prisma.ledgerTransaction.findMany({where:{referenceId:damage.order.id},orderBy:{id:'asc'}}),afterReleaseJournals);
    assert.equal(await prisma.standardOrderRefund.count({where:{orderId:damage.order.id}}),0);
    assert.equal(posts(damage.reference),0);
    const success=await paid({brandId,amount:100,status:'SHIPPED',productId});
    const successful=await plainReport.openOrderDisputeForBuyer(buyer,success.order.id,deliveryDto);
    assert.equal(successful.reviewPending,true);assert.equal(successful.messagePosted,true);
    const successMessage=await prisma.message.findUniqueOrThrow({where:{id:successful.messageId}});
    assert.equal(successMessage.metadataJson.disputeId,successful.disputeId);
    assert.equal(await prisma.messageNotificationOutbox.count({where:{messageId:successful.messageId,recipientId:ownerId}}),1);
    assert.equal(await prisma.standardOrderRefund.count({where:{orderId:success.order.id}}),0);
    assert.equal(posts(success.reference),0);
    // Existing pair threads may retain a formerly authorized brand participant.
    // A delivery report stays in Admin review instead of exposing its content.
    await prisma.messageThreadParticipant.create({data:{
      threadId:successMessage.threadId,userId:foreignOwnerId,role:'BRAND_OWNER',
    }});
    const stale=await paid({brandId,amount:100,status:'SHIPPED',productId});
    const staleReport=await plainReport.openOrderDisputeForBuyer(buyer,stale.order.id,deliveryDto);
    assert.equal(staleReport.reviewPending,true);assert.equal(staleReport.messagePosted,null);
    assert.equal(await prisma.message.count({where:{orderId:stale.order.id}}),0);
    assert.equal(await prisma.dispute.count({where:{targetId:stale.order.id,status:'OPEN'}}),1);
    assert.equal(posts(stale.reference),0);


    await exactViews('PENDING');
    await assert.rejects(store.getMyOrder(foreignOwnerId,orderId),/Order not found/);
    await assert.rejects(orders.findOne(foreignOwnerId,orderId),/Order not found/);
    assert(!(await reviews.getReviewEligibility(buyer,{orderId})).targets.some(t=>t.eligible));
    const dto={targetType:'BRAND',orderId,brandId,rating:4,satisfaction:'HAPPY',reviewText:'Synthetic verified-purchase review'};
    await assert.rejects(reviews.submitLifecycleReview(buyer,dto));
    assert.equal(await prisma.review.count({where:{orderId}}),0);
    await eligibility.createPromptsForCompletedStandardOrder(orderId);
    assert.equal(await prisma.reviewPrompt.count({where:{orderId}}),0);
    // Mere fixture state assignment, not executing the financial delivery flow.
    const deliveredAt=new Date();
    await prisma.order.update({where:{id:orderId},data:{status:'DELIVERED',deliveredAt,buyerConfirmedDeliveryAt:deliveredAt}});
    await exactViews('DELIVERED',deliveredAt);
    await eligibility.createPromptsForCompletedStandardOrder(orderId);
    await eligibility.createPromptsForCompletedStandardOrder(orderId);
    const prompt=await prisma.reviewPrompt.findFirstOrThrow({where:{orderId,buyerId:buyer,targetType:'BRAND'}});
    assert.equal(await prisma.reviewPrompt.count({where:{orderId,buyerId:buyer,targetType:'BRAND'}}),1);
    assert.equal((await reviews.getReviewEligibility(buyer,{orderId})).targets.find(t=>t.targetType==='BRAND').eligible,true);
    await assert.rejects(reviews.getReviewEligibility(foreignOwnerId,{orderId}),/Order not found/);
    await assert.rejects(reviews.submitLifecycleReview(foreignOwnerId,{...dto,promptId:prompt.id}));
    const review=await reviews.submitLifecycleReview(buyer,{...dto,promptId:prompt.id});
    assert.equal(review.status,'PENDING_MODERATION');
    assert.equal(review.verifiedPurchase,true);
    assert.equal(review.orderId,orderId);
    await assert.rejects(reviews.submitLifecycleReview(buyer,{...dto,promptId:prompt.id}));
    assert.equal(await prisma.review.count({where:{orderId,reviewerId:buyer,targetType:'BRAND'}}),1);
    assert.equal((await reviews.getReviewEligibility(buyer,{orderId})).targets.find(t=>t.targetType==='BRAND').eligible,false);
    const submitted=await prisma.reviewPrompt.findUniqueOrThrow({where:{id:prompt.id}});
    assert.equal(submitted.status,'SUBMITTED');assert.equal(submitted.submittedReviewId,review.id);
    const ownList=await reviews.getMyLifecycleReviews(buyer,{});
    const brandList=await reviews.getBrandLifecycleDashboard(ownerId,{});
    const unrelatedBrandList=await reviews.getBrandLifecycleDashboard(foreignOwnerId,{});
    const adminDetail=await reviews.adminGetLifecycleReview(review.id);
    for(const projection of [ownList.items.find(x=>x.id===review.id),brandList.items.find(x=>x.id===review.id),adminDetail]){
      assert(projection);assert.equal(projection.id,review.id);assert.equal(projection.status,'PENDING_MODERATION');
      assert.equal(projection.orderId,orderId);assert.equal(projection.verifiedPurchase,true);
    }
    assert(!unrelatedBrandList.items.some(x=>x.id===review.id));
    assert.equal(ownList.items.find(x=>x.id===review.id).canEdit,true);
    assert.equal(brandList.items.find(x=>x.id===review.id).canEdit,false);
    await exactViews('DELIVERED',deliveredAt);
    assert.equal(await prisma.financialDocument.count({where:{type:'BUYER_RECEIPT',paymentAttemptId:fixture.capture.id}}),1);
    assert.deepEqual(await prisma.ledgerTransaction.findMany({where:{referenceId:orderId},orderBy:{id:'asc'}}),initialJournals);
    assert.deepEqual(await prisma.escrowHold.findUniqueOrThrow({where:{orderId}}),initialHold);
    assert.equal(posts(ref),initialPosts);
    assert.equal(transportCalls,0);
    return 'ORDER01 same synthetic standard order buyer, owning brand and admin agree paid PENDING/fixture DELIVERED, dates/net amount and one exact receipt; premature and foreign review denied, one owned verified review pending moderation visible on scoped buyer/brand/admin projections, unrelated brand denied, no duplicate receipt or ledger/hold/provider movement; actual paid shipped delivery report locks against manual release, foreign/premature/duplicate denied, no refund or ledger movement, durable review after real message precommit or postcommit dispatch failure, damage after prior isolated manual release reports that release truthfully; actual message/outbox with local dispatch stub';
  }finally{global.fetch=oldFetch;}
};
