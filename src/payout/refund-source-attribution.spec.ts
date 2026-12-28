import { refundAdjustedPayoutSources } from './refund-source-attribution';

const date = new Date('2026-01-01T00:00:00Z');
const credit = (id: string, orderId: string, amount: number, reserved: number, stage: string, custom = false, balanceAfter = amount) => ({
  id, amount, createdAt: date, balanceAfter, account:{code:'BRAND_WALLET:brand',currency:'NGN',type:'LIABILITY'},
  transaction: { referenceType: custom ? 'CustomOrder' : 'Order', referenceId: orderId,
    idempotencyKey: `ledger:${custom ? 'custom-order' : 'order'}:${orderId}:${stage}_release`, type: 'ESCROW_RELEASE' },
  payoutSourceAllocations: reserved ? [{ amount: reserved }] : [],
});
const hold = (id: string, first: number, final: number, status = 'RELEASED') => ({
  id: `${id}-hold`, orderId: id, status, refundedAt: status === 'REFUNDED' ? date : null,
  firstReleasedAt: first ? date : null, firstReleaseNetAmount: first,
  secondReleasedAt: final ? date : null, secondReleaseNetAmount: final,
});
const recovery = (id: string, amount: number, custom = false) => ({
  orderId: custom ? null : id, customOrderId: custom ? id : null, amount, currency: 'NGN',
});
const allocation = (id: string, allocationType: string, netBrandAmount: number, status = 'PAYOUT_ELIGIBLE') => ({
  customOrderId: id, allocationType, netBrandAmount, status,
});
const fixture = (holds: any[], allocations: any[], adjustments: any[], position: number, priorPayouts: any[] = []) => ({
  escrowHold: { findMany: jest.fn().mockResolvedValue(holds) },
  customOrderLedgerAllocation: { findMany: jest.fn().mockResolvedValue(allocations) },
  brandBalanceAdjustment: { findMany: jest.fn().mockResolvedValue(adjustments) },
  payout: { findMany: jest.fn().mockResolvedValue(priorPayouts) },
  $queryRaw: jest.fn().mockResolvedValue([{ released: position, reserved: 0, paidOut: 0, manualNetDebit: 0 }]),
});
const amountMap = (map: Map<string, any> | null) => Object.fromEntries(
  [...(map ?? new Map()).entries()].map(([id, amount]) => [id, amount.available.toFixed(2)]),
);
describe('refund-adjusted payout source attribution', () => {
  it('does not alter existing allocator selection for a brand without refund debt', async () => {
    const tx = fixture([], [], [], 0);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',[],new Set(),10)).resolves.toBeNull();
    expect(tx.escrowHold.findMany).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('caps fully refunded standard sources and consumes later recoveries exactly once', async () => {
    const tx = fixture([hold('old',0,900,'REFUNDED'),hold('next',0,450),hold('final',108,252)],[],[
      { orderId:'old',customOrderId:null,amount:900,recoveredAmount:900,recoveries:[recovery('old',200),recovery('next',450),recovery('final',250)] },
    ],0,[{amount:700,ledgerSourceAllocations:[{ledgerEntryId:'old',amount:700,currency:'NGN',escrowHoldId:'old-hold',releaseStage:'FINAL_PORTION'}]}]);
    const credits=[credit('old','old',900,700,'final'),credit('next','next',450,0,'final',false,-250),
      credit('final-ship','final',108,0,'shipment',false,-142),credit('final-last','final',252,0,'final',false,110)];
    const result=await refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),110);
    expect(result?.get('final-last')).toMatchObject({escrowHoldId:'final-hold',releaseStage:'FINAL_PORTION'});
    expect(amountMap(result)).toEqual({'old':'0.00','next':'0.00','final-ship':'0.00','final-last':'110.00'});
    expect(tx.brandBalanceAdjustment.findMany).toHaveBeenCalledWith(expect.objectContaining({where:{brandId:'brand',currency:'NGN',type:'REFUND_CLAWBACK'}}));
    const used=credits.map(row => row.id==='final-last' ? {...row,payoutSourceAllocations:[{amount:60}]} : row);
    tx.payout.findMany.mockResolvedValueOnce([
      {amount:700,ledgerSourceAllocations:[{ledgerEntryId:'old',amount:700,currency:'NGN',escrowHoldId:'old-hold',releaseStage:'FINAL_PORTION'}]},
      {amount:60,ledgerSourceAllocations:[{ledgerEntryId:'final-last',amount:60,currency:'NGN',escrowHoldId:'final-hold',releaseStage:'FINAL_PORTION'}]},
    ]);
    expect(amountMap(await refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',used,new Set(),50))['final-last']).toBe('50.00');
  });

  it('uses reduced current custom stage amounts for partial refunds, not original credits', async () => {
    const tx=fixture([],[allocation('custom','BRAND_ACCEPTANCE_PORTION',60),allocation('custom','FINAL_COMPLETION_PORTION',50)],[
      {orderId:null,customOrderId:'custom',amount:40,recoveredAmount:40,recoveries:[recovery('custom',40,true)]},
    ],0,[{amount:20,ledgerSourceAllocations:[{ledgerEntryId:'a',amount:20,currency:'NGN',escrowHoldId:null,releaseStage:null}]}]);
    const credits=[credit('a','custom',100,20,'acceptance',true),credit('b','custom',50,0,'final',true)];
    expect(amountMap(await refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),90))).toEqual({a:'40.00',b:'50.00'});
  });

  it('fails closed without choosing unrelated earnings when a self-labelled recovery is not explained', async () => {
    const tx=fixture([hold('old',0,900,'REFUNDED'),hold('other',0,200)],[],[
      {orderId:'old',customOrderId:null,amount:900,recoveredAmount:300,recoveries:[recovery('old',300)]},
    ],0,[{amount:700,ledgerSourceAllocations:[{ledgerEntryId:'old',amount:700,currency:'NGN',escrowHoldId:'old-hold',releaseStage:'FINAL_PORTION'}]}]);
    const credits=[credit('old','old',900,700,'final'),credit('other','other',200,0,'final')];
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('fails closed on a duplicate release stage or missing authoritative hold', async () => {
    const tx=fixture([hold('old',0,100)],[],[{orderId:'old',customOrderId:null,amount:100,recoveredAmount:0,recoveries:[]}],0);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',[credit('a','old',100,0,'final'),credit('b','old',100,0,'final')],new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',[credit('b','missing',100,0,'final')],new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('rejects a recovery trigger that is not backed by that credit wallet trace, even if aggregate totals would match', async () => {
    const tx=fixture([hold('old',0,100,'REFUNDED'),hold('a',0,100),hold('b',0,100)],[],[
      {orderId:'old',customOrderId:null,amount:100,recoveredAmount:100,recoveries:[recovery('b',100)]},
    ],0);
    const credits=[credit('old','old',100,0,'final'),credit('a','a',100,0,'final',false,0),credit('b','b',100,0,'final',false,100)];
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('rejects incomplete, mis-staged or double-used prior payout allocations', async () => {
    const old={orderId:'old',customOrderId:null,amount:100,recoveredAmount:100,recoveries:[recovery('new',100)]};
    const credits=[credit('old','old',100,0,'final'),credit('new','new',200,150,'final',false,100)];
    const tx=fixture([hold('old',0,100,'REFUNDED'),hold('new',0,200)],[],[old],0,[
      {amount:150,ledgerSourceAllocations:[{ledgerEntryId:'new',amount:150,currency:'NGN',escrowHoldId:'new-hold',releaseStage:'FINAL_PORTION'}]},
    ]);
    // Prior allocation + actual recovery would consume the same credit twice.
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),10)).rejects.toThrow('Payout source attribution requires reconciliation');
    tx.payout.findMany.mockResolvedValueOnce([{amount:150,ledgerSourceAllocations:[]}]);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),10)).rejects.toThrow('Payout source attribution requires reconciliation');
    tx.payout.findMany.mockResolvedValueOnce([{amount:150,ledgerSourceAllocations:[{ledgerEntryId:'new',amount:150,currency:'NGN',escrowHoldId:'new-hold',releaseStage:'SHIPMENT_PORTION'}]}]);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),10)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('does not infer recovery from stage timestamp order or an unrelated wallet', async () => {
    const tx=fixture([hold('old',0,100,'REFUNDED'),hold('new',40,110)],[],[
      {orderId:'old',customOrderId:null,amount:100,recoveredAmount:100,recoveries:[recovery('new',100)]},
    ],0);
    const credits=[
      credit('old','old',100,0,'final'),
      {...credit('ship','new',40,0,'shipment',false,-60),createdAt:new Date('2026-01-02')},
      {...credit('last','new',110,0,'final',false,50),createdAt:new Date('2026-01-01')},
    ];
    expect(amountMap(await refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),50))).toEqual({old:'0.00',ship:'0.00',last:'50.00'});
    const wrong=credits.map(row=>row.id==='last'?{...row,account:{...row.account,currency:'USD'}}:row);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',wrong,new Set(),50)).rejects.toThrow('Payout source attribution requires reconciliation');
    const missing=credits.map(row=>row.id==='last'?{...row,balanceAfter:null}:row);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',missing as any,new Set(),50)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('rejects missing donor proof even when cap and aggregate otherwise match', async()=>{
    const tx=fixture([hold('old',0,100,'REFUNDED'),hold('new',0,150)],[],[
      {orderId:'old',customOrderId:null,amount:100,recoveredAmount:0,recoveries:[]},
    ],0);
    const credits=[credit('old','old',100,0,'final'),credit('new','new',150,0,'final',false,50)];
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),150)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('rejects a missing current eligible ledger credit even if aggregate coincidentally reconciles', async()=>{
    const tx=fixture([hold('old',0,100,'REFUNDED'),hold('present',0,100),hold('missing',0,100)],[],[
      {orderId:'old',customOrderId:null,amount:100,recoveredAmount:0,recoveries:[]},
    ],0);
    const credits=[credit('old','old',100,0,'final'),credit('present','present',100,0,'final')];
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('does not restore waived refund capacity and rejects inconsistent recovery totals', async()=>{
    const waived={orderId:'old',customOrderId:null,status:'WAIVED',amount:100,recoveredAmount:100,recoveries:[recovery('old',100)]};
    const tx=fixture([hold('old',0,100,'REFUNDED'),hold('new',0,50)],[],[waived],0);
    const credits=[credit('old','old',100,0,'final'),credit('new','new',50,0,'final')];
    expect(amountMap(await refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),50))).toEqual({old:'0.00',new:'50.00'});
    tx.brandBalanceAdjustment.findMany.mockResolvedValueOnce([{...waived,recoveredAmount:90}]);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),50)).rejects.toThrow('Payout source attribution requires reconciliation');
    tx.brandBalanceAdjustment.findMany.mockResolvedValueOnce([{...waived,amount:110}]);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN','new-payout',credits,new Set(),50)).rejects.toThrow('Payout source attribution requires reconciliation');
  });
});
