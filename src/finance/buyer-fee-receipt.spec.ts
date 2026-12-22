import { FinancialDocumentsService } from './financial-documents.service';

describe('Buyer receipt processing fee snapshot', () => {
  const receipt = { paymentAttemptId:'attempt', currency:'NGN', grossAmount:97500, settlementAmount:97500, lineItems:[{label:'Order',amount:97500}] };
  const build = (mode: unknown, existing: unknown = null) => {
    const docs = { findFirst: jest.fn().mockResolvedValue(existing), create: jest.fn().mockImplementation((args) => args.data) };
    const tx = { financialDocument: docs, paymentAttempt: { findUnique: jest.fn().mockResolvedValue({status:'PAID',currency:'NGN',amount:97500,settlementAmount:97500,settlementCurrency:'NGN',requestSnapshot:{customerFeePolicy:mode},responseSnapshot:{providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}}}) } };
    return {service:new FinancialDocumentsService({} as never),tx,docs};
  };
  it('records exact actual amount and fee, while settlement remains at order net', async () => {
    const {service,tx,docs}=build('PAYSTACK_NG_LOCAL_AUTO_PASS_V1');
    await service.issueBuyerReceipt(tx as never,{...receipt,providerFeeBreakdown:{orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}});
    expect(tx.paymentAttempt.findUnique).not.toHaveBeenCalled();
    expect(docs.create.mock.calls[0][0].data).toMatchObject({
      metadataJson:{orderNetAmount:97500,paymentProcessingFee:1586.3,verifiedAmountPaid:99086.3,settlementAmount:97500},
      contentHtml: expect.stringContaining('Payment processing fee'),
    });
    expect(docs.create.mock.calls[0][0].data.grossAmount.toString()).toBe('99086.3');
  });
  it('never adds fees to unmarked historical receipts or rewrites an existing receipt', async () => {
    const legacy=build(null);
    await legacy.service.issueBuyerReceipt(legacy.tx as never,receipt);
    expect(legacy.docs.create.mock.calls[0][0].data.metadataJson.paymentProcessingFee).toBeUndefined();
    const issued=build('PAYSTACK_NG_LOCAL_AUTO_PASS_V1',{id:'existing'});
    expect(await issued.service.issueBuyerReceipt(issued.tx as never,receipt)).toEqual({id:'existing'});
    expect(issued.docs.create).not.toHaveBeenCalled();
  });
});
