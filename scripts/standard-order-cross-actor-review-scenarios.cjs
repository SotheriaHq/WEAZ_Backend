'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {OrderService}=require('../src/order/order.service');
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
    return 'ORDER01 same synthetic standard order buyer, owning brand and admin agree paid PENDING/fixture DELIVERED, dates/net amount and one exact receipt; premature and foreign review denied, one owned verified review pending moderation visible on scoped buyer/brand/admin projections, unrelated brand denied, no duplicate receipt or ledger/hold/provider movement';
  }finally{global.fetch=oldFetch;}
};
