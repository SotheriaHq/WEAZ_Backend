import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';
import {
  classifyPaystackTransaction,
  evidenceAttemptStatus,
  evidenceNeedsReview,
} from './paystack-evidence';
import { minimalPaystackReceipt, paystackEventFamily } from './paystack-event-policy';
import {
  approvedPaystackHostedUrl,
  isDefinitiveProviderRejection,
  isPaystackTransactionNotFound,
} from './paystack-transport';
import {
  WEBHOOK_RECEIPT_MAX_ATTEMPTS,
  safeProcessingError,
  webhookReceiptRetryDelayMs,
  webhookReceiptRetryPlan,
} from './webhook-receipt-retry';
import { paymentWebhookJobId } from '../queue/webhook-events.queue.service';

describe('Paystack webhook and evidence policy', () => {
  const expected = {
    reference: 'TH-UC-1',
    currency: 'NGN',
    amount: 145,
    environment: 'test',
  };
  const success = {
    reference: 'TH-UC-1',
    domain: 'test',
    status: 'success',
    id: 4411,
    currency: 'NGN',
    amount: 14500,
  };

  it('confirms only exact provider evidence', () => {
    const verdict = classifyPaystackTransaction(success, expected);
    expect(verdict.outcome).toBe('CONFIRMED');
    expect(verdict.transactionId).toBe('4411');
    expect(evidenceAttemptStatus(verdict.outcome)).toBe('PAID');
  });

  it('retains exact discrepancy evidence without treating a gross overpayment as paid', () => {
    const data = { ...success, amount: 9908630, requested_amount: 9750000, fees: 158630 };
    const verdict = classifyPaystackTransaction(data, { ...expected, amount: '97500.00' });
    expect(verdict).toMatchObject({ outcome: 'DISCREPANCY', reasons: ['OVERPAID'], requestedMinor: 9750000, providerFeeMinor: 158630 });
    expect(evidenceAttemptStatus(verdict.outcome)).toBe('PROCESSING');
    expect(minimalPaystackReceipt({event: 'charge.success', data})).toMatchObject({data: {requested_amount: 9750000, fees: 158630}});
    const invalidReceipt = minimalPaystackReceipt({event:'charge.success',data:{...data,requested_amount:'untrusted text',fees:'1e5'}});
    expect(invalidReceipt.data).not.toHaveProperty('requested_amount');
    expect(invalidReceipt.data).not.toHaveProperty('fees');
  });

  it('accepts only a policy-bound authenticated buyer-funded fee proof, preserving exact identity and net', () => {
    const data = { ...success, amount: 9908630, requested_amount: 9750000, fees: 158630, channel: 'card', authorization: {country_code: 'NG'} };
    const expectation = { ...expected, amount: '97500.00', customerFeePolicy: PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY };
    const verdict = classifyPaystackTransaction(data, expectation);
    expect(verdict.outcome).toBe('CONFIRMED');
    expect(verdict.customerFeeProof).toEqual({outcome: 'PROVEN', orderNetMinor: 9750000, grossMinor: 9908630, feeMinor: 158630});
    expect(evidenceAttemptStatus(verdict.outcome)).toBe('PAID');
    for (const changed of [{ reference: 'other' }, { domain: 'live' }, { currency: 'USD' }, { fees: null }, { requested_amount: null }, { amount: 9908631 }, { amount: 9750000 }]) {
      expect(evidenceAttemptStatus(classifyPaystackTransaction({...data, ...changed}, expectation).outcome)).toBe('PROCESSING');
    }
    expect(classifyPaystackTransaction(data, {...expectation, customerFeePolicy: null}).outcome).toBe('DISCREPANCY');
  });

  it.each([
    [{ ...success, reference: 'TH-UC-2' }, 'DISCREPANCY', 'REFERENCE_MISMATCH'],
    [{ ...success, domain: 'live' }, 'DISCREPANCY', 'ENVIRONMENT_MISMATCH'],
    [{ ...success, currency: 'USD' }, 'DISCREPANCY', 'CURRENCY_MISMATCH'],
    [{ ...success, amount: 14499 }, 'DISCREPANCY', 'UNDERPAID'],
    [{ ...success, amount: 14501 }, 'DISCREPANCY', 'OVERPAID'],
    [{ ...success, amount: 145.5 }, 'INCOMPLETE', 'INVALID_AMOUNT'],
    [{ ...success, amount: Number.MAX_SAFE_INTEGER + 2 }, 'INCOMPLETE', 'INVALID_AMOUNT'],
    [{ ...success, id: undefined }, 'INCOMPLETE', 'MISSING_TRANSACTION_ID'],
    [{ ...success, domain: undefined }, 'INCOMPLETE', 'MISSING_DOMAIN'],
    [{ ...success, currency: undefined }, 'INCOMPLETE', 'MISSING_CURRENCY'],
  ])('flags contradicted or incomplete success %#', (data, outcome, reason) => {
    const verdict = classifyPaystackTransaction(data, expected);
    expect(verdict.outcome).toBe(outcome);
    expect(verdict.reasons).toContain(reason);
    expect(evidenceNeedsReview(verdict.outcome)).toBe(true);
    expect(evidenceAttemptStatus(verdict.outcome)).toBe('PROCESSING');
  });

  it('binds saved-card success to the stored authorization signature', () => {
    const bound = { ...expected, authorizationSignature: 'SIG_A' };
    expect(classifyPaystackTransaction(success, bound).reasons).toContain(
      'MISSING_AUTHORIZATION_SIGNATURE',
    );
    expect(
      classifyPaystackTransaction(
        { ...success, authorization: { signature: 'SIG_B' } },
        bound,
      ).outcome,
    ).toBe('DISCREPANCY');
    expect(
      classifyPaystackTransaction(
        { ...success, authorization: { signature: 'SIG_A' } },
        bound,
      ).outcome,
    ).toBe('CONFIRMED');
  });

  it('maps non-success statuses without trusting amounts', () => {
    expect(classifyPaystackTransaction({ ...success, status: 'failed', amount: 1 }, expected).outcome).toBe('FAILED');
    expect(classifyPaystackTransaction({ ...success, status: 'reversed' }, expected).outcome).toBe('FAILED');
    expect(classifyPaystackTransaction({ ...success, status: 'abandoned' }, expected).outcome).toBe('CANCELLED');
    expect(classifyPaystackTransaction({ ...success, status: 'ongoing' }, expected).outcome).toBe('PENDING');
    expect(classifyPaystackTransaction(null, expected).outcome).toBe('INCOMPLETE');
  });

  it('classifies event families and refuses unknown events', () => {
    expect(paystackEventFamily('charge.success')).toBe('CHARGE_SUCCESS');
    expect(paystackEventFamily(' Charge.Dispute.Resolve ')).toBe('DISPUTE');
    expect(paystackEventFamily('refund.processed')).toBe('REFUND');
    expect(paystackEventFamily('transfer.success')).toBe('TRANSFER');
    expect(paystackEventFamily('customeridentification.failed')).toBe('IDENTITY');
    for (const event of ['charge.failed', 'subscription.create', 'refund.', 'charge.dispute.other', 42, null]) {
      expect(paystackEventFamily(event)).toBe('UNSUPPORTED');
    }
  });

  it('stores only scalar receipt fields and drops authorization and customer data', () => {
    const receipt = minimalPaystackReceipt({
      event: 'charge.success',
      data: {
        ...success,
        authorization: { authorization_code: 'AUTH_x', signature: 'SIG_x', last4: '4081' },
        customer: { email: 'buyer@example.test', phone: '0800' },
        metadata: { note: 'x' },
        gateway_response: 'Approved',
        reference: 'r'.repeat(500),
        transaction: { id: 9, reference: 'TH-UC-1', customer: { email: 'x@example.test' } },
      },
    });
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toMatch(/AUTH_x|SIG_x|buyer@example|metadata|gateway_response|x@example/);
    expect((receipt.data as any).reference).toHaveLength(200);
    expect((receipt.data as any).transaction).toEqual({ id: 9, reference: 'TH-UC-1' });
    expect(receipt.receiptVersion).toBe(2);
  });

  it('backs off with bounded jitter and stops at review', () => {
    expect(webhookReceiptRetryDelayMs(1, () => 0)).toBe(48_000);
    expect(webhookReceiptRetryDelayMs(1, () => 1)).toBe(72_000);
    expect(webhookReceiptRetryDelayMs(30, () => 0.5)).toBe(3_600_000);
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(webhookReceiptRetryPlan(1, now, () => 0.5)).toEqual({
      nextAttemptAt: new Date(now.getTime() + 60_000),
      reviewRequiredAt: null,
    });
    expect(webhookReceiptRetryPlan(WEBHOOK_RECEIPT_MAX_ATTEMPTS, now)).toEqual({
      nextAttemptAt: null,
      reviewRequiredAt: now,
    });
  });

  it('redacts provider keys from stored processing errors', () => {
    const message = safeProcessingError(new Error(`bad sk_test_${'a'.repeat(40)} whsec_abc ${'x'.repeat(900)}`));
    expect(message).not.toMatch(/sk_test_a|whsec_abc/);
    expect(message.length).toBeLessThanOrEqual(500);
  });

  it('accepts only Paystack hosted HTTPS checkout URLs', () => {
    expect(approvedPaystackHostedUrl('https://checkout.paystack.com/abc')).toBe('https://checkout.paystack.com/abc');
    for (const url of [
      'http://checkout.paystack.com/abc',
      'https://checkout.paystack.com.evil.test/abc',
      'https://user:pass@checkout.paystack.com/abc',
      'https://checkout.paystack.com:8443/abc',
      'javascript:alert(1)',
      `https://checkout.paystack.com/${'a'.repeat(2100)}`,
      42,
    ]) {
      expect(approvedPaystackHostedUrl(url)).toBeNull();
    }
  });

  it('separates definitive rejections and missing references from transient failures', () => {
    expect(isDefinitiveProviderRejection(400, { status: false })).toBe(true);
    expect(isDefinitiveProviderRejection(429, { status: false })).toBe(false);
    expect(isDefinitiveProviderRejection(408, { status: false })).toBe(false);
    expect(isDefinitiveProviderRejection(502, { status: false })).toBe(false);
    expect(isDefinitiveProviderRejection(400, {})).toBe(false);
    expect(isPaystackTransactionNotFound(400, { status: false, message: 'Transaction reference not found' })).toBe(true);
    expect(isPaystackTransactionNotFound(400, { status: false, message: 'Invalid key' })).toBe(false);
    expect(isPaystackTransactionNotFound(500, { status: false, message: 'Transaction reference not found' })).toBe(false);
  });

  it('builds BullMQ job ids without colons and stable per receipt key', () => {
    const key = 'test:business:PAYSTACK:charge.success:TH-UC-1:4411';
    const id = paymentWebhookJobId(key);
    expect(id).toMatch(/^payment-[a-f0-9]{48}$/);
    expect(id).not.toContain(':');
    expect(paymentWebhookJobId(key)).toBe(id);
    expect(paymentWebhookJobId(`${key}x`)).not.toBe(id);
  });
});
