import { classifyAdaptiveAction } from './adaptive-action-policy';

describe('payout-account owner security policy', () => {
  it('requires exact owner approval to save the initial payout account or update it', () => {
    expect(classifyAdaptiveAction('PATCH', '/store/payment-account', {})).toMatchObject({
      action: 'brand.payout-account.change',
      sensitivity: 'CRITICAL_CHANGE',
      scope: 'BRAND_OWNER',
    });
  });

  it('allows bank listing and owner name lookup before setup', () => {
    expect(classifyAdaptiveAction('GET', '/store/payment-account/banks', {})).toMatchObject({
      sensitivity: 'ACCOUNT',
      scope: 'SELF',
    });
    expect(classifyAdaptiveAction('POST', '/store/payment-account/verify', {})).toMatchObject({
      action: 'brand.payout-account.lookup',
      sensitivity: 'ACCOUNT',
      scope: 'BRAND_OWNER',
    });
  });
});
