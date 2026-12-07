import {
  CHECKOUT_HOLD_GRACE_MS,
  CHECKOUT_HOLD_MAX_MS,
  UNCERTAIN_PROBE_INTERVALS_MS,
  checkoutHoldDeadline,
  effectiveHoldDeadline,
  isHoldDeadlineReached,
  nextUncertainProbeAt,
} from './payment-hold-deadline';

describe('payment hold deadline', () => {
  const admitted = new Date('2026-12-07T10:00:00.000Z');
  const checkoutExpiry = new Date('2026-12-07T10:30:00.000Z');

  it('allows two hours after the checkout window', () => {
    expect(checkoutHoldDeadline(admitted, checkoutExpiry).toISOString()).toBe(
      '2026-12-07T12:30:00.000Z',
    );
  });

  it('uses the later provider instruction expiry', () => {
    const instruction = new Date('2026-12-07T13:00:00.000Z');
    expect(
      checkoutHoldDeadline(admitted, checkoutExpiry, instruction).toISOString(),
    ).toBe('2026-12-07T15:00:00.000Z');
  });

  it('never extends past 24 hours from admission', () => {
    const instruction = new Date('2026-12-09T10:00:00.000Z');
    expect(
      checkoutHoldDeadline(admitted, checkoutExpiry, instruction).getTime(),
    ).toBe(admitted.getTime() + CHECKOUT_HOLD_MAX_MS);
  });

  it('ignores an earlier or invalid instruction expiry', () => {
    expect(
      checkoutHoldDeadline(admitted, checkoutExpiry, new Date('2026-12-07T10:05:00.000Z')).getTime(),
    ).toBe(checkoutExpiry.getTime() + CHECKOUT_HOLD_GRACE_MS);
    expect(
      checkoutHoldDeadline(admitted, checkoutExpiry, 'not-a-date').getTime(),
    ).toBe(checkoutExpiry.getTime() + CHECKOUT_HOLD_GRACE_MS);
  });

  it('keeps a recorded deadline even when the expiry later moves', () => {
    const fixed = new Date('2026-12-07T12:30:00.000Z');
    expect(
      effectiveHoldDeadline({
        holdDeadlineAt: fixed,
        createdAt: admitted,
        expiresAt: new Date('2026-12-08T09:00:00.000Z'),
      }).toISOString(),
    ).toBe(fixed.toISOString());
  });

  it('derives historic deadlines from creation and the stored expiry', () => {
    expect(
      effectiveHoldDeadline({ createdAt: admitted, expiresAt: null }).toISOString(),
    ).toBe('2026-12-07T12:30:00.000Z');
  });

  it.each<[string, number, boolean]>([
    ['one millisecond before', -1, false],
    ['exactly at', 0, true],
    ['one millisecond after', 1, true],
  ])('treats a check %s the deadline correctly', (_label, offset, reached) => {
    const deadline = new Date('2026-12-07T12:30:00.000Z');
    expect(
      isHoldDeadlineReached(new Date(deadline.getTime() + offset), {
        holdDeadlineAt: deadline,
      }),
    ).toBe(reached);
  });

  it('backs off 5, 15, 30 then 60 minutes', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    const far = new Date('2026-12-08T10:00:00.000Z');
    const delays = [0, 1, 2, 3, 9].map(
      (count) => nextUncertainProbeAt(now, count, far).getTime() - now.getTime(),
    );
    expect(delays).toEqual([
      ...UNCERTAIN_PROBE_INTERVALS_MS,
      UNCERTAIN_PROBE_INTERVALS_MS[3],
    ]);
  });

  it('never schedules a probe after the deadline or in the past', () => {
    const now = new Date('2026-12-07T12:25:00.000Z');
    const deadline = new Date('2026-12-07T12:30:00.000Z');
    expect(nextUncertainProbeAt(now, 3, deadline).toISOString()).toBe(
      deadline.toISOString(),
    );
    expect(
      nextUncertainProbeAt(now, 0, new Date('2026-12-07T12:00:00.000Z')).toISOString(),
    ).toBe(now.toISOString());
  });
});
