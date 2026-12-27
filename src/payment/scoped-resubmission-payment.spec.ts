import { PaymentService } from './payment.service';

const predecessorId='11111111-1111-4111-8111-111111111111';
const oldIntent='22222222-2222-4222-8222-222222222222';
const newIntent='33333333-3333-4333-8333-333333333333';
const buyerId='buyer';
const config={id:'configuration',brandId:'brand',sourceType:'DESIGN',sourceId:'design',title:'Synthetic',brand:{name:'Brand',policy:{shippingRules:{}}}};
const marked={resubmissionPredecessorId:predecessorId,previousOrderId:predecessorId,contactInfo:{},customerName:'Synthetic',measurementValues:{},submissionIdempotencyKey:'new-key'};
function fixture(snapshot:Record<string,unknown>=marked){
  const oldSession={id:'old-session',buyerId,checkoutIntentId:oldIntent,customOrderId:predecessorId,status:'PAID_CONFIRMED',paidConfirmedAt:new Date(0)};
  const prior={id:predecessorId,lane:'TERMINAL',status:'REFUND_IN_PROGRESS',paymentStatus:'PAID',cancelledAt:new Date(1),activatedAt:null,checkoutIntentId:oldIntent,checkoutIntent:{id:oldIntent,buyerId},checkoutSession:oldSession,queueRefunds:[{requestKey:`custom-order:${predecessorId}:cancellation`,kind:'CANCELLATION',breakdownJson:{captureAmount:100,vatAmount:5,deliveryAmount:10,garmentCharge:10,jumpCharge:0,refundAmount:85}}]};
  const session={id:'new-session',buyerId,checkoutIntentId:newIntent,customOrderId:null,status:'SUBMITTED',checkoutIntent:{id:newIntent,configurationId:config.id,requestSnapshotJson:snapshot,buyerPriceSummaryJson:{grandTotal:100},currency:'NGN',expiresAt:new Date(Date.now()+60000),consumedAt:null}};
  const db:any={customOrder:{findFirst:jest.fn(async args=>args.where.id===predecessorId?prior:null),findMany:jest.fn().mockResolvedValue([])},customOrderConfiguration:{findMany:jest.fn().mockResolvedValue([config])},customOrderCheckoutSession:{findMany:jest.fn(async args=>args.where.customOrderId===null?[session]:[oldSession,session])}};
  const service:any=Object.create(PaymentService.prototype);service.prisma=db;
  return {service,db,prior,session};
}
describe('explicit resubmission unified admission and lineage',()=>{
  it('only admits new marked intent after exact predecessor proof, no provider call',async()=>{
    const {service,db}=fixture();const result=await service.loadUnifiedCustomLineDrafts(buyerId);
    expect(result.blocked).toEqual([]);expect(result.lines).toMatchObject([{checkoutIntentId:newIntent,lineTotal:100}]);
    expect(db.customOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({id:predecessorId,buyerId,brandId:'brand',sourceId:'design'})}));
  });
  it('locks predecessor and revalidates exact fresh intent before any attempt is created', async()=>{
    const {service,db,session}=fixture();const result=await service.loadUnifiedCustomLineDrafts(buyerId);
    const line=result.lines[0];
    db.$queryRaw=jest.fn().mockResolvedValue([]);
    db.customOrderCheckoutIntent={findFirst:jest.fn().mockResolvedValue({...session.checkoutIntent,checkoutSession:session})};
    db.customOrderConfiguration.findUnique=jest.fn().mockResolvedValue({...config,isActive:true});
    await expect(service.assertScopedResubmissionAdmission(db,buyerId,line)).resolves.toBeUndefined();
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    db.customOrderCheckoutIntent.findFirst.mockResolvedValue({...session.checkoutIntent,checkoutSession:session,buyerPriceSummaryJson:{grandTotal:101}});
    await expect(service.assertScopedResubmissionAdmission(db,buyerId,line)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
  });
  it('blocks changed or malformed scoped marker rather than treating it as ordinary',async()=>{
    for (const snapshot of [{...marked,previousOrderId:oldIntent},{...marked,resubmissionPredecessorId:null}]) {
      const {service}=fixture(snapshot);const result=await service.loadUnifiedCustomLineDrafts(buyerId);
      expect(result.lines).toEqual([]);expect(result.blocked).toMatchObject([{reason:'CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE'}]);
    }
  });
  it('blocks other active order or post-active refund state at unified admission',async()=>{
    const a=fixture();a.db.customOrder.findMany.mockResolvedValue([{id:'other',status:'IN_PRODUCTION',paymentStatus:'PAID'}]);
    expect((await a.service.loadUnifiedCustomLineDrafts(buyerId)).lines).toEqual([]);
    const b=fixture();Object.assign(b.prior.queueRefunds[0].breakdownJson,{refundKind:'POST_ACTIVE_FULL'});
    expect((await b.service.loadUnifiedCustomLineDrafts(buyerId)).lines).toEqual([]);
  });
  it('leaves ordinary and legacy unmarked admission unchanged and does not query predecessor',async()=>{
    const {service,db}=fixture({previousOrderId:predecessorId});expect((await service.loadUnifiedCustomLineDrafts(buyerId)).lines).toHaveLength(1);expect(db.customOrder.findFirst).not.toHaveBeenCalled();
  });
  it('persists exact marker on unified successor only, preserving same monetary values and legacy shape',()=>{
    const {service,session}=fixture();const params={checkoutSession:{id:'unified-new',buyerId,customerName:'Synthetic',shippingAddressJson:{}},line:{id:'line',itemSnapshotJson:{}},attempt:{paymentMethod:'PAYSTACK',reference:'synthetic-new-reference',confirmedAt:new Date(0)},intent:{...session.checkoutIntent,configurationVersionId:'version'},configuration:config,versionSnapshot:{baseProductionCharge:50,fabricCostPerYard:10,productionLeadDays:1},acceptedAt:new Date(0)};
    const scoped=service.buildUnifiedCustomOrderCreateData(params);
    expect(scoped.predecessorOrderId).toBe(predecessorId);expect(scoped.checkoutIntentId).toBe(newIntent);
    const {resubmissionPredecessorId,...unmarked}=marked;void resubmissionPredecessorId;
    const old=service.buildUnifiedCustomOrderCreateData({...params,intent:{...params.intent,requestSnapshotJson:unmarked}});
    const {predecessorOrderId,...unchanged}=scoped;void predecessorOrderId;
    expect(old).toEqual(unchanged);expect(old).not.toHaveProperty('predecessorOrderId');
    expect(()=>service.buildUnifiedCustomOrderCreateData({...params,intent:{...params.intent,requestSnapshotJson:{...marked,previousOrderId:oldIntent}}})).toThrow('CUSTOM_ORDER_PREDECESSOR_MISMATCH');
  });
});
