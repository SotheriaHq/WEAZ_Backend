import { assertScopedResubmission, readScopedResubmissionMarker, readSubmittedScopedResubmissionMarker, scopedResubmissionPreviewHash } from './scoped-resubmission';

const predecessorId='11111111-1111-4111-8111-111111111111';
const buyerId='22222222-2222-4222-8222-222222222222';
const oldIntentId='33333333-3333-4333-8333-333333333333';
const oldSessionId='44444444-4444-4444-8444-444444444444';
const nextIntentId='55555555-5555-4555-8555-555555555555';
const scope={predecessorId,buyerId,brandId:'brand',sourceType:'DESIGN' as const,sourceId:'design'};
function fixture(){
  const linked={id:oldSessionId,buyerId,checkoutIntentId:oldIntentId,customOrderId:predecessorId,status:'PAID_CONFIRMED',paidConfirmedAt:new Date(0)};
  const prior={id:predecessorId,lane:'TERMINAL',status:'REFUND_IN_PROGRESS',paymentStatus:'PAID',cancelledAt:new Date(1),activatedAt:null,checkoutIntentId:oldIntentId,checkoutIntent:{id:oldIntentId,buyerId},checkoutSession:linked,queueRefunds:[{requestKey:`custom-order:${predecessorId}:cancellation`,kind:'CANCELLATION',breakdownJson:{captureAmount:100,vatAmount:5,deliveryAmount:10,garmentCharge:10,jumpCharge:0,refundAmount:85}}]};
  const db:any={customOrder:{findFirst:jest.fn().mockResolvedValueOnce(prior).mockResolvedValue(null),findMany:jest.fn().mockResolvedValue([])},customOrderConfiguration:{findMany:jest.fn().mockResolvedValue([{id:'configuration'}])},customOrderCheckoutSession:{findMany:jest.fn().mockResolvedValue([linked])}};
  return {prior,linked,db};
}

describe('explicit waiting cancellation resubmission proof',()=>{
  it.each([['REFUND_IN_PROGRESS','PAID'],['CLOSED','REFUNDED']])('allows exact waiting cancellation %s with separate new intent',async(status,paymentStatus)=>{
    const {prior,db}=fixture();prior.status=status;prior.paymentStatus=paymentStatus;
    await expect(assertScopedResubmission(db,{...scope,checkoutIntentId:nextIntentId})).resolves.toEqual({predecessorId,oldIntentId,oldSessionId});
    expect(db.customOrder.findFirst.mock.calls[0][0].where).toEqual({id:predecessorId,buyerId,brandId:'brand',sourceType:'DESIGN',sourceId:'design'});
    expect(db.customOrder.findFirst.mock.calls[1][0].where).toEqual({predecessorOrderId:predecessorId});
  });
  it.each([{lane:'ACTIVE'},{cancelledAt:null},{activatedAt:new Date(0)},{status:'DISPUTED'},{paymentStatus:'PENDING'},{queueRefunds:[]},{checkoutIntentId:null},{checkoutSession:null}])('rejects unsafe predecessor %j',async(change)=>{
    const {prior,db}=fixture();Object.assign(prior,change);
    await expect(assertScopedResubmission(db,scope)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
    expect(db.customOrderCheckoutSession.findMany).not.toHaveBeenCalled();
  });
  it('denies post-active full cancellation even if activation timestamp is absent',async()=>{
    const {prior,db}=fixture();Object.assign(prior.queueRefunds[0].breakdownJson,{refundKind:'POST_ACTIVE_FULL'});
    await expect(assertScopedResubmission(db,scope)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
  });
  it('denies mismatching or non-finalized old session and reuse of old intent',async()=>{
    for(const edit of [{status:'SUBMITTED'},{buyerId:'another'},{checkoutIntentId:'different'},{paidConfirmedAt:null}]){
      const {linked,db}=fixture();Object.assign(linked,edit);
      await expect(assertScopedResubmission(db,scope)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
    }
    const {db}=fixture();await expect(assertScopedResubmission(db,{...scope,checkoutIntentId:oldIntentId})).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
  });
  it('rejects a prior successor even if that successor later completed',async()=>{
    const {db}=fixture();db.customOrder.findFirst.mockResolvedValue({id:'successor'});
    await expect(assertScopedResubmission(db,scope)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_ALREADY_USED');
  });
  it.each(['IN_PRODUCTION','REFUND_IN_PROGRESS','PENDING_PAYMENT','DISPUTED','CLOSED'])('does not exempt other order %s',async status=>{
    const {db}=fixture();db.customOrder.findMany.mockResolvedValue([{id:'other',status,paymentStatus:'PAID'}]);
    await expect(assertScopedResubmission(db,scope)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_DUPLICATE');
  });
  it('rejects another bag line but admits exact current unplaced intent only',async()=>{
    const f=fixture();f.db.customOrderCheckoutSession.findMany.mockResolvedValue([f.linked,{id:'new-session',checkoutIntentId:nextIntentId,customOrderId:null,status:'SUBMITTED'}]);
    await expect(assertScopedResubmission(f.db,scope)).rejects.toThrow('CUSTOM_ORDER_RESUBMISSION_DUPLICATE');
    f.db.customOrder.findFirst.mockResolvedValueOnce(f.prior);
    await expect(assertScopedResubmission(f.db,{...scope,checkoutIntentId:nextIntentId})).resolves.toMatchObject({predecessorId});
  });
  it('never treats absent/wrong actor predecessor as eligible',async()=>{
    const {db}=fixture();db.customOrder.findFirst.mockReset().mockResolvedValue(null);
    await expect(assertScopedResubmission(db,scope)).rejects.toThrow('Cancelled source order not found');
  });
  it('keeps marker absent for ordinary and legacy requests; rejects malformed or mismatched marker',()=>{
    expect(readScopedResubmissionMarker({previousOrderId:predecessorId})).toBeNull();
    expect(readSubmittedScopedResubmissionMarker({resubmissionPredecessorId:predecessorId,previousOrderId:predecessorId})).toBe(predecessorId);
    expect(()=>readScopedResubmissionMarker({resubmissionPredecessorId:null})).toThrow('CUSTOM_ORDER_PREDECESSOR_MISMATCH');
    expect(()=>readSubmittedScopedResubmissionMarker({resubmissionPredecessorId:predecessorId,previousOrderId:nextIntentId})).toThrow('CUSTOM_ORDER_PREDECESSOR_MISMATCH');
    expect(scopedResubmissionPreviewHash(buyerId,predecessorId)).not.toBe(scopedResubmissionPreviewHash(buyerId,nextIntentId));
    expect(scopedResubmissionPreviewHash(buyerId,predecessorId)).toBe(scopedResubmissionPreviewHash(buyerId,predecessorId));
  });
});
