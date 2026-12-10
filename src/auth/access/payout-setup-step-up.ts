import type { Prisma } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { AdaptiveActionPolicy } from './adaptive-action-policy';

const PAYOUT_ACCOUNT_SETUP = /^\/store\/payment-account$/;

export function isPayoutAccountSetupRoute(method: string, route: string) {
  if (method === 'GET' || method === 'HEAD') return false;
  return PAYOUT_ACCOUNT_SETUP.test(
    `/${route}`.replace(/\/+/g, '/').replace(/\/$/, ''),
  );
}

export async function brandHasPayoutAccount(
  client: PrismaService | Prisma.TransactionClient,
  brandId: string,
) {
  return Boolean(
    await client.storePaymentAccount.findUnique({
      where: { brandId },
      select: { id: true },
    }),
  );
}

export function relaxFirstTimePayoutSetup(
  policy: AdaptiveActionPolicy,
  method: string,
  route: string,
  hasPayoutAccount: boolean,
): AdaptiveActionPolicy {
  if (policy.sensitivity !== 'CRITICAL_CHANGE') return policy;
  if (hasPayoutAccount) return policy;
  if (!isPayoutAccountSetupRoute(method, route)) return policy;
  return {
    ...policy,
    sensitivity: 'ACCOUNT',
    action: 'brand.payout-account.setup',
  };
}
