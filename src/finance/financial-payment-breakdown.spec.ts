import { FinancialDocumentsService } from './financial-documents.service';

describe('canonical buyer receipt read projection', () => {
  it('preserves stored partial mixed receipt line items and document, adds exact payment-wide disclosure once, and never changes a brand settlement document', async () => {
    const receipt = { id:'rcpt',type:'BUYER_RECEIPT',paymentAttemptId:'attempt',contentHtml:'<h1>Original record</h1>',grossAmount:30000,metadataJson:{lineItems:[{label:'Order',amount:30000}]} };
    const settlement = { id:'settlement',type:'BRAND_SETTLEMENT_STATEMENT',paymentAttemptId:'attempt',contentHtml:'<h1>Settlement</h1>' };
    const attempt = { id:'attempt',reference:'TH-fixture',provider:'PAYSTACK',providerMode:'test',status:'PAID',currency:'NGN',amount:97500,providerTransactionId:'provider-id',
      requestSnapshot:{customerFeePolicy:'PAYSTACK_NG_LOCAL_AUTO_PASS_V1',customerFeeAcceptedAt:'2026-01-01'},
      responseSnapshot:{providerVerificationTransactionId:'provider-id',providerVerificationAmount:99086.3,providerVerificationCurrency:'NGN',providerVerificationFeesMinor:158630,providerCustomerFeeBreakdown:{outcome:'PROVEN',orderNetMinor:9750000,grossMinor:9908630,feeMinor:158630}} };
    const prisma = { financialDocument:{findMany:jest.fn().mockResolvedValue([receipt,settlement]),findUnique:jest.fn().mockResolvedValue(receipt),update:jest.fn()},paymentAttempt:{findMany:jest.fn().mockResolvedValue([attempt])} };
    const service = new FinancialDocumentsService(prisma as any);
    const rows=await service.listDocuments();
    expect(rows[0]).toMatchObject({grossAmount:30000,metadataJson:receipt.metadataJson,paymentBreakdown:{scope:'PAYMENT',transactionNetMinor:9750000,totalDebitedMinor:9908630,processingFeeMinor:158630}});
    expect(rows[1]).toEqual(settlement);
    expect(rows[0].contentHtml).toContain('NGN 99086.30');
    expect(rows[0].contentHtml).toContain('NGN 1586.30');
    expect(receipt.contentHtml).toBe('<h1>Original record</h1>');
    expect(prisma.paymentAttempt.findMany).toHaveBeenCalledTimes(1);
    expect(await service.getDocument('rcpt')).toMatchObject({paymentBreakdown:{totalDebitedMinor:9908630}});
    expect(prisma.financialDocument.update).not.toHaveBeenCalled();
  });
});
