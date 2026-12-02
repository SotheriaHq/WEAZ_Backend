import {
  burnSpentEmailCode,
  reserveEmailCodeAttempt,
} from './email-code-attempts';

/**
 * The attempt counter is reserved BEFORE the code is compared, by a
 * conditional UPDATE, so concurrent guesses cannot all read the same count and
 * all be evaluated. The real-database proof lives in
 * scripts/verify-cycle-c-concurrency.cjs; these tests pin the predicates.
 */
describe('email code attempt reservation', () => {
  const now = new Date('2026-12-02T10:00:00.000Z');
  let prisma: any;

  beforeEach(() => {
    prisma = {
      emailLoginCode: { updateMany: jest.fn() },
      $transaction: jest.fn((callback: (tx: any) => unknown) =>
        callback(prisma),
      ),
    };
  });

  it('reserves an attempt only on an unused, unexpired code below the cap', async () => {
    prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      reserveEmailCodeAttempt(prisma, 'code-1', 5, now),
    ).resolves.toBe(true);

    expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'code-1',
        usedAt: null,
        expiresAt: { gt: now },
        attempts: { lt: 5 },
      },
      data: { attempts: { increment: 1 } },
    });
  });

  it('refuses when the cap is reached, the code is used or it expired', async () => {
    prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      reserveEmailCodeAttempt(prisma, 'code-1', 5, now),
    ).resolves.toBe(false);
  });

  it('burns a code only once its attempts are spent', async () => {
    prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });

    await expect(burnSpentEmailCode(prisma, 'code-1', 5, now)).resolves.toBe(
      true,
    );

    expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith({
      where: { id: 'code-1', usedAt: null, attempts: { gte: 5 } },
      data: { usedAt: now },
    });
  });

  it('does not burn a code that still has attempts left', async () => {
    prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 0 });
    await expect(burnSpentEmailCode(prisma, 'code-1', 5, now)).resolves.toBe(
      false,
    );
  });
});
