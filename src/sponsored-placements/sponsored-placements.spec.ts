import 'reflect-metadata';
import { BadRequestException, ConflictException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { AdminAuditAction, Prisma, Role, SponsoredPlacementStatus } from '@prisma/client';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { ADMIN_PERMISSIONS_KEY } from 'src/admin/decorators/require-permissions.decorator';
import type { AdminAuditService } from 'src/admin/services/admin-audit.service';
import type { PrismaService } from 'src/prisma/prisma.service';
import { SponsoredPlacementsAdminController } from './sponsored-placements.controller';
import { SponsoredContextDto, SponsoredEvent, SponsoredEventDto } from './sponsored-placements.dto';
import { sponsoredDeliveryEnabled, sponsoredMeasurementEnabled, sponsoredReport, publicSponsoredRequest } from './sponsored-placements.policy';
import { SponsoredPlacementsService, sponsoredLandingRevision } from './sponsored-placements.service';

const ID = '10000000-0000-4000-8000-000000000001';
const CATEGORY = '10000000-0000-4000-8000-000000000002';
const PRODUCT = '10000000-0000-4000-8000-000000000003';
const MEDIA = '10000000-0000-4000-8000-000000000004';
const CREATOR = '10000000-0000-4000-8000-000000000005';
const REVIEWER = '10000000-0000-4000-8000-000000000006';
const NOW = new Date('2027-01-02T00:00:00Z');
const START = new Date('2027-01-03T00:00:00Z');
const END = new Date('2027-01-22T00:00:00Z');
const ASSET_URL = 'https://media.example.com/product.png';
const context = { categoryId: CATEGORY, market: 'NG' } as const;
const enabledFlags = {
  SPONSORED_PLACEMENTS_ENABLED: 'true',
  SPONSORED_PLACEMENTS_NG_COUNSEL_APPROVED: 'true',
  SPONSORED_PLACEMENTS_MEASUREMENT_APPROVED: 'true',
};
const landing = {
  brandId: PRODUCT,
  categoryId: CATEGORY,
  name: 'Occasionwear',
  slug: 'occasionwear',
  description: 'Synthetic product description',
  currency: 'NGN',
  price: new Prisma.Decimal(100),
  salePrice: null,
  saleStartAt: null,
  saleEndAt: null,
  images: [ASSET_URL],
  thumbnail: ASSET_URL,
  materials: 'Cotton',
  careInstructions: null,
  colors: ['green'],
  standardCheckoutEnabled: true,
  customOrderEnabled: false,
};
const candidate = {
  id: ID,
  productId: PRODUCT,
  mediaId: MEDIA,
  categoryId: CATEGORY,
  headline: 'Occasionwear',
  landingRevision: sponsoredLandingRevision(landing),
  endsAt: END,
  approvalExpiresAt: END,
  assetVersion: 3,
  assetUrl: ASSET_URL,
  product: landing,
  media: { productId: PRODUCT, file: { s3Url: ASSET_URL, assetVersion: 3 } },
};
const row = {
  ...candidate,
  status: SponsoredPlacementStatus.DRAFT,
  creatorActorId: CREATOR,
  startsAt: START,
  endsAt: END,
};

function setup() {
  const placements = {
    findMany: jest.fn().mockResolvedValue([candidate]),
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn().mockResolvedValue(row),
    findUniqueOrThrow: jest.fn().mockResolvedValue(row),
    create: jest.fn().mockResolvedValue(row),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const tx = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: REVIEWER }) },
    product: {
      findFirst: jest.fn().mockResolvedValue({
        ...landing,
        media: [{ file: { s3Url: ASSET_URL, assetVersion: 3 } }],
      }),
    },
    sponsoredPlacement: placements,
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = {
    sponsoredPlacement: placements,
    $transaction: jest.fn((work: (input: typeof tx) => unknown) => work(tx)),
  };
  const audit = { logInTransaction: jest.fn().mockResolvedValue(undefined) };
  return {
    service: new SponsoredPlacementsService(prisma as unknown as PrismaService, audit as unknown as AdminAuditService),
    placements, tx, audit,
  };
}

describe('contextual sponsored placements', () => {
  const priorEnv = process.env;
  beforeEach(() => {
    process.env = { ...priorEnv };
    for (const key of Object.keys(enabledFlags)) delete process.env[key];
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterEach(() => {
    process.env = priorEnv;
    jest.useRealTimers();
  });

  it('keeps delivery and measurement independently disabled by default', async () => {
    const { service, placements } = setup();
    expect(sponsoredDeliveryEnabled({})).toBe(false);
    expect(sponsoredDeliveryEnabled({ SPONSORED_PLACEMENTS_ENABLED: 'true' })).toBe(false);
    expect(sponsoredDeliveryEnabled({ SPONSORED_PLACEMENTS_NG_COUNSEL_APPROVED: 'true' })).toBe(false);
    expect(sponsoredMeasurementEnabled({ ...enabledFlags, SPONSORED_PLACEMENTS_MEASUREMENT_APPROVED: 'false' })).toBe(false);
    await expect(service.listPublic(context)).resolves.toEqual({ items: [] });
    await service.record(ID, { ...context, event: SponsoredEvent.CLICK });
    expect(placements.findMany).not.toHaveBeenCalled();
    expect(placements.updateMany).not.toHaveBeenCalled();
  });

  it('does not accept audience identifiers in either contextual payload', async () => {
    const validation = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    await expect(validation.transform(
      { ...context, shopperId: PRODUCT },
      { type: 'query', metatype: SponsoredContextDto },
    )).rejects.toBeInstanceOf(BadRequestException);
    await expect(validation.transform(
      { ...context, event: SponsoredEvent.CLICK, sessionId: ID },
      { type: 'body', metatype: SponsoredEventDto },
    )).rejects.toBeInstanceOf(BadRequestException);
  });

  it('serves only current version-matched creative and a narrow public projection', async () => {
    Object.assign(process.env, enabledFlags);
    const { service, placements } = setup();
    placements.findMany.mockResolvedValue([
      { ...candidate, media: { productId: PRODUCT, file: { s3Url: ASSET_URL, assetVersion: 4 } } },
      { ...candidate, media: { productId: ID, file: { s3Url: ASSET_URL, assetVersion: 3 } } },
      candidate,
    ]);
    await expect(service.listPublic(context)).resolves.toEqual({
      items: [{ id: ID, productId: PRODUCT, headline: 'Occasionwear', imageUrl: ASSET_URL, label: 'Sponsored', measurementAllowed: true, validUntil: '2027-01-02T00:00:30.000Z' }],
    });
    expect(placements.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        categoryId: CATEGORY, status: SponsoredPlacementStatus.APPROVED,
        startsAt: { lte: NOW }, endsAt: { gt: NOW }, approvalExpiresAt: { gt: NOW },
        media: { is: expect.objectContaining({ reviewStatus: 'APPROVED' }) },
      }),
    }));
    placements.findMany.mockResolvedValue([{ ...candidate, product: { ...landing, name: 'Changed since approval' } }]);
    await expect(service.listPublic(context)).resolves.toEqual({ items: [] });
  });

  it('does not treat routine view bookkeeping as a new landing, but rejects changed ad claims', () => {
    const bookkeeping = { ...landing, viewsCount: 12, updatedAt: END };
    expect(sponsoredLandingRevision(bookkeeping)).toBe(sponsoredLandingRevision(landing));
    expect(sponsoredLandingRevision({ ...landing, price: new Prisma.Decimal(120) })).not.toBe(sponsoredLandingRevision(landing));
  });

  it('increments only the allowed aggregate cell for an eligible campaign', async () => {
    Object.assign(process.env, enabledFlags);
    const { service, placements } = setup();
    placements.findFirst.mockResolvedValue(candidate);
    await service.record(ID, { ...context, event: SponsoredEvent.CLICK });
    expect(placements.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: ID, categoryId: CATEGORY, status: 'APPROVED' }),
      data: { clicks: { increment: 1 } },
    }));
  });

  it('requires a different current reviewer and full approval term coverage', async () => {
    const { service, placements, tx, audit } = setup();
    const approval = { approvalReference: 'ASP-TEST1', approvalExpiresAt: END.toISOString() };
    await expect(service.approve(ID, approval, CREATOR)).rejects.toBeInstanceOf(ForbiddenException);
    tx.user.findFirst.mockResolvedValueOnce(null);
    await expect(service.approve(ID, approval, REVIEWER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.approve(ID, { ...approval, approvalExpiresAt: START.toISOString() }, REVIEWER)).rejects.toBeInstanceOf(BadRequestException);
    expect(placements.updateMany).not.toHaveBeenCalled();
    await service.approve(ID, approval, REVIEWER);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.user.findFirst.mock.invocationCallOrder[0]);
    expect(audit.logInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({
      actorUserId: REVIEWER, action: AdminAuditAction.ADMIN_SPONSORSHIP_APPROVE,
    }));
  });

  it('does not change an approved category when a campaign overlaps', async () => {
    const { service, placements, audit } = setup();
    placements.findFirst.mockResolvedValue({ id: ID });
    await expect(service.approve(ID, { approvalReference: 'ASP-TEST1', approvalExpiresAt: END.toISOString() }, REVIEWER)).rejects.toBeInstanceOf(ConflictException);
    expect(placements.updateMany).not.toHaveBeenCalled();
    expect(audit.logInTransaction).not.toHaveBeenCalled();
  });

  it('records revocation separately and prevents same-state concurrent overwrites', async () => {
    const { service, placements, tx, audit } = setup();
    placements.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.revoke(ID, { reason: 'Campaign withdrawn' }, REVIEWER)).rejects.toBeInstanceOf(ConflictException);
    expect(audit.logInTransaction).not.toHaveBeenCalled();
    await service.revoke(ID, { reason: 'Campaign withdrawn' }, REVIEWER);
    expect(audit.logInTransaction).toHaveBeenCalledWith(tx, expect.objectContaining({
      actorUserId: REVIEWER, action: AdminAuditAction.ADMIN_SPONSORSHIP_REVOKE,
    }));
  });

  it('suppresses live totals and small final counts', () => {
    const item = { status: SponsoredPlacementStatus.APPROVED, endsAt: END, impressions: 42, clicks: 9 };
    expect(sponsoredReport(item, START)).toEqual({ impressions: null, clicks: null, suppressed: true });
    expect(sponsoredReport(item, END)).toEqual({ impressions: 42, clicks: null, suppressed: true });
    expect(sponsoredReport({ ...item, clicks: 20 }, END)).toEqual({ impressions: 42, clicks: 20, suppressed: false });
  });

  it('distinguishes approval from regular campaign management and limits logging redaction to public routes', () => {
    const route = SponsoredPlacementsAdminController.prototype;
    expect(Reflect.getMetadata('roles', route.approve)).toEqual([Role.SuperAdmin]);
    expect(Reflect.getMetadata(ADMIN_PERMISSIONS_KEY, route.approve)).toEqual([ADMIN_PERMISSIONS.SPONSORSHIP_APPROVE]);
    expect(Reflect.getMetadata(ADMIN_PERMISSIONS_KEY, route.revoke)).toEqual([ADMIN_PERMISSIONS.SPONSORSHIP_MANAGE]);
    expect(publicSponsoredRequest('/sponsored-placements?categoryId=example')).toBe(true);
    expect(publicSponsoredRequest('/api/sponsored-placements/example/events')).toBe(true);
    expect(publicSponsoredRequest('/admin/sponsored-placements/example/report')).toBe(false);
  });
});
