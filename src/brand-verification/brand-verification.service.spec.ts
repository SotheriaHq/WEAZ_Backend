import {
  BrandVerificationStatus,
  VerificationAuthorityType,
  VerificationIdDocumentType,
  VerificationLegalEntityType,
  VerificationOwnerGender,
} from '@prisma/client';
import { BrandVerificationService } from './brand-verification.service';

describe('BrandVerificationService', () => {
  const prisma: any = {
    brand: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    brandVerificationAttempt: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    adminAuditLog: {
      create: jest.fn(),
      findMany: jest.fn(),
    },
    user: {
      findMany: jest.fn(),
    },
    fileUpload: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    userProfile: {
      updateMany: jest.fn(),
    },
    storePaymentAccount: {
      findUnique: jest.fn(),
    },
    $transaction: jest.fn((callback) => callback(prisma)),
    $queryRaw: jest.fn(async () => []),
  };

  const storeReadyBrand = {
    name: 'Ada Style',
    description: 'Ready-to-wear label',
    tags: ['fashion'],
    storePublishedAt: new Date('2026-05-01T00:00:00.000Z'),
    businessHoursConfiguredAt: new Date('2026-05-01T00:00:00.000Z'),
  };
  const notifications = { create: jest.fn() };
  const physicalVerificationStub = {
    openForAttempt: jest.fn(async () => 'physical-verification-id'),
  };

  const emailService = {
    getAppName: jest.fn(() => 'ARU'),
    send: jest.fn(),
  };

  const service = new BrandVerificationService(
    prisma,
    {} as any,
    notifications as any,
    emailService as any,
    { get: jest.fn() } as any,
    physicalVerificationStub as any,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.fileUpload.findMany.mockImplementation(async ({ where }: any) =>
      (where.s3Key.in as string[]).map((s3Key) => ({
        id: `file-${s3Key}`,
        s3Key,
        userId: 'owner-1',
        mimeType: 'image/jpeg',
        size: 100,
        sha256: null,
        createdAt: new Date('2026-05-05T00:00:00.000Z'),
        fileType: 'BRAND_VERIFICATION',
      })),
    );
    prisma.$transaction.mockImplementation((callback: any) => callback(prisma));
  });

  it('returns the submitted evidence roster without exposing private storage keys', async () => {
    prisma.brand.findFirst.mockResolvedValue({
      id: 'brand-1', ownerId: 'owner-1', name: 'Example',
      updatedAt: new Date('2026-06-01T00:00:00Z'),
      verificationStatus: BrandVerificationStatus.PENDING,
      verificationAttemptNumber: 2, verificationCooldownExpiresAt: null,
      owner: { id: 'owner-1', email: 'example@example.com', status: 'ACTIVE', userProfile: {} },
    });
    prisma.brand.findUnique.mockResolvedValue(storeReadyBrand);
    prisma.storePaymentAccount.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    const submittedAt = new Date('2026-06-01T00:00:00Z');
    prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
      id: 'attempt-2', attemptNumber: 2, status: 'PENDING', submittedAt,
      ownerPhotoKey: 'private-photo-key', cacCertificateKey: 'private-cac-key',
      letterOfConfirmationKey: 'private-letter-key',
    });
    prisma.brandVerificationAttempt.findMany.mockResolvedValue([]);
    const status = await service.getStatus('owner-1');
    expect(status.latestAttempt).toMatchObject({
      attemptNumber: 2, submittedAt,
      submittedEvidence: ['OWNER_PHOTO', 'CAC_CERTIFICATE', 'SIGNED_LETTER'],
    });
    expect(JSON.stringify(status)).not.toMatch(/private-photo-key|private-cac-key|private-letter-key|ownerPhotoKey/);
  });

  it('rejects a known contradictory location before initializing verification', async () => {
    prisma.brand.findFirst.mockResolvedValue({
      id: 'brand-1', ownerId: 'owner-1', name: 'Synthetic',
      verificationStatus: BrandVerificationStatus.NOT_SUBMITTED,
      verificationAttemptNumber: 0, verificationCooldownExpiresAt: null,
      owner: { id: 'owner-1', status: 'ACTIVE', deactivatedAt: null },
    });
    prisma.brand.findUnique.mockResolvedValue(storeReadyBrand);
    prisma.storePaymentAccount.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    await expect(service.submit('owner-1', {
      businessAddress: { street: 'Synthetic Street', city: 'Eti-Osa', state: 'Lagos State', country: 'American Samoa' },
    } as any)).rejects.toMatchObject({ response: { code: 'BRAND_LOCATION_RELATION_MISMATCH' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.brand.update).not.toHaveBeenCalled();
    expect(prisma.brandVerificationAttempt.create).not.toHaveBeenCalled();
    expect(emailService.send).not.toHaveBeenCalled();
  });

  it('writes verification identity fields to Brand and updates owner UserProfile phone only', async () => {
    prisma.brand.findFirst.mockResolvedValue({
      id: 'brand-1',
      name: 'Ada Style',
      ownerId: 'owner-1',
      verificationStatus: BrandVerificationStatus.NOT_SUBMITTED,
      verificationAttemptNumber: 0,
      verificationCooldownExpiresAt: null,
      verificationLetterHash: 'letter-hash',
      verificationLetterVersion: 1,
      owner: {
        id: 'owner-1',
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Okafor',
        phoneNumber: '08030000000',
        status: 'ACTIVE',
        deactivatedAt: null,
      },
    });
    prisma.brandVerificationAttempt.findFirst.mockResolvedValue(null);
    prisma.brand.findUnique.mockResolvedValue(storeReadyBrand);
    prisma.storePaymentAccount.findUnique.mockResolvedValue({
      status: 'ACTIVE',
    });
    prisma.fileUpload.findFirst.mockResolvedValue({
      id: 'file-1',
      s3Key: 'key',
      mimeType: 'image/jpeg',
      size: 100,
      sha256: null,
      createdAt: new Date('2026-05-05T00:00:00.000Z'),
      fileType: 'BRAND_VERIFICATION',
    });
    prisma.brandVerificationAttempt.create.mockResolvedValue({});
    prisma.brand.update.mockResolvedValue({});
    notifications.create.mockResolvedValue({});
    emailService.send.mockResolvedValue({});

    await service.submit('owner-1', {
      ownerLegalFirstName: 'Ada',
      ownerLegalLastName: 'Okafor',
      ownerDateOfBirth: '1990-01-01',
      ownerGender: VerificationOwnerGender.FEMALE,
      ownerPhoneNumber: '08030000000',
      ownerNin: '12345678901',
      cacNumber: 'CAC12345',
      businessAddress: {
        street: '12 Market Road',
        city: 'Ikeja',
        state: 'Lagos',
        country: 'Nigeria',
      },
      idDocumentType: VerificationIdDocumentType.NIN_SLIP,
      idDocumentNumber: 'NIN-123',
      legalEntityType: VerificationLegalEntityType.LIMITED_COMPANY,
      authorityType: VerificationAuthorityType.LEGAL_OWNER,
      ownerPhotoKey: 'owner-photo',
      idDocumentFrontKey: 'id-front',
      idDocumentBackKey: 'id-back',
      cacCertificateKey: 'cac-cert',
      letterKey: 'letter-key',
    });

    expect(prisma.brand.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'brand-1' },
        data: expect.objectContaining({
          cacNumber: 'CAC12345',
          ceoNin: '12345678901',
          ceoFirstName: 'Ada',
          ceoLastName: 'Okafor',
          companyLocation: '12 Market Road, Ikeja, Lagos, Nigeria',
          country: 'Nigeria',
          state: 'Lagos',
          city: 'Ikeja',
        }),
      }),
    );
    expect(prisma.userProfile.updateMany).toHaveBeenCalledWith({
      where: { userId: 'owner-1' },
      data: { phoneNumber: '+2348030000000' },
    });
  });

  it('refuses submission while store setup is incomplete and names the pending steps', async () => {
    prisma.brand.findFirst.mockResolvedValue({
      id: 'brand-1',
      name: 'Ada Style',
      ownerId: 'owner-1',
      verificationStatus: BrandVerificationStatus.NOT_SUBMITTED,
      verificationAttemptNumber: 0,
      verificationCooldownExpiresAt: null,
      owner: {
        id: 'owner-1',
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Okafor',
        phoneNumber: '08030000000',
        status: 'ACTIVE',
        deactivatedAt: null,
      },
    });
    prisma.brand.findUnique.mockResolvedValue({
      name: 'Ada Style',
      description: 'Ready-to-wear label',
      tags: ['fashion'],
      storePublishedAt: null,
      businessHoursConfiguredAt: null,
    });
    prisma.storePaymentAccount.findUnique.mockResolvedValue(null);

    await expect(
      service.submit('owner-1', {
        ownerLegalFirstName: 'Ada',
        ownerLegalLastName: 'Okafor',
        ownerDateOfBirth: '1990-01-01',
        ownerGender: VerificationOwnerGender.FEMALE,
        ownerPhoneNumber: '08030000000',
        ownerNin: '12345678901',
        cacNumber: 'CAC12345',
        businessAddress: {
          street: '12 Market Road',
          city: 'Ikeja',
          state: 'Lagos',
          country: 'Nigeria',
        },
        idDocumentType: VerificationIdDocumentType.NIN_SLIP,
        idDocumentNumber: 'NIN-123',
        legalEntityType: VerificationLegalEntityType.LIMITED_COMPANY,
        authorityType: VerificationAuthorityType.LEGAL_OWNER,
        ownerPhotoKey: 'owner-photo',
        idDocumentFrontKey: 'id-front',
        idDocumentBackKey: 'id-back',
        cacCertificateKey: 'cac-cert',
        letterKey: 'letter-key',
      } as any),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STORE_SETUP_INCOMPLETE' }),
    });

    expect(prisma.brandVerificationAttempt.create).not.toHaveBeenCalled();

    const readiness = await service.getStoreReadiness('brand-1');
    expect(readiness.isReady).toBe(false);
    expect(readiness.pending.map((step) => step.code)).toEqual(
      expect.arrayContaining(['paymentAccount', 'businessHours', 'publish']),
    );
    expect(readiness.pending.every((step) => Boolean(step.href))).toBe(true);
  });

  it.each([
    { status: BrandVerificationStatus.PENDING, ownerStatus: 'ACTIVE', cooldown: null, message: 'already have an active verification request' },
    { status: BrandVerificationStatus.IN_REVIEW, ownerStatus: 'ACTIVE', cooldown: null, message: 'already have an active verification request' },
    { status: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED, ownerStatus: 'ACTIVE', cooldown: null, message: 'already have an active verification request' },
    { status: BrandVerificationStatus.NOT_SUBMITTED, ownerStatus: 'SUSPENDED', cooldown: null, message: 'Owner account is not active' },
    { status: BrandVerificationStatus.NOT_SUBMITTED, ownerStatus: 'ACTIVE', cooldown: new Date(Date.now() + 86_400_000), message: 'Verification cooldown is active' },
  ])('refuses invalid owner or verification state before readiness and evidence writes ($message)', async ({ status, ownerStatus, cooldown, message }) => {
    prisma.brand.findFirst.mockResolvedValue({
      id: 'brand-1', ownerId: 'owner-1', name: 'Synthetic atelier', verificationStatus: status,
      verificationAttemptNumber: 1, verificationCooldownExpiresAt: cooldown,
      owner: { id: 'owner-1', email: 'owner@example.invalid', status: ownerStatus, deactivatedAt: null },
    });
    await expect(service.submit('owner-1', {} as any)).rejects.toThrow(message);
    expect(prisma.brand.findUnique).not.toHaveBeenCalled();
    expect(prisma.storePaymentAccount.findUnique).not.toHaveBeenCalled();
    expect(prisma.brandVerificationAttempt.create).not.toHaveBeenCalled();
    expect(prisma.brand.update).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('fails production draft encryption when the secret is missing or legacy', () => {
    const missing = new BrandVerificationService(
      prisma,
      {} as any,
      notifications as any,
      emailService as any,
      {
        get: jest.fn((key: string) =>
          key === 'NODE_ENV' ? 'production' : undefined,
        ),
      } as any,
      physicalVerificationStub as any,
    );
    expect(() => (missing as any).encryptDraft({ currentStep: 1 })).toThrow(
      'Verification draft encryption is not configured',
    );

    const legacy = new BrandVerificationService(
      prisma,
      {} as any,
      notifications as any,
      emailService as any,
      {
        get: jest.fn((key: string) => {
          if (key === 'NODE_ENV') return 'production';
          if (key === 'VERIFICATION_DRAFT_SECRET') {
            return 'wiez-verification-draft-secret';
          }
          return undefined;
        }),
      } as any,
      physicalVerificationStub as any,
    );
    expect(() => (legacy as any).encryptDraft({ currentStep: 1 })).toThrow(
      'Verification draft encryption secret is unsafe',
    );
  });

  it('keeps development draft encryption usable without the production fallback secret', () => {
    const target = new BrandVerificationService(
      prisma,
      {} as any,
      notifications as any,
      emailService as any,
      {
        get: jest.fn((key: string) =>
          key === 'NODE_ENV' ? 'test' : undefined,
        ),
      } as any,
      physicalVerificationStub as any,
    );

    const encrypted = (target as any).encryptDraft({ currentStep: 2 });

    expect((target as any).decryptDraft(encrypted)).toEqual({ currentStep: 2 });
    expect(encrypted).not.toContain('wiez-verification-draft-secret');
  });

  describe('getDraft', () => {
    const brandWithoutDraft = (
      verificationStatus: BrandVerificationStatus,
    ) => ({
      id: 'brand-1',
      name: 'Ada Style',
      ownerId: 'owner-1',
      verificationStatus,
      verificationDraftData: null,
      verificationDraftUpdatedAt: null,
      owner: {
        id: 'owner-1',
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Okafor',
        status: 'ACTIVE',
        deactivatedAt: null,
      },
    });

    const filedAttempt = {
      id: 'attempt-1',
      brandId: 'brand-1',
      attemptNumber: 1,
      status: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
      submittedAt: new Date('2026-08-01T09:00:00.000Z'),
      updatedAt: new Date('2026-08-02T09:00:00.000Z'),
      ownerLegalFirstName: 'Ada',
      ownerLegalLastName: 'Okafor',
      ownerDateOfBirth: new Date('1990-01-01T00:00:00.000Z'),
      ownerGender: VerificationOwnerGender.FEMALE,
      ownerPhoneNumber: '+2348030000000',
      ownerNin: '12345678901',
      cacNumber: 'CAC12345',
      businessAddress: {
        street: '12 Market Road',
        city: 'Ikeja',
        state: 'Lagos',
        country: 'Nigeria',
      },
      idDocumentType: VerificationIdDocumentType.NIN_SLIP,
      idDocumentNumber: 'NIN-123',
      idDocumentExpiryDate: new Date('2030-06-30T00:00:00.000Z'),
      legalEntityType: VerificationLegalEntityType.LIMITED_COMPANY,
      authorityType: VerificationAuthorityType.LEGAL_OWNER,
      authorityProofDescription: null,
      ownerPhotoKey: 'owner-photo',
      idDocumentFrontKey: 'id-front',
      idDocumentBackKey: 'id-back',
      cacCertificateKey: 'cac-cert',
      authorityProofKey: null,
      letterOfConfirmationKey: 'letter-key',
    };

    it('rehydrates the wizard from the last attempt after an admin asks for more information', async () => {
      prisma.brand.findFirst.mockResolvedValue(
        brandWithoutDraft(BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED),
      );
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue(filedAttempt);

      const result = await service.getDraft('owner-1');

      expect(result.source).toBe('LAST_ATTEMPT');
      expect(result.draftData).toEqual(
        expect.objectContaining({
          ownerLegalFirstName: 'Ada',
          ownerLegalLastName: 'Okafor',
          ownerNin: '12345678901',
          cacNumber: 'CAC12345',
          idDocumentNumber: 'NIN-123',
          businessAddress: {
            street: '12 Market Road',
            city: 'Ikeja',
            state: 'Lagos',
            country: 'Nigeria',
          },
          letterKey: 'letter-key',
          ownerPhotoKey: 'owner-photo',
          idDocumentFrontKey: 'id-front',
          idDocumentBackKey: 'id-back',
          cacCertificateKey: 'cac-cert',
        }),
      );
    });

    it('narrows dates to the YYYY-MM-DD that date inputs accept', async () => {
      prisma.brand.findFirst.mockResolvedValue(
        brandWithoutDraft(BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED),
      );
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue(filedAttempt);

      const draft = (await service.getDraft('owner-1')).draftData as Record<
        string,
        unknown
      >;

      expect(draft.ownerDateOfBirth).toBe('1990-01-01');
      expect(draft.idDocumentExpiryDate).toBe('2030-06-30');
    });

    it('omits enum fields the attempt never captured so client defaults survive', async () => {
      prisma.brand.findFirst.mockResolvedValue(
        brandWithoutDraft(BrandVerificationStatus.REJECTED),
      );
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
        ...filedAttempt,
        ownerGender: null,
        idDocumentType: null,
        legalEntityType: null,
        authorityType: null,
      });

      const draft = (await service.getDraft('owner-1')).draftData as Record<
        string,
        unknown
      >;

      expect(draft).not.toHaveProperty('ownerGender');
      expect(draft).not.toHaveProperty('idDocumentType');
      expect(draft).not.toHaveProperty('legalEntityType');
      expect(draft).not.toHaveProperty('authorityType');
    });

    it('prefers a live saved draft over the last attempt', async () => {
      const target = new BrandVerificationService(
        prisma,
        {} as any,
        notifications as any,
        emailService as any,
        {
          get: jest.fn((key: string) =>
            key === 'NODE_ENV' ? 'test' : undefined,
          ),
        } as any,
        physicalVerificationStub as any,
      );
      const savedAt = new Date('2026-08-05T10:00:00.000Z');
      prisma.brand.findFirst.mockResolvedValue({
        ...brandWithoutDraft(BrandVerificationStatus.NOT_SUBMITTED),
        verificationDraftData: (target as any).encryptDraft({
          ownerLegalFirstName: 'Half',
          currentStep: 2,
        }),
        verificationDraftUpdatedAt: savedAt,
      });
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue(filedAttempt);

      const result = await target.getDraft('owner-1');

      expect(result.source).toBe('DRAFT');
      expect(result.draftData).toEqual({
        ownerLegalFirstName: 'Half',
        currentStep: 2,
      });
      expect(result.lastSavedAt).toBe(savedAt);
      expect(prisma.brandVerificationAttempt.findFirst).not.toHaveBeenCalled();
    });

    it('rehydrates after a rejection too, so corrections do not start from zero', async () => {
      prisma.brand.findFirst.mockResolvedValue(
        brandWithoutDraft(BrandVerificationStatus.REJECTED),
      );
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
        ...filedAttempt,
        status: BrandVerificationStatus.REJECTED,
      });

      const result = await service.getDraft('owner-1');

      expect(result.source).toBe('LAST_ATTEMPT');
      expect(
        (result.draftData as Record<string, unknown>).ownerLegalFirstName,
      ).toBe('Ada');
    });

    it('returns an empty draft for a brand that has never submitted', async () => {
      prisma.brand.findFirst.mockResolvedValue(
        brandWithoutDraft(BrandVerificationStatus.NOT_SUBMITTED),
      );
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue(null);

      const result = await service.getDraft('owner-1');

      expect(result).toEqual({
        draftData: null,
        lastSavedAt: null,
        source: 'EMPTY',
      });
    });
  });

  describe('resubmitInfo', () => {
    const correctionEvidence = {
      ownerPhotoKey: 'owner-photo',
      idDocumentFrontKey: 'front-document',
      cacCertificateKey: 'cac-document',
      letterOfConfirmationKey: 'original-letter',
      authorityType: VerificationAuthorityType.LEGAL_OWNER,
      idDocumentType: VerificationIdDocumentType.INTERNATIONAL_PASSPORT,
    };
    function resubmissionBrand(country: string) {
      return {
        id: 'brand-1', name: 'Synthetic', ownerId: 'owner-1',
        verificationStatus: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
        verificationAttemptNumber: 1, verificationReviewedById: null,
        country, state: 'Lagos State', city: 'Eti-Osa',
        owner: { id: 'owner-1', email: 'synthetic@example.com', status: 'ACTIVE', deactivatedAt: null },
      };
    }

    it('rejects a known contradictory corrected address under the existing brand lock', async () => {
      prisma.brand.findFirst.mockResolvedValue(resubmissionBrand('Nigeria'));
      await expect(service.resubmitInfo('owner-1', {
        businessAddress: { street: 'Synthetic Street', city: 'Eti-Osa', state: 'Lagos State', country: 'American Samoa' },
      })).rejects.toMatchObject({ response: { code: 'BRAND_LOCATION_RELATION_MISMATCH' } });
      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(prisma.brandVerificationAttempt.create).not.toHaveBeenCalled();
      expect(prisma.brand.update).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('does not rewrite an unchanged historical location during a street correction', async () => {
      prisma.brand.findFirst.mockResolvedValue(resubmissionBrand('American Samoa'));
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
        id: 'attempt-1', attemptNumber: 1, reviewedById: 'admin-1',
        ...correctionEvidence,
      });
      prisma.brandVerificationAttempt.create.mockResolvedValue({});
      prisma.brand.update.mockResolvedValue({});
      await service.resubmitInfo('owner-1', {
        businessAddress: { street: 'New Synthetic Street', city: 'Eti-Osa', state: 'Lagos State', country: 'American Samoa' },
      });
      const data = prisma.brand.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('country');
      expect(data).not.toHaveProperty('state');
      expect(data).not.toHaveProperty('city');
      expect(data.companyLocation).toContain('New Synthetic Street');
    });

    it('maps letterKey onto its attempt column instead of handing the client name to Prisma', async () => {
      prisma.brand.findFirst.mockResolvedValue({
        id: 'brand-1',
        name: 'Ada Style',
        ownerId: 'owner-1',
        verificationStatus: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
        verificationReviewedById: null,
        owner: {
          id: 'owner-1',
          email: 'ada@example.com',
          firstName: 'Ada',
          lastName: 'Okafor',
          status: 'ACTIVE',
          deactivatedAt: null,
        },
      });
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
        id: 'attempt-1',
        attemptNumber: 1,
        reviewedById: 'admin-1',
        ...correctionEvidence,
      });
      prisma.brandVerificationAttempt.create.mockResolvedValue({});
      prisma.brand.update.mockResolvedValue({});

      await service.resubmitInfo('owner-1', {
        letterKey: 'new-letter-key',
        ownerPhoneNumber: '08030000000',
        idDocumentExpiryDate: '2031-01-31',
      });

      const data = prisma.brandVerificationAttempt.create.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('letterKey');
      expect(data.letterOfConfirmationKey).toBe('new-letter-key');
      expect(data.ownerPhoneNumber).toBe('+2348030000000');
      expect(data.idDocumentExpiryDate).toEqual(new Date('2031-01-31'));
      expect(data.status).toBe(BrandVerificationStatus.IN_REVIEW);
    });

    it('files a resubmission as the NEXT attempt instead of editing the first', async () => {
      prisma.brand.findFirst.mockResolvedValue({
        id: 'brand-1',
        name: 'Ada Style',
        ownerId: 'owner-1',
        verificationStatus: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
        verificationReviewedById: 'admin-1',
        owner: {
          id: 'owner-1',
          email: 'ada@example.com',
          firstName: 'Ada',
          lastName: 'Okafor',
          status: 'ACTIVE',
          deactivatedAt: null,
        },
      });
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
        id: 'attempt-1',
        attemptNumber: 1,
        reviewedById: 'admin-1',
        ...correctionEvidence,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        updatedAt: new Date('2026-08-02T00:00:00.000Z'),
        ownerLegalFirstName: 'Ada',
        infoRequestedItems: ['CAC_CERTIFICATE'],
        infoRequestMessage: 'Please reupload a clearer CAC certificate.',
      });
      prisma.brandVerificationAttempt.create.mockResolvedValue({});
      prisma.brand.update.mockResolvedValue({});

      await service.resubmitInfo('owner-1', { cacNumber: 'RC-2222' });

      const created =
        prisma.brandVerificationAttempt.create.mock.calls[0][0].data;
      expect(created.attemptNumber).toBe(2);
      expect(created.ownerLegalFirstName).toBe('Ada');
      expect(created.cacNumber).toBe('RC-2222');
      expect(created.id).not.toBe('attempt-1');
      expect(created).not.toHaveProperty('createdAt');
      expect(created).not.toHaveProperty('updatedAt');
      expect(created.reviewedById).toBe('admin-1');
      expect(created.infoRequestedItems).toBeNull();
      expect(created.infoRequestMessage).toBeNull();

      const brandPatch = prisma.brand.update.mock.calls[0][0].data;
      expect(brandPatch.verificationAttemptNumber).toBe(2);
      expect(brandPatch.verificationInfoRespondedAt).toBeInstanceOf(Date);
    });

    it('notifies the reviewer who asked for the change', async () => {
      prisma.brand.findFirst.mockResolvedValue({
        id: 'brand-1',
        name: 'Ada Style',
        ownerId: 'owner-1',
        verificationStatus: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
        verificationReviewedById: 'admin-1',
        owner: {
          id: 'owner-1',
          email: 'ada@example.com',
          firstName: 'Ada',
          lastName: 'Okafor',
          status: 'ACTIVE',
          deactivatedAt: null,
        },
      });
      prisma.brandVerificationAttempt.findFirst.mockResolvedValue({
        id: 'attempt-1',
        attemptNumber: 1,
        reviewedById: 'admin-1',
        ...correctionEvidence,
      });
      prisma.brandVerificationAttempt.create.mockResolvedValue({});
      prisma.brand.update.mockResolvedValue({});

      await service.resubmitInfo('owner-1', { letterKey: 'k' });

      expect(notifications.create).toHaveBeenCalledWith(
        'admin-1',
        'VERIFICATION_INFO_RESUBMITTED',
        expect.objectContaining({
          payload: expect.objectContaining({ brandId: 'brand-1' }),
        }),
      );
    });
  });

  describe('getInfoRequestHistory', () => {
    it('reconstructs the request/response timeline from the audit log and attempts', async () => {
      prisma.brand.findUnique.mockResolvedValue({ id: 'brand-1', verificationReviewedById: 'admin-1' });
      prisma.adminAuditLog.findMany.mockResolvedValue([
        {
          id: 'log-1',
          actorUserId: 'admin-1',
          createdAt: new Date('2026-08-02T10:00:00.000Z'),
          newState: {
            items: ['CAC_CERTIFICATE'],
            message: 'Clearer scan please.',
          },
        },
      ]);
      prisma.brandVerificationAttempt.findMany.mockResolvedValue([
        {
          id: 'attempt-1',
          attemptNumber: 1,
          submittedAt: new Date('2026-08-01T09:00:00.000Z'),
          createdAt: new Date('2026-08-01T09:00:00.000Z'),
          status: BrandVerificationStatus.ADDITIONAL_INFO_REQUESTED,
          infoRequestedItems: ['CAC_CERTIFICATE'],
          infoRequestMessage: 'Clearer scan please.',
        },
        {
          id: 'attempt-2',
          attemptNumber: 2,
          submittedAt: new Date('2026-08-03T08:00:00.000Z'),
          createdAt: new Date('2026-08-03T08:00:00.000Z'),
          status: BrandVerificationStatus.IN_REVIEW,
          infoRequestedItems: null,
          infoRequestMessage: null,
        },
      ]);
      prisma.user.findMany.mockResolvedValue([
        {
          id: 'admin-1',
          username: 'reviewer',
          email: 'reviewer@example.com',
          userProfile: { firstName: 'Tomi', lastName: 'A' },
        },
      ]);

      const history = await service.getInfoRequestHistory('brand-1','admin-1');

      expect(history.totalInfoRequests).toBe(1);
      expect(history.totalSubmissions).toBe(2);
      expect(history.events.map((event) => event.kind)).toEqual([
        'BRAND_SUBMITTED',
        'INFO_REQUESTED',
        'BRAND_SUBMITTED',
      ]);
      const request = history.events[1] as any;
      expect(request.items).toEqual(['CAC_CERTIFICATE']);
      expect(request.message).toBe('Clearer scan please.');
      expect(request.actor.name).toBe('Tomi A');
    });
  });
});
