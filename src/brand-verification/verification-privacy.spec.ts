import { BrandVerificationService } from './brand-verification.service';

describe('review identity evidence', () => {
  const attempt = { id: 'attempt', ownerNin: 'SYNTHETIC_PRIVATE', idDocumentNumber: 'PRIVATE_DOCUMENT' };
  function service(assigned: boolean) {
    const brand = { id: 'brand', owner: {}, verificationAttempts: [attempt],
      verificationReviewedById: assigned ? 'reviewer' : 'other', verificationNotes: [],
      verificationDraftData: 'PRIVATE_DRAFT' };
    const instance = Object.create(BrandVerificationService.prototype);
    instance.prisma = { brand: { findUnique: jest.fn().mockResolvedValue(brand) } };
    instance.buildReviewerDocuments = jest.fn().mockResolvedValue([{ key: 'idDocumentFrontKey' }]);
    return instance;
  }
  it.each([false, true])('projects identities before serialization (assigned=%s)', async assigned => {
    const instance = service(assigned);
    const result = await instance.getDetails('brand', 'reviewer');
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_PRIVATE|PRIVATE_DOCUMENT|PRIVATE_DRAFT/);
    expect(result.documents).toHaveLength(assigned ? 1 : 0);
    expect(result.maskedOwnerNin).toBe(assigned ? '*************VATE' : null);
    expect(result.latestAttempt?.id ?? null).toBe(assigned ? 'attempt' : null);
  });
  it('requires the locked assignment and a durable audit before reveal', async () => {
    const instance = service(true);
    const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn(),
      brandVerificationAttempt: { findFirst: jest.fn().mockResolvedValue(attempt) } };
    instance.prisma.$transaction = (fn: Function) => fn(tx);
    tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'brand' }]);
    await expect(instance.revealNin('brand','other')).rejects.toThrow('Assigned review required');
    expect(tx.brandVerificationAttempt.findFirst).not.toHaveBeenCalled();
    tx.$executeRaw.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(instance.revealNin('brand','reviewer')).rejects.toThrow('audit unavailable');
    expect((await instance.revealNin('brand','reviewer')).nin).toBe(attempt.ownerNin);
    expect(JSON.stringify(tx.$executeRaw.mock.calls)).not.toContain(attempt.ownerNin);
  });
});
