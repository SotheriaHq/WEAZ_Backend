import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient, CustomOrderStatus, CustomOrderIssueType, CustomOrderProgressStage, CustomOrderDisputeStatus } from '@prisma/client';
import { LedgerService } from 'src/finance/ledger.service';
import { SettlementSnapshotService } from 'src/finance/settlement-snapshot.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { CustomOrderAccessService } from '../custom-order-access.service';
import { CustomOrderQueueService } from './custom-order-queue.service';
import { CustomOrderRefundService } from '../custom-order-refund.service';
import { CustomOrdersService } from '../custom-orders.service';
import { CustomOrderDisputeService } from '../custom-order-dispute.service';
import { disputeOverdueWhere } from '../custom-order-dispute-resolution.policy';
import { CustomOrderOpsCronService } from 'src/custom-order-ops/custom-order-ops.cron.service';
import { ReviewEligibilityService } from 'src/reviews/review-eligibility.service';
import { ReviewsService } from 'src/reviews/reviews.service';
import { REVIEW_FEATURE_FLAGS } from 'src/reviews/review.constants';

const databaseUrl = process.env.QUEUE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('owned custom order delivery and consent hold against disposable PostgreSQL', () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let queue: CustomOrderQueueService;
  let service: CustomOrdersService;
  let disputes: CustomOrderDisputeService;
  let cron: CustomOrderOpsCronService;
  const brandId = randomUUID(), ownerId = randomUUID(), buyerId = randomUUID(), foreignId = randomUUID();
  const externalFetch = global.fetch;
  const deniedFetch = jest.fn(async () => { throw new Error('External provider/network denied in lifecycle fixture'); });
  let configurationId: string, configurationVersionId: string, configurationSourceId: string;
  const notice = jest.fn(async () => undefined);

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['127.0.0.1','localhost'].includes(url.hostname) || !/^\/wiez_queue_validation_[a-zA-Z0-9_]+$/.test(url.pathname))
      throw new Error('Only isolated local queue validation database allowed');
    global.fetch = deniedFetch as any;
    pool = new Pool({ connectionString: databaseUrl, max: 10 });
    prisma = new PrismaClient({adapter:new PrismaPg(pool)});
    const db = prisma as any;
    const ledger = new LedgerService(db), balance = new BrandBalanceService(db);
    const calculator = {
      calculate: async (input:any) => ({
        ...input, orderId:null, commissionRuleId:null, commissionScope:null, commissionSource:null,
        commissionRate:10, commissionAmount:input.grossAmount*0.1, brandNetAmount:input.grossAmount*0.9,
        settlementPolicyId:null, releaseMode:'SPLIT_RELEASE', upfrontReleaseEnabled:true,
        upfrontReleasePercent:60, upfrontReleaseGrossAmount:input.grossAmount*0.6,
        upfrontReleaseCommissionAmount:input.grossAmount*0.06,
        upfrontReleaseNetBrandAmount:input.grossAmount*0.54, finalReleaseGrossAmount:input.grossAmount*0.4,
        finalReleaseCommissionAmount:input.grossAmount*0.04,
        finalReleaseNetBrandAmount:input.grossAmount*0.36, settlementDelayHours:48, autoReleaseDays:7,
        finalReleaseTrigger:'BUYER_CONFIRMATION', calculatedAt:new Date(),
      }),
    };
    const finance = new CustomOrderFinanceSyncService(db,ledger,calculator as any,new SettlementSnapshotService(db));
    const permissions = new BrandPermissionService(db);
    queue = new CustomOrderQueueService(db,permissions,finance,ledger,balance);
    service = new CustomOrdersService(db,null as any,{enqueueNotification:notice} as any,
      new CustomOrderRefundService(queue),ledger,new CustomOrderAccessService(db,permissions),null as any,balance,undefined,undefined,queue);
    disputes = new CustomOrderDisputeService(db,new CustomOrderRefundService(queue),{enqueueNotification:notice} as any);
    cron = new CustomOrderOpsCronService(db,{enqueueNotification:notice} as any,new CustomOrderRefundService(queue),null as any,null as any,ledger,queue);
    await prisma.user.createMany({data:[
      {id:ownerId,username:'owner-'+ownerId,email:ownerId+'@example.invalid',type:'BRAND',status:'ACTIVE'},
      {id:buyerId,username:'buyer-'+buyerId,email:buyerId+'@example.invalid',type:'REGULAR',status:'ACTIVE'},
      {id:foreignId,username:'foreign-'+foreignId,email:foreignId+'@example.invalid',type:'REGULAR',status:'ACTIVE'},
    ]});
    await prisma.brand.create({data:{
      id:brandId,name:'Consent lifecycle fixture',ownerId,verificationStatus:'APPROVED',
      storePublishedAt:new Date('2026-10-01T00:00:00Z'),activeOrderCapOverride:1,queueJumpEnabled:true,
    }});
    await prisma.brandSubscription.create({data:{
      brandId,tierKey:'ARU',priceSnapshotNgn:30000,status:'ACTIVE',currentPeriodStart:new Date(),currentPeriodEnd:new Date(Date.now()+86400000),
    }});
    const basis = await prisma.customFabricRuleBasis.create({data:{label:'Consent lifecycle fixture',brandId}});
    const configuration = await prisma.customOrderConfiguration.create({data:{
      brandId,sourceType:'DESIGN',sourceId:randomUUID(),title:'Consent lifecycle fixture',fabricRuleBasisId:basis.id,
      baseProductionCharge:1000,fabricCostPerYard:0,productionLeadDays:3,deliveryMinDays:1,deliveryMaxDays:2,
      deliveryScope:'NG',revisionPolicy:'Fixture',returnPolicy:'Fixture',defectPolicy:'Fixture',fabricSourcingMode:'BRAND_SOURCED',
    }});
    configurationId=configuration.id;
    configurationSourceId=configuration.sourceId;
    configurationVersionId=(await prisma.customOrderConfigurationVersion.create({data:{
      configurationId,version:1,snapshotJson:{},createdById:ownerId,
    }})).id;
  },30000);

  afterAll(async () => {
    global.fetch = externalFetch;
    await prisma?.$disconnect();
    await pool?.end();
  });

  const current = (id:string) => prisma.customOrder.findUniqueOrThrow({where:{id}});
  const finalAllocation = (id:string) => prisma.customOrderLedgerAllocation.findFirstOrThrow({
    where:{customOrderId:id,allocationType:'FINAL_COMPLETION_PORTION'},
  });
  const journals = (id:string) => prisma.ledgerTransaction.count({
    where:{idempotencyKey:'ledger:custom-order:'+id+':final_release'},
  });
  const completeEventCount = (id:string) => prisma.customOrderTimelineEvent.count({
    where:{customOrderId:id,eventType:'BUYER_CONFIRMED_DELIVERY'},
  });

  async function queuePaidOrder(tx?: Prisma.TransactionClient, exactSourceId?: string) {
    const db=tx??prisma;
    const reference = 'consent-lifecycle-'+randomUUID();
    await db.paymentAttempt.create({data:{
      reference,provider:'PAYSTACK',providerMode:'test',paymentMethod:'PAYSTACK',status:'PAID',
      amount:1050,currency:'NGN',buyerId,subjectType:'UNIFIED_CHECKOUT',paystackMerchantId:'fixture',paystackEnvironment:'test',
    }});
    const row=await db.customOrder.create({data:{
      brandId,buyerId,configurationId,configurationVersionId,sourceType:'DESIGN',sourceId:exactSourceId??randomUUID(),
      sourceTitleSnapshot:'Consent lifecycle fixture',paymentStatus:'PAID',paymentMethod:'PAYSTACK',paymentReference:reference,
      baseProductionChargeSnapshot:1000,fabricCostPerYardSnapshot:0,computedYards:0,internalPriceBreakdownJson:{},
      buyerPriceSummaryJson:{outfitTotal:'1000.00',delivery:'50.00',queueJumpFee:'0.00',grandTotal:'1050.00'},
      measurementSnapshotJson:{},measurementConfirmedAt:new Date(),productionLeadDaysSnapshot:3,deliveryMinDaysSnapshot:1,deliveryMaxDaysSnapshot:2,
    }});
    if(tx) await queue.admitPaid(tx,row.id);
    else await prisma.$transaction(client=>queue.admitPaid(client,row.id));
    const accepted=await db.customOrder.findUniqueOrThrow({where:{id:row.id}});
    expect(accepted.status).toBe(CustomOrderStatus.ACCEPTED);
    expect(accepted.lane).toBe('ACTIVE');
    expect((await db.customOrderLedgerAllocation.findFirstOrThrow({where:{customOrderId:row.id,allocationType:'FINAL_COMPLETION_PORTION'}})).status).toBe('HELD');
    return row.id;
  }

  async function deliver(id:string) {
    await expect(service.confirmDelivery(buyerId,id,{})).rejects.toThrow('CUSTOM_ORDER_INVALID_STATE');
    await expect(service.updateBrandProgressStage(foreignId,brandId,id,{stage:CustomOrderProgressStage.DESIGN_MODE})).rejects.toThrow();
    for(const stage of [CustomOrderProgressStage.FABRIC_AND_PIECE_PURCHASE_GATHERING,CustomOrderProgressStage.DESIGN_MODE,
      CustomOrderProgressStage.FINAL_TOUCHES_AND_PACKAGING,CustomOrderProgressStage.READY_FOR_DELIVERY]){
      await service.updateBrandProgressStage(ownerId,brandId,id,{stage});
      expect((await current(id)).currentProgressStage).toBe(stage);
      expect((await finalAllocation(id)).status).toBe('HELD');
    }
    expect((await current(id)).status).toBe(CustomOrderStatus.READY_FOR_DISPATCH);
    await service.updateLifecycleStatus(ownerId,brandId,id,{status:CustomOrderStatus.IN_TRANSIT});
    expect((await current(id)).lane).toBe('IN_DELIVERY');
    await service.updateLifecycleStatus(ownerId,brandId,id,{status:CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION});
    const delivered=await current(id);
    expect(delivered.deliveredAt).toBeTruthy();
    expect(delivered.buyerAcceptanceWindowEndsAt!.getTime()).toBeGreaterThan(delivered.deliveredAt!.getTime());
    expect((await finalAllocation(id)).status).toBe('HELD');
    expect(await journals(id)).toBe(0);
    await expect(service.confirmDelivery(foreignId,id,{})).rejects.toThrow('Custom order not found');
  }

  it('runs ordinary brand progress/dispatch/delivery with real authorization, buyer confirmation once and verified private review',async()=>{
    // Keep one genuinely completed custom order, with its real fixture design and
    // configuration matching the exact source. No extra order/payment flow.
    await prisma.collection.create({data:{id:configurationSourceId,ownerId,title:'Synthetic completed design',status:'PUBLISHED'}});
    const id=await queuePaidOrder(undefined,configurationSourceId);
    const reviewFlags={isEnabled:async(key:string)=>[
      REVIEW_FEATURE_FLAGS.CAPTURE,REVIEW_FEATURE_FLAGS.PROMPT_AFTER_COMPLETION,
      REVIEW_FEATURE_FLAGS.MODERATION_REQUIRED,REVIEW_FEATURE_FLAGS.ADMIN_MODERATION,
    ].includes(key as any)};
    const eligibility=new ReviewEligibilityService(prisma as any,reviewFlags as any);
    const reviews=new ReviewsService(prisma as any,null as any,reviewFlags as any,null as any,null as any,
      {recordWrite:()=>undefined} as any,{getNumber:async()=>24} as any,eligibility,null as any);
    // Use the same real service dependencies with actual completed-order prompt
    // creation enabled only in this one fixture.
    const reviewingService=Object.assign(Object.create(CustomOrdersService.prototype),service,{reviewEligibilityService:eligibility}) as CustomOrdersService;
    expect(await eligibility.createPromptsForCompletedCustomOrder(id)).toEqual([]);
    expect((await reviews.getReviewEligibility(buyerId,{customOrderId:id})).targets.some(target=>target.eligible)).toBe(false);
    const designDto={targetType:'DESIGN',customOrderId:id,brandId,designId:configurationSourceId,
      rating:4,satisfaction:'HAPPY',reviewText:'Synthetic verified custom design review'} as any;
    await expect(reviews.submitLifecycleReview(buyerId,designDto)).rejects.toThrow();
    await deliver(id);
    const attempts=await Promise.allSettled([
      reviewingService.confirmDelivery(buyerId,id,{note:'Synthetic delivery accepted'}),
      reviewingService.confirmDelivery(buyerId,id,{note:'Synthetic repeat receipt'}),
    ]);
    expect(attempts.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect((await current(id)).lane).toBe('TERMINAL');
    expect((await finalAllocation(id)).status).toBe('PAYOUT_ELIGIBLE');
    expect((await finalAllocation(id)).paidOutAt).toBeNull();
    expect((await finalAllocation(id)).payoutId).toBeNull();
    await expect(service.confirmDelivery(buyerId,id,{})).rejects.toThrow('CUSTOM_ORDER_INVALID_STATE');
    expect(await journals(id)).toBe(1);
    expect(await completeEventCount(id)).toBe(1);
    const releasedAllocation=await finalAllocation(id);
    const releasedJournals=await prisma.ledgerTransaction.findMany({where:{referenceId:id},orderBy:{id:'asc'}});
    // Delivery confirmation invokes real prompt creation; replay leaves exactly
    // one source prompt and one brand prompt for this completed order.
    const prompts=await prisma.reviewPrompt.findMany({where:{customOrderId:id,buyerId},orderBy:{targetType:'asc'}});
    expect(prompts).toHaveLength(2);
    expect(prompts.map(prompt=>prompt.targetType).sort()).toEqual(['BRAND','DESIGN']);
    const sourcePrompt=prompts.find(prompt=>prompt.targetType==='DESIGN')!;
    expect(sourcePrompt.designId).toBe(configurationSourceId);
    expect(sourcePrompt.status).toBe('PENDING');
    await eligibility.createPromptsForCompletedCustomOrder(id);
    expect(await prisma.reviewPrompt.count({where:{customOrderId:id,buyerId}})).toBe(2);
    expect((await reviews.getReviewEligibility(buyerId,{customOrderId:id})).targets.every(target=>target.eligible)).toBe(true);
    await expect(reviews.getReviewEligibility(foreignId,{customOrderId:id})).rejects.toThrow('Custom order not found');
    await expect(reviews.submitLifecycleReview(foreignId,{...designDto,promptId:sourcePrompt.id})).rejects.toThrow();
    const sourceReview=await reviews.submitLifecycleReview(buyerId,{...designDto,promptId:sourcePrompt.id});
    expect(sourceReview).toMatchObject({customOrderId:id,targetType:'DESIGN',verifiedPurchase:true,status:'PENDING_MODERATION'});
    await expect(reviews.submitLifecycleReview(buyerId,{...designDto,promptId:sourcePrompt.id})).rejects.toThrow();
    const brandPrompt=prompts.find(prompt=>prompt.targetType==='BRAND')!;
    const brandReview=await reviews.submitLifecycleReview(buyerId,{targetType:'BRAND',customOrderId:id,brandId,
      rating:5,satisfaction:'HAPPY',reviewText:'Synthetic maker review',promptId:brandPrompt.id} as any);
    expect(brandReview).toMatchObject({customOrderId:id,targetType:'BRAND',verifiedPurchase:true,status:'PENDING_MODERATION'});
    const reviewIds=[sourceReview.id,brandReview.id];
    expect(await prisma.review.count({where:{customOrderId:id,reviewerId:buyerId}})).toBe(2);
    expect(await prisma.reviewPrompt.count({where:{customOrderId:id,buyerId,status:'SUBMITTED',submittedReviewId:{in:reviewIds}}})).toBe(2);
    expect((await reviews.getReviewEligibility(buyerId,{customOrderId:id})).targets.some(target=>target.eligible)).toBe(false);
    const buyerReviews=await reviews.getMyLifecycleReviews(buyerId,{});
    const foreignReviews=await reviews.getMyLifecycleReviews(foreignId,{});
    const brandReviews=await reviews.getBrandLifecycleDashboard(ownerId,{});
    for(const reviewId of reviewIds){
      expect(buyerReviews.items.find(item=>item.id===reviewId)).toMatchObject({customOrderId:id,verifiedPurchase:true,status:'PENDING_MODERATION',canEdit:true});
      expect(brandReviews.items.find(item=>item.id===reviewId)).toMatchObject({customOrderId:id,verifiedPurchase:true,status:'PENDING_MODERATION',canEdit:false});
      expect(await reviews.adminGetLifecycleReview(reviewId)).toMatchObject({customOrderId:id,verifiedPurchase:true,status:'PENDING_MODERATION'});
      expect(foreignReviews.items.some(item=>item.id===reviewId)).toBe(false);
    }
    expect(await finalAllocation(id)).toEqual(releasedAllocation);
    expect(await prisma.ledgerTransaction.findMany({where:{referenceId:id},orderBy:{id:'asc'}})).toEqual(releasedJournals);
    expect(await journals(id)).toBe(1);
    expect(await completeEventCount(id)).toBe(1);
    expect(deniedFetch).not.toHaveBeenCalled();
  },30000);

  it('retains held final allocation for a consent-pending stale delivered row; no duplicate case or completion journal',async()=>{
    const id=await queuePaidOrder();
    await deliver(id);
    const dispute=await prisma.customOrderDispute.create({data:{
      customOrderId:id,openedById:buyerId,reasonType:'OTHER',status:'AWAITING_PARTY_CONSENT',buyerStatement:'Synthetic consent pending',
    }});
    await expect(service.confirmDelivery(buyerId,id,{})).rejects.toThrow('CUSTOM_ORDER_ACTIVE_DISPUTE');
    await expect(service.reportIssue(buyerId,id,{
      issueType:CustomOrderIssueType.WRONG_ITEM,description:'Synthetic related concern',
      evidenceJson:{photos:['https://example.invalid/fixture-proof.webp']},
    })).rejects.toThrow('CUSTOM_ORDER_ACTIVE_DISPUTE');
    expect((await current(id)).status).toBe(CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION);
    expect((await current(id)).completedAt).toBeNull();
    expect(await prisma.customOrderDispute.count({where:{customOrderId:id}})).toBe(1);
    expect(await prisma.customOrderIssue.count({where:{customOrderId:id}})).toBe(0);
    expect((await finalAllocation(id)).status).toBe('HELD');
    expect(await journals(id)).toBe(0);
    expect(await completeEventCount(id)).toBe(0);
    // Test-only terminal incident record; actual reviewed resolution is covered separately by B173.
    await prisma.customOrderDispute.update({where:{id:dispute.id},data:{status:'RESOLVED',resolvedAt:new Date()}});
    await service.confirmDelivery(buyerId,id,{});
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect((await finalAllocation(id)).status).toBe('PAYOUT_ELIGIBLE');
    expect((await finalAllocation(id)).paidOutAt).toBeNull();
    expect(await journals(id)).toBe(1);
    expect(await completeEventCount(id)).toBe(1);
    expect(deniedFetch).not.toHaveBeenCalled();
  },30000);

  async function lockWaiters() {
    const [row]=await prisma.$queryRaw<Array<{count:bigint}>>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`;
    return Number(row.count);
  }

  async function waitForLockWaiters(expected:number) {
    const deadline=Date.now()+10000;
    while(await lockWaiters()<expected){
      if(Date.now()>deadline) throw new Error('Expected blocked sessions were not observed');
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  }

  async function whileOrderLocked<T>(id:string,waiters:number,start:()=>Promise<T>,change:(tx:any)=>Promise<unknown>) {
    let work!:Promise<T>;
    await prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id"=${id}::uuid FOR UPDATE`;
      work=start();
      work.catch(()=>undefined);
      await waitForLockWaiters(waiters);
      await change(tx);
    },{timeout:20000});
    return work;
  }

  it('does not auto-complete when a consent-pending dispute commits between the scan and the order lock',async()=>{
    const id=await queuePaidOrder();
    await deliver(id);
    await prisma.customOrder.update({where:{id},data:{buyerAcceptanceWindowEndsAt:new Date(Date.now()-60000)}});
    let disputeId='';
    await whileOrderLocked(id,1,()=>cron.autoCompleteExpiredAcceptanceWindows(),async tx=>{
      disputeId=(await tx.customOrderDispute.create({data:{
        customOrderId:id,openedById:buyerId,reasonType:'OTHER',status:'AWAITING_PARTY_CONSENT',buyerStatement:'Synthetic late consent',
      }})).id;
    });
    expect((await current(id)).status).toBe(CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION);
    expect((await finalAllocation(id)).status).toBe('HELD');
    expect(await journals(id)).toBe(0);
    await prisma.customOrderDispute.update({where:{id:disputeId},data:{status:'RESOLVED',resolvedAt:new Date()}});
    await cron.autoCompleteExpiredAcceptanceWindows();
    await cron.autoCompleteExpiredAcceptanceWindows();
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect(await journals(id)).toBe(1);
    expect(await completeEventCount(id)).toBe(1);
  },30000);

  it('applies an agreed extension once when the buyer accepts twice at the same time',async()=>{
    const id=await queuePaidOrder();
    const dispute=await prisma.customOrderDispute.create({data:{
      customOrderId:id,openedById:buyerId,reasonType:'OTHER',status:'AWAITING_PARTY_CONSENT',buyerStatement:'Synthetic extension',
      claimedByAdminId:ownerId,proposedByAdminId:ownerId,proposedAt:new Date(),proposedResolution:'MEDIATED_EXTENSION',
      proposalConsentBy:'BUYER',proposalExtraDays:2,proposalRespondByAt:new Date(Date.now()+86400000),
    }});
    const accept=()=>disputes.recordConsent(dispute.id,'BUYER',true,buyerId,id);
    const results=await whileOrderLocked(id,2,()=>Promise.allSettled([accept(),accept()]),async()=>undefined);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    const order=await current(id);
    expect(order.totalExtensionDaysGranted).toBe(2);
    expect(order.approvedExtensionCount).toBe(1);
    expect((await prisma.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}})).status).toBe('RESOLVED');
    await prisma.customOrder.update({where:{id},data:{status:CustomOrderStatus.COMPLETED,lane:'TERMINAL'}});
  },30000);

  it('records the actual staff proposal and buyer decline without applying an extension or releasing held funds',async()=>{
    class RollbackProposalFixture extends Error {}
    await expect(prisma.$transaction(async tx=>{
      const id=await queuePaidOrder(tx);
      const adminId=randomUUID();
      await tx.user.create({data:{id:adminId,username:'dispute-admin-'+adminId,email:adminId+'@example.invalid',type:'REGULAR',role:'Admin',status:'ACTIVE'}});
      const dispute=await tx.customOrderDispute.create({data:{
        customOrderId:id,openedById:buyerId,reasonType:'UNREASONABLE_DELAY',status:'ADMIN_REVIEW',
        buyerStatement:'Synthetic decline fixture',claimedByAdminId:adminId,claimedAt:new Date(),
      }});
      // Keep the whole synthetic order, audit, consent and allocation fixture in
      // one outer rollback transaction; the service still runs its own methods.
      const facade=new Proxy(tx,{get(target,key){
        if(key==='$transaction')return async (work:(client:Prisma.TransactionClient)=>Promise<unknown>)=>work(tx);
        const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
      }});
      const localDisputes=new CustomOrderDisputeService(facade as any,new CustomOrderRefundService(queue),{enqueueNotification:notice} as any);
      const before=await tx.customOrder.findUniqueOrThrow({where:{id}});
      const heldBefore=await tx.customOrderLedgerAllocation.findFirstOrThrow({where:{customOrderId:id,allocationType:'FINAL_COMPLETION_PORTION'}});
      const unchanged=async()=>{
        const after=await tx.customOrder.findUniqueOrThrow({where:{id}});
        expect(after).toMatchObject({status:before.status,lane:before.lane,promisedDeliveryAt:before.promisedDeliveryAt,
          originalPromisedDeliveryAt:before.originalPromisedDeliveryAt,totalExtensionDaysGranted:before.totalExtensionDaysGranted,
          approvedExtensionCount:before.approvedExtensionCount});
        expect(await tx.customOrderLedgerAllocation.findUniqueOrThrow({where:{id:heldBefore.id}})).toEqual(heldBefore);
        expect(await tx.ledgerTransaction.count({where:{idempotencyKey:'ledger:custom-order:'+id+':final_release'}})).toBe(0);
      };
      expect(heldBefore.status).toBe('HELD');
      notice.mockClear();
      await localDisputes.proposeResolution(dispute.id,adminId,{resolution:'MEDIATED_EXTENSION',extraDays:1},{canRefund:false});
      const pending=await tx.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}});
      expect(pending).toMatchObject({status:'AWAITING_PARTY_CONSENT',proposedByAdminId:adminId,proposedResolution:'MEDIATED_EXTENSION',
        proposalConsentBy:'BUYER',proposalExtraDays:1,buyerConsentAt:null,buyerDeclinedAt:null});
      expect(pending.proposedAt).toBeTruthy();expect(pending.proposalRespondByAt).toBeTruthy();
      const auditWhere={targetType:'CustomOrderDispute',targetId:dispute.id,action:'ADMIN_DISPUTE_RESOLVE' as const};
      const staffAudit=await tx.adminAuditLog.findMany({where:auditWhere});
      expect(staffAudit).toHaveLength(1);
      expect(staffAudit[0]).toMatchObject({actorUserId:adminId,metadata:{customOrderId:id,step:'RESOLUTION_PROPOSED',extraDays:1},
        previousState:{status:'ADMIN_REVIEW'},newState:{status:'AWAITING_PARTY_CONSENT',proposedResolution:'MEDIATED_EXTENSION',proposalConsentBy:'BUYER'}});
      expect(notice).toHaveBeenCalledWith(expect.objectContaining({recipientIds:[buyerId],notificationType:'CUSTOM_ORDER_DISPUTE_PROPOSAL',
        payload:expect.objectContaining({customOrderId:id,disputeId:dispute.id,resolution:'MEDIATED_EXTENSION',extraDays:1})}));
      await unchanged();
      await localDisputes.recordConsent(dispute.id,'BUYER',false,buyerId,id);
      const declined=await tx.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}});
      expect(declined).toMatchObject({status:'ADMIN_REVIEW',buyerConsentAt:null,proposedAt:pending.proposedAt,
        proposalRespondByAt:pending.proposalRespondByAt,proposalExtraDays:1,decisionDueAt:dispute.decisionDueAt});
      expect(declined.buyerDeclinedAt).toBeTruthy();
      await expect(localDisputes.recordConsent(dispute.id,'BUYER',false,buyerId,id)).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NO_OPEN_PROPOSAL');
      expect(await tx.adminAuditLog.findMany({where:auditWhere})).toEqual(staffAudit);
      await unchanged();
      expect(deniedFetch).not.toHaveBeenCalled();
      throw new RollbackProposalFixture();
    },{timeout:30000})).rejects.toBeInstanceOf(RollbackProposalFixture);
  },40000);

  it('does not reopen a dispute that was resolved while an admin was sending a proposal',async()=>{
    const id=await queuePaidOrder();
    const dispute=await prisma.customOrderDispute.create({data:{
      customOrderId:id,openedById:buyerId,reasonType:'UNREASONABLE_DELAY',status:'ADMIN_REVIEW',buyerStatement:'Synthetic late proposal',claimedByAdminId:ownerId,
    }});
    let proposal!:Promise<unknown>;
    await prisma.$transaction(async tx=>{
      await tx.customOrderDispute.update({where:{id:dispute.id},data:{status:'RESOLVED',resolvedAt:new Date()}});
      proposal=disputes.proposeResolution(dispute.id,ownerId,{resolution:'MEDIATED_EXTENSION',extraDays:1},{canRefund:false});
      proposal.catch(()=>undefined);
      await waitForLockWaiters(1);
    },{timeout:20000});
    await expect(proposal).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
    expect((await prisma.customOrderDispute.findUniqueOrThrow({where:{id:dispute.id}})).status).toBe('RESOLVED');
    await prisma.customOrder.update({where:{id},data:{status:CustomOrderStatus.COMPLETED,lane:'TERMINAL'}});
  },30000);

  it.each(['REVERSED', 'FORFEITED', 'PAID_OUT', 'PAYOUT_ELIGIBLE', 'HELD'] as const)(
    'does not originate final wallet credit on explicit receipt for non-fresh %s allocation', async status => {
      const id=await queuePaidOrder();
      await deliver(id);
      const allocation=await finalAllocation(id);
      const historicalAt=new Date(Date.now()-86400000);
      const metadata = status === 'REVERSED' || status === 'HELD'
        ? { reversedAt: historicalAt, reversalReason: 'Synthetic inconsistent allocation' }
        : status === 'PAID_OUT' ? { paidOutAt: historicalAt, eligibleAt: historicalAt }
        : status === 'PAYOUT_ELIGIBLE' ? { eligibleAt: historicalAt } : {};
      await prisma.customOrderLedgerAllocation.update({
        where:{id:allocation.id},data:{status,...metadata},
      });
      const before=await finalAllocation(id);
      await service.confirmDelivery(buyerId,id,{});
      expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
      expect(await finalAllocation(id)).toEqual(before);
      expect(await journals(id)).toBe(0);
      expect(await completeEventCount(id)).toBe(1);
      await expect(service.confirmDelivery(buyerId,id,{})).rejects.toThrow('CUSTOM_ORDER_INVALID_STATE');
      expect(await journals(id)).toBe(0);
      expect(deniedFetch).not.toHaveBeenCalled();
    },30000,
  );

  it('committed concurrent provider dispute blocks new allocation despite buyer receipt acceptance', async () => {
    const id=await queuePaidOrder();
    await deliver(id);
    const row=await current(id);
    const capture=await prisma.paymentAttempt.findUniqueOrThrow({where:{reference:row.paymentReference!}});
    let enter!: () => void, settle!: () => void;
    const locked=new Promise<void>(resolve=>{enter=resolve});
    const proceed=new Promise<void>(resolve=>{settle=resolve});
    const provider=prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${capture.id}::uuid FOR UPDATE`;
      await tx.paymentAttempt.update({where:{id:capture.id},data:{responseSnapshot:{hasActivePaystackDispute:true}}});
      enter();
      await proceed;
    },{timeout:20000});
    await locked;
    const receipt=service.confirmDelivery(buyerId,id,{});
    try {
      let waiting=false;
      for(let attempt=0;attempt<500;attempt++){
        const result=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%PaymentAttempt%'");
        if(result.rowCount){waiting=true;break;}
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      expect(waiting).toBe(true);
    } finally {settle();}
    await Promise.all([provider,receipt]);
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect((await finalAllocation(id)).status).toBe('HELD');
    expect(await journals(id)).toBe(0);
    expect(await completeEventCount(id)).toBe(1);
    expect(deniedFetch).not.toHaveBeenCalled();
  },30000);

  const expireSynthetic = (id:string) => prisma.customOrder.update({
    where:{id}, data:{buyerAcceptanceWindowEndsAt:new Date(Date.now()-1000)},
  });

  it('auto completion respects the existing acceptance window and shares exactly one fresh release with an explicit receipt',async()=>{
    const id=await queuePaidOrder();
    await deliver(id);
    await cron.autoCompleteExpiredAcceptanceWindows();
    expect((await current(id)).status).toBe(CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION);
    expect(await journals(id)).toBe(0);
    await expireSynthetic(id);
    await Promise.allSettled([cron.autoCompleteExpiredAcceptanceWindows(),service.confirmDelivery(buyerId,id,{})]);
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect((await finalAllocation(id)).status).toBe('PAYOUT_ELIGIBLE');
    expect(await journals(id)).toBe(1);
    expect(await completeEventCount(id)).toBe(1);
    expect(deniedFetch).not.toHaveBeenCalled();
  },30000);

  it('automatic receipt does not promote inconsistent HELD allocation metadata',async()=>{
    const id=await queuePaidOrder();
    await deliver(id);
    const allocation=await finalAllocation(id);
    await prisma.customOrderLedgerAllocation.update({where:{id:allocation.id},data:{reversalReason:'Synthetic stale reversal metadata'}});
    const before=await finalAllocation(id);
    await expireSynthetic(id);
    await cron.autoCompleteExpiredAcceptanceWindows();
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect(await finalAllocation(id)).toEqual(before);
    expect(await journals(id)).toBe(0);
    expect(await completeEventCount(id)).toBe(1);
  },30000);

  it('automatic receipt waits on the exact provider capture before release and observes committed dispute',async()=>{
    const id=await queuePaidOrder();
    await deliver(id);
    await expireSynthetic(id);
    const row=await current(id);
    const capture=await prisma.paymentAttempt.findUniqueOrThrow({where:{reference:row.paymentReference!}});
    let enter!:()=>void,settle!:()=>void;
    const locked=new Promise<void>(resolve=>{enter=resolve});
    const proceed=new Promise<void>(resolve=>{settle=resolve});
    const provider=prisma.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${capture.id}::uuid FOR UPDATE`;
      await tx.paymentAttempt.update({where:{id:capture.id},data:{responseSnapshot:{hasActivePaystackDispute:true}}});
      enter();
      await proceed;
    },{timeout:20000});
    await locked;
    const completion=cron.autoCompleteExpiredAcceptanceWindows();
    try {
      let waiting=false;
      for(let attempt=0;attempt<500;attempt++){
        const result=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%PaymentAttempt%'");
        if(result.rowCount){waiting=true;break;}
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      expect(waiting).toBe(true);
    } finally {settle();}
    await Promise.all([provider, completion]);
    expect((await current(id)).status).toBe(CustomOrderStatus.COMPLETED);
    expect((await finalAllocation(id)).status).toBe('HELD');
    expect(await journals(id)).toBe(0);
    expect(await completeEventCount(id)).toBe(1);
    expect(deniedFetch).not.toHaveBeenCalled();
  },30000);


  it('uses the exact claimed and unclaimed overdue predicate in PostgreSQL without any payment fixture', async () => {
    const marker = 'SLA query fixture ' + randomUUID();
    const fixed = new Date('2027-01-05T10:00:00+01:00');
    async function seed(label: string, data: {
      status: CustomOrderDisputeStatus;
      claimedByAdminId: string | null;
      claimedAt: Date | null;
      decisionDueAt: Date | null;
      claimDueAt: Date;
    }) {
      // A plain disposable fixture only: no payment attempt, queue admission,
      // provider, settlement, refund, payout or real account.
      const order = await prisma.customOrder.create({data:{
        brandId,buyerId,configurationId,configurationVersionId,sourceType:'DESIGN',sourceId:randomUUID(),
        sourceTitleSnapshot:marker + ' ' + label,status:'DISPUTED',
        baseProductionChargeSnapshot:1000,fabricCostPerYardSnapshot:0,computedYards:0,
        internalPriceBreakdownJson:{},buyerPriceSummaryJson:{},measurementSnapshotJson:{},
        measurementConfirmedAt:new Date(),productionLeadDaysSnapshot:3,deliveryMinDaysSnapshot:1,deliveryMaxDaysSnapshot:2,
      }});
      const dispute = await prisma.customOrderDispute.create({data:{
        customOrderId:order.id,openedById:buyerId,reasonType:CustomOrderIssueType.MATERIAL_DEFECT,...data,
      }});
      return dispute.id;
    }
    const active = CustomOrderDisputeStatus.ADMIN_REVIEW;
    const base = {status:active, claimedByAdminId:ownerId,
      claimedAt:new Date('2026-12-25T10:00:00+01:00'),decisionDueAt:null as Date | null,
      claimDueAt:new Date('2026-12-24T10:00:00+01:00')};
    const expected = [
      await seed('legacy Sunday just overdue',{...base,claimedAt:new Date('2026-12-27T09:59:59.999+01:00')}),
      await seed('stored just overdue',{...base,decisionDueAt:new Date(fixed.getTime()-1)}),
      await seed('unclaimed just overdue',{...base,status:CustomOrderDisputeStatus.OPEN,claimedByAdminId:null,claimedAt:null,claimDueAt:new Date(fixed.getTime()-1)}),
    ];
    await seed('legacy Friday exact boundary',base);
    await seed('legacy Sunday exact boundary',{...base,claimedAt:new Date('2026-12-27T10:00:00+01:00')});
    await seed('stored exact boundary',{...base,decisionDueAt:fixed});
    await seed('resolved old',{...base,status:CustomOrderDisputeStatus.RESOLVED,decisionDueAt:new Date(fixed.getTime()-1)});
    await seed('unclaimed future',{...base,status:CustomOrderDisputeStatus.OPEN,claimedByAdminId:null,claimedAt:null,claimDueAt:new Date(fixed.getTime()+1)});
    const where = {AND:[disputeOverdueWhere(fixed),{customOrder:{sourceTitleSnapshot:{contains:marker}}}]};
    const rows = await prisma.customOrderDispute.findMany({where,select:{id:true}});
    expect(rows.map(row=>row.id).sort()).toEqual(expected.sort());
    expect(await prisma.customOrderDispute.count({where})).toBe(expected.length);

    // Live-clock service proof uses dates comfortably either side of now;
    // the exact millisecond/weekend edges above use a fixed timestamp.
    const marker2 = 'relative';
    const past = new Date(Date.now()-24*60*60*1000),future = new Date(Date.now()+24*60*60*1000);
    const legacyPast = new Date(Date.now()-21*24*60*60*1000);
    const baseline = (await disputes.listQueue({ownership:'overdue'},ownerId)).data.counts.overdue;
    const listExpected = [
      await seed(marker2+' claimed stored',{...base,decisionDueAt:past}),
      await seed(marker2+' claimed legacy',{...base,claimedAt:legacyPast,decisionDueAt:null}),
      await seed(marker2+' unclaimed',{...base,status:CustomOrderDisputeStatus.OPEN,claimedByAdminId:null,claimedAt:null,claimDueAt:past}),
    ];
    await seed(marker2+' future',{...base,decisionDueAt:future});
    await seed(marker2+' resolved',{...base,status:CustomOrderDisputeStatus.RESOLVED,decisionDueAt:past});
    const result = await disputes.listQueue({ownership:'overdue',search:marker+' '+marker2},ownerId);
    expect(result.data.items.map(row=>row.id).sort()).toEqual(listExpected.sort());
    expect(result.data.total).toBe(listExpected.length);
    expect(result.data.counts.overdue).toBe(baseline+listExpected.length);
    expect(deniedFetch).not.toHaveBeenCalled();
  },30000);

});
