import { CustomOrderDisputeStatus } from '@prisma/client';
import {
  disputeRetentionWhere,
  disputedOrderRetentionCutoff,
  isHeldByDisputeRetention,
} from './custom-order-retention.policy';

const now = new Date('2031-06-15T01:00:00.000Z');
const closedAt = new Date('2026-06-15T01:00:00.000Z');

const closedDispute = (resolvedAt: Date | null, updatedAt = resolvedAt) => ({
  status: CustomOrderDisputeStatus.RESOLVED,
  resolvedAt,
  updatedAt: updatedAt ?? closedAt,
});

describe('custom order dispute retention', () => {
  it('cuts off 5 years before now', () => {
    expect(disputedOrderRetentionCutoff(now).toISOString()).toBe(
      '2026-06-15T01:00:00.000Z',
    );
  });

  it('wipes a disputed order 5 years after the dispute closed, not before', () => {
    const order = { disputes: [closedDispute(closedAt)], issues: [] };
    expect(
      isHeldByDisputeRetention(order, new Date(now.getTime() - 1000)),
    ).toBe(true);
    expect(isHeldByDisputeRetention(order, now)).toBe(false);
  });

  it('starts the 5 years from the latest close among several disputes and issues', () => {
    const later = new Date('2027-01-10T00:00:00.000Z');
    const order = {
      disputes: [closedDispute(closedAt), closedDispute(later)],
      issues: [{ updatedAt: closedAt }],
    };
    expect(isHeldByDisputeRetention(order, now)).toBe(true);
    expect(
      isHeldByDisputeRetention(order, new Date('2032-01-10T00:00:01.000Z')),
    ).toBe(false);
  });

  it('uses the last update of a closed dispute with no resolvedAt', () => {
    const order = {
      disputes: [
        {
          status: CustomOrderDisputeStatus.CLOSED,
          resolvedAt: null,
          updatedAt: new Date('2027-03-01T00:00:00.000Z'),
        },
      ],
    };
    expect(isHeldByDisputeRetention(order, now)).toBe(true);
  });

  it('never wipes an order while a dispute is open, however old', () => {
    for (const status of [
      CustomOrderDisputeStatus.OPEN,
      CustomOrderDisputeStatus.BRAND_RESPONDED,
      CustomOrderDisputeStatus.ADMIN_REVIEW,
      CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
    ]) {
      const order = {
        disputes: [
          closedDispute(new Date('2010-01-01T00:00:00.000Z')),
          {
            status,
            resolvedAt: null,
            updatedAt: new Date('2010-01-01T00:00:00.000Z'),
          },
        ],
      };
      expect(isHeldByDisputeRetention(order, now)).toBe(true);
    }
  });

  it('does not hold orders that never had a dispute or issue', () => {
    expect(isHeldByDisputeRetention({ disputes: [], issues: [] }, now)).toBe(
      false,
    );
  });

  it('builds the matching database filter', () => {
    const cutoff = disputedOrderRetentionCutoff(now);
    expect(disputeRetentionWhere(now)).toEqual({
      issues: { none: { updatedAt: { gt: cutoff } } },
      disputes: {
        none: {
          OR: [
            {
              status: {
                in: [
                  CustomOrderDisputeStatus.OPEN,
                  CustomOrderDisputeStatus.BRAND_RESPONDED,
                  CustomOrderDisputeStatus.ADMIN_REVIEW,
                  CustomOrderDisputeStatus.AWAITING_PARTY_CONSENT,
                ],
              },
            },
            { resolvedAt: { gt: cutoff } },
            { resolvedAt: null, updatedAt: { gt: cutoff } },
          ],
        },
      },
    });
  });
});
