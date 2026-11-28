import { Prisma } from '@prisma/client';
import { MarketCatalogViewer } from '../catalog/market-catalog-scope';
import {
  MARKET_PERSONAL_REQUIRED_RETENTION_HOURS,
  marketActivationState,
  marketRetentionMode,
} from '../intelligence/market-intelligence.contracts';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export interface PipelinePersonalState {
  readonly retentionHours: number;
  readonly personalEnabled: boolean;
  readonly personalViewerId?: string;
}

/**
 * Whether this request may receive personal sections (WP11). True only in the
 * R2 retention mode, for a signed-in, active shopper who has not chosen
 * "Don't personalise" and has confirmed they are 18 or over (owner L5).
 * In R1 (the default) this returns the old fixed values without a query.
 */
export async function readPipelinePersonalState(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  viewer: MarketCatalogViewer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PipelinePersonalState> {
  const retentionHours =
    marketRetentionMode(env) === 'R2'
      ? MARKET_PERSONAL_REQUIRED_RETENTION_HOURS
      : 24;
  const userId = viewer.userId;
  if (!marketActivationState(env).personal || !userId || !uuid.test(userId))
    return { retentionHours, personalEnabled: false };
  const [row] = await tx.$queryRaw<{ eligible: boolean }[]>`
    SELECT EXISTS(SELECT 1 FROM "User" shopper
      JOIN "UserProfile" profile ON profile."userId"=shopper."_id"
      WHERE shopper."_id"=${userId}::uuid AND shopper.status='ACTIVE'
        AND shopper."deactivatedAt" IS NULL AND profile."marketPersonalization"
        AND profile."marketAdultConfirmedAt" IS NOT NULL) AS eligible`;
  return row?.eligible === true
    ? { retentionHours, personalEnabled: true, personalViewerId: userId }
    : { retentionHours, personalEnabled: false };
}
