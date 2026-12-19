import { SponsoredPlacementStatus } from '@prisma/client';

export const SPONSORSHIP_LABEL = 'Sponsored' as const;
export const MIN_REPORT_EVENTS = 20;
export const MAX_CAMPAIGN_MILLISECONDS = 30 * 86_400_000;

export function sponsoredDeliveryEnabled(env: NodeJS.ProcessEnv = process.env) {
  return (
    env.SPONSORED_PLACEMENTS_ENABLED === 'true' &&
    env.SPONSORED_PLACEMENTS_NG_COUNSEL_APPROVED === 'true'
  );
}

export function sponsoredMeasurementEnabled(env: NodeJS.ProcessEnv = process.env) {
  return sponsoredDeliveryEnabled(env) &&
    env.SPONSORED_PLACEMENTS_MEASUREMENT_APPROVED === 'true';
}

export function sponsoredReport(
  campaign: { status: SponsoredPlacementStatus; endsAt: Date; impressions: number; clicks: number },
  now: Date,
) {
  const closed =
    campaign.status === SponsoredPlacementStatus.REVOKED ||
    (campaign.status === SponsoredPlacementStatus.APPROVED &&
      campaign.endsAt <= now);
  const impressions =
    closed && campaign.impressions >= MIN_REPORT_EVENTS ? campaign.impressions : null;
  const clicks =
    closed && campaign.clicks >= MIN_REPORT_EVENTS ? campaign.clicks : null;
  return { impressions, clicks, suppressed: impressions === null || clicks === null };
}

export function publicSponsoredRequest(path: string) {
  return /^(?:\/api)?\/sponsored-placements(?:\/|\?|$)/u.test(path);
}
