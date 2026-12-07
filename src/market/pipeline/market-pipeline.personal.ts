import { Prisma } from '@prisma/client';
import { MarketCatalogViewer } from '../catalog/market-catalog-scope';
import {
  MARKET_PERSONAL_REQUIRED_RETENTION_HOURS,
  marketActivationState,
  marketRetentionMode,
} from '../intelligence/market-intelligence.contracts';
import { marketRegionalStateKeySql } from '../intelligence/market-regional.sql';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export interface PipelinePersonalState {
  readonly retentionHours: number;
  readonly personalEnabled: boolean;
  readonly personalViewerId?: string;
  readonly regionalEnabled: boolean;
  readonly regionalState?: string;
  readonly regionalStateLabel?: string;
}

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
  const activation = marketActivationState(env);
  const off = {
    retentionHours,
    personalEnabled: false,
    regionalEnabled: false,
  };
  if (
    (!activation.personal && !activation.regional) ||
    !userId ||
    !uuid.test(userId)
  )
    return off;
  const [row] = await tx.$queryRaw<
    { personal: boolean; state: string | null; label: string | null }[]
  >`SELECT profile."marketPersonalization" AS personal,
      left(btrim(profile.state),64) AS label,
      CASE WHEN profile."marketRegionalOptIn" AND btrim(COALESCE(profile.state,''))<>''
        THEN ${marketRegionalStateKeySql(Prisma.sql`profile.state`)} END AS state
    FROM "User" shopper JOIN "UserProfile" profile ON profile."userId"=shopper."_id"
    WHERE shopper."_id"=${userId}::uuid AND shopper.status='ACTIVE'
      AND shopper."deactivatedAt" IS NULL AND profile."marketAdultConfirmedAt" IS NOT NULL`;
  if (!row) return off;
  const personal = activation.personal && row.personal === true;
  const state = activation.regional && row.state ? row.state : null;
  return {
    retentionHours,
    personalEnabled: personal,
    ...(personal ? { personalViewerId: userId } : {}),
    regionalEnabled: state !== null,
    ...(state !== null
      ? { regionalState: state, regionalStateLabel: row.label || state }
      : {}),
  };
}
