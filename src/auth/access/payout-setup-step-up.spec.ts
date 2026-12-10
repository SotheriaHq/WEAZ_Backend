import {
  brandHasPayoutAccount,
  isPayoutAccountSetupRoute,
  relaxFirstTimePayoutSetup,
} from './payout-setup-step-up';
import type { AdaptiveActionPolicy } from './adaptive-action-policy';

const change: AdaptiveActionPolicy = {
  sensitivity: 'CRITICAL_CHANGE',
  action: 'brand.payout-account.change',
  scope: 'BRAND_OWNER',
  brandId: 'brand-1',
};

describe('first payout account setup', () => {
  it('asks for no verification when the brand has no payout account yet', () => {
    expect(
      relaxFirstTimePayoutSetup(
        change,
        'PATCH',
        '/store/payment-account',
        false,
      ),
    ).toEqual({
      ...change,
      sensitivity: 'ACCOUNT',
      action: 'brand.payout-account.setup',
    });
  });

  it('keeps verification when the brand is changing where its money goes', () => {
    expect(
      relaxFirstTimePayoutSetup(
        change,
        'PATCH',
        '/store/payment-account',
        true,
      ),
    ).toBe(change);
  });

  it('never relaxes a withdrawal or any other critical action', () => {
    const payout: AdaptiveActionPolicy = {
      sensitivity: 'CRITICAL_CHANGE',
      action: 'brand.payout.change',
      scope: 'BRAND_OWNER',
      brandId: 'brand-1',
    };
    expect(
      relaxFirstTimePayoutSetup(
        payout,
        'POST',
        '/brands/:brandId/payouts/request',
        false,
      ),
    ).toBe(payout);
    expect(
      relaxFirstTimePayoutSetup(payout, 'POST', '/auth/change-password', false),
    ).toBe(payout);
    expect(isPayoutAccountSetupRoute('GET', '/store/payment-account')).toBe(
      false,
    );
    expect(isPayoutAccountSetupRoute('PATCH', 'store/payment-account/')).toBe(
      true,
    );
  });

  it('reads the payout account once by brand', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const client = { storePaymentAccount: { findUnique } } as any;
    await expect(brandHasPayoutAccount(client, 'brand-1')).resolves.toBe(false);
    expect(findUnique).toHaveBeenCalledWith({
      where: { brandId: 'brand-1' },
      select: { id: true },
    });
    findUnique.mockResolvedValue({ id: 'account-1' });
    await expect(brandHasPayoutAccount(client, 'brand-1')).resolves.toBe(true);
  });
});
