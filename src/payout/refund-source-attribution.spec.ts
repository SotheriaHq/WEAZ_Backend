import { refundAdjustedPayoutSources } from './refund-source-attribution';

const date = new Date('2026-01-01T00:00:00Z');
const credit = (id: string, orderId: string, amount: number, reserved: number, stage: string, custom = false) => ({
  id, amount, createdAt: date,
  transaction: { referenceType: custom ? 'CustomOrder' : 'Order', referenceId: orderId,
    idempotencyKey: `ledger:${custom ? 'custom-order' : 'order'}:${orderId}:${stage}_release`, type: 'ESCROW_RELEASE' },
  payoutSourceAllocations: reserved ? [{ amount: reserved }] : [],
});
const hold = (id: string, first: number, final: number, status = 'RELEASED') => ({
  orderId: id, status, refundedAt: status === 'REFUNDED' ? date : null,
  firstReleasedAt: first ? date : null, firstReleaseNetAmount: first,
  secondReleasedAt: final ? date : null, secondReleaseNetAmount: final,
});
const recovery = (id: string, amount: number, custom = false) => ({
  orderId: custom ? null : id, customOrderId: custom ? id : null, amount, currency: 'NGN',
});
const allocation = (id: string, allocationType: string, netBrandAmount: number, status = 'PAYOUT_ELIGIBLE') => ({
  customOrderId: id, allocationType, netBrandAmount, status,
});
const fixture = (holds: any[], allocations: any[], adjustments: any[], position: number) => ({
  escrowHold: { findMany: jest.fn().mockResolvedValue(holds) },
  customOrderLedgerAllocation: { findMany: jest.fn().mockResolvedValue(allocations) },
  brandBalanceAdjustment: { findMany: jest.fn().mockResolvedValue(adjustments) },
  $queryRaw: jest.fn().mockResolvedValue([{ released: position, reserved: 0, paidOut: 0, manualNetDebit: 0 }]),
});
const amountMap = (map: Map<string, any> | null) => Object.fromEntries(
  [...(map ?? new Map()).entries()].map(([id, amount]) => [id, amount.toFixed(2)]),
);
describe('refund-adjusted payout source attribution', () => {
  it('does not alter existing allocator selection for a brand without refund debt', async () => {
    const tx = fixture([], [], [], 0);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN',[],new Set(),10)).resolves.toBeNull();
    expect(tx.escrowHold.findMany).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('caps fully refunded standard sources and consumes later recoveries exactly once', async () => {
    const tx = fixture([hold('old',0,900,'REFUNDED'),hold('next',0,450),hold('final',108,252)],[],[
      { orderId:'old',customOrderId:null,recoveries:[recovery('old',200),recovery('next',450),recovery('final',250)] },
    ],0);
    const credits=[credit('old','old',900,700,'final'),credit('next','next',450,0,'final'),
      credit('final-ship','final',108,0,'shipment'),credit('final-last','final',252,0,'final')];
    const result=await refundAdjustedPayoutSources(tx as any,'brand','NGN',credits,new Set(),110);
    expect(amountMap(result)).toEqual({'old':'0.00','next':'0.00','final-ship':'0.00','final-last':'110.00'});
    expect(tx.brandBalanceAdjustment.findMany).toHaveBeenCalledWith(expect.objectContaining({where:{brandId:'brand',currency:'NGN',type:'REFUND_CLAWBACK',status:{not:'WAIVED'}}}));
    const used=credits.map(row => row.id==='final-last' ? {...row,payoutSourceAllocations:[{amount:60}]} : row);
    expect(amountMap(await refundAdjustedPayoutSources(tx as any,'brand','NGN',used,new Set(),50))['final-last']).toBe('50.00');
  });

  it('uses reduced current custom stage amounts for partial refunds, not original credits', async () => {
    const tx=fixture([],[allocation('custom','BRAND_ACCEPTANCE_PORTION',60),allocation('custom','FINAL_COMPLETION_PORTION',50)],[
      {orderId:null,customOrderId:'custom',recoveries:[recovery('custom',40,true)]},
    ],0);
    const credits=[credit('a','custom',100,20,'acceptance',true),credit('b','custom',50,0,'final',true)];
    expect(amountMap(await refundAdjustedPayoutSources(tx as any,'brand','NGN',credits,new Set(),90))).toEqual({a:'40.00',b:'50.00'});
  });

  it('fails closed without choosing unrelated earnings when a self-labelled recovery is not explained', async () => {
    const tx=fixture([hold('old',0,900,'REFUNDED'),hold('other',0,200)],[],[
      {orderId:'old',customOrderId:null,recoveries:[recovery('old',300)]},
    ],0);
    const credits=[credit('old','old',900,700,'final'),credit('other','other',200,0,'final')];
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN',credits,new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
  });

  it('fails closed on a duplicate release stage or missing authoritative hold', async () => {
    const tx=fixture([hold('old',0,100)],[],[{orderId:'old',customOrderId:null,recoveries:[]}],0);
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN',[credit('a','old',100,0,'final'),credit('b','old',100,0,'final')],new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
    await expect(refundAdjustedPayoutSources(tx as any,'brand','NGN',[credit('b','missing',100,0,'final')],new Set(),100)).rejects.toThrow('Payout source attribution requires reconciliation');
  });
});
