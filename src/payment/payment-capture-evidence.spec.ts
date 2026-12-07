import {
  captureMinorUnits,
  classifyAdditionalCapture,
  paystackFeesMinor,
  providerFeeToPost,
  registerCaptureEvidence,
} from './payment-capture-evidence';

describe('payment capture evidence', () => {
  const attempt = {
    id: 'attempt-1',
    reference: 'TH-UC-1',
    provider: 'paystack',
    providerMode: 'live',
    paystackEnvironment: 'test',
    paystackMerchantId: 'merchant-1',
    amount: 145,
    currency: 'NGN',
  };

  it.each<[string, Parameters<typeof classifyAdditionalCapture>[0], string]>([
    ['first late capture', { attemptStatus: 'EXPIRED', alreadyLateCaptured: false, settledTransactionId: null, incomingTransactionId: 'tx-1' }, 'LATE_LIABILITY'],
    ['replay of the paid capture', { attemptStatus: 'PAID', alreadyLateCaptured: false, settledTransactionId: 'tx-1', incomingTransactionId: 'tx-1' }, 'APPLIED'],
    ['second capture on a paid attempt', { attemptStatus: 'PAID', alreadyLateCaptured: false, settledTransactionId: 'tx-1', incomingTransactionId: 'tx-2' }, 'EXCESS_REVIEW'],
    ['second late capture', { attemptStatus: 'EXPIRED', alreadyLateCaptured: true, settledTransactionId: 'tx-1', incomingTransactionId: 'tx-2' }, 'EXCESS_REVIEW'],
    ['replay of the late capture', { attemptStatus: 'EXPIRED', alreadyLateCaptured: true, settledTransactionId: 'tx-1', incomingTransactionId: 'tx-1' }, 'LATE_LIABILITY'],
    ['paid attempt with an empty legacy identifier', { attemptStatus: 'PAID', alreadyLateCaptured: false, settledTransactionId: '', incomingTransactionId: 'tx-2' }, 'UNRESOLVED_REVIEW'],
    ['paid attempt and evidence without an identifier', { attemptStatus: 'PAID', alreadyLateCaptured: false, settledTransactionId: 'tx-1', incomingTransactionId: null }, 'UNRESOLVED_REVIEW'],
  ])('classifies a %s', (_label, input, expected) => {
    expect(classifyAdditionalCapture(input)).toBe(expected);
  });

  it('converts exact minor units and rejects unsafe precision', () => {
    expect(captureMinorUnits(145.5, 'NGN')).toBe(14550n);
    expect(captureMinorUnits('0.001', 'NGN')).toBeNull();
    expect(captureMinorUnits(null, 'NGN')).toBeNull();
  });

  it('writes one scoped row and reports a duplicate as not new', async () => {
    const createMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const tx = { paymentCaptureEvidence: { createMany } } as any;
    const input = {
      attempt,
      providerTransactionId: ' tx-1 ',
      amount: 145,
      currency: 'ngn',
      disposition: 'APPLIED' as const,
      source: 'verify',
    };

    await expect(registerCaptureEvidence(tx, input)).resolves.toBe(true);
    await expect(registerCaptureEvidence(tx, input)).resolves.toBe(false);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          paymentAttemptId: 'attempt-1',
          provider: 'PAYSTACK',
          environment: 'test',
          paystackMerchantId: 'merchant-1',
          providerTransactionId: 'tx-1',
          currency: 'NGN',
          amountMinor: 14500n,
          disposition: 'APPLIED',
        }),
      ],
      skipDuplicates: true,
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['no transaction identifier', { providerTransactionId: '' }],
    ['an unusable amount on both sides', { amount: 'abc', attempt: { ...attempt, amount: 'abc' } }],
  ])('records nothing with %s', async (_label, override) => {
    const createMany = jest.fn();
    const tx = { paymentCaptureEvidence: { createMany } } as any;
    await expect(
      registerCaptureEvidence(tx, {
        attempt,
        providerTransactionId: 'tx-1',
        amount: 145,
        currency: 'NGN',
        disposition: 'LATE_LIABILITY',
        source: 'cron',
        ...override,
      } as any),
    ).resolves.toBe(false);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe('provider fee recognition (PAY-P06-F004)', () => {
  it('reads a non-negative safe integer fee from the provider payload only', () => {
    expect(paystackFeesMinor({ fees: 15050 })).toBe(15050);
    expect(paystackFeesMinor({ fees: '0' })).toBe(0);
    for (const fees of [undefined, null, '', -1, 1.5, 'abc', Number.MAX_SAFE_INTEGER + 2])
      expect(paystackFeesMinor({ fees })).toBeNull();
    for (const data of [null, undefined, 'fees', [{ fees: 10 }]])
      expect(paystackFeesMinor(data)).toBeNull();
  });

  it('posts only a positive Paystack fee below the capture amount in the capture currency', () => {
    expect(
      providerFeeToPost({ provider: 'paystack', feesMinor: 15050, captureAmount: '10000.00', captureCurrency: 'ngn' }),
    ).toEqual({ feeMinor: 15050n, currency: 'NGN' });
    const skipped = [
      { provider: 'flutterwave', feesMinor: 100, captureAmount: '100.00', captureCurrency: 'NGN' },
      { provider: 'paystack', feesMinor: 0, captureAmount: '100.00', captureCurrency: 'NGN' },
      { provider: 'paystack', feesMinor: null, captureAmount: '100.00', captureCurrency: 'NGN' },
      { provider: 'paystack', feesMinor: 10000, captureAmount: '100.00', captureCurrency: 'NGN' },
      { provider: 'paystack', feesMinor: 20000, captureAmount: '100.00', captureCurrency: 'NGN' },
      { provider: 'paystack', feesMinor: 100, captureAmount: '100.00', captureCurrency: 'naira' },
      { provider: 'paystack', feesMinor: 100, captureAmount: null, captureCurrency: 'NGN' },
    ];
    for (const input of skipped) expect(providerFeeToPost(input)).toBeNull();
  });
});
