import { NotificationType, PaymentStatus } from '@prisma/client';
import { NotificationRegistry } from 'src/notifications/notifications.registry';
import { NotificationsService } from 'src/notifications/notifications.service';
import { OrderService } from 'src/order/order.service';
import { StoreService } from 'src/store/store.service';
import { UserProfileService } from 'src/users/user-profile.service';
import { normalizeBrandProfileForBrandResponse } from './brand-profile-source.helper';

const LOGIN_EMAIL = 'owner-login@example.invalid';
const PRIVATE_PHONE = '+2340000000000';
const HOME_ADDRESS = '1 Private Close';
const WORKSHOP_ADDRESS = '2 Workshop Lane';

const privateOwnerProfile = {
  firstName: 'Private',
  lastName: 'Owner',
  phoneNumber: PRIVATE_PHONE,
  address: HOME_ADDRESS,
  gender: 'FEMALE',
};

const orderRow = (contactEmailPublic: boolean) => ({
  id: 'order-1',
  brandId: 'brand-1',
  buyerId: 'buyer-1',
  customerName: 'Shopper',
  contactInfo: { email: 'checkout@example.invalid', phone: '+2341111111111' },
  shippingAddress: { street: '3 Delivery Road', city: 'Lagos' },
  paymentReference: null,
  paymentStatus: PaymentStatus.PENDING,
  totalAmount: 100,
  currency: 'NGN',
  orderItems: [],
  brand: {
    id: 'brand-1',
    name: 'Maison',
    logo: 'https://cdn.example.invalid/logo.png',
    currency: 'NGN',
    contactEmail: LOGIN_EMAIL,
    contactEmailPublic,
    owner: { id: 'owner-1', userProfile: privateOwnerProfile },
  },
});

const orderPrisma = (row: unknown) =>
  ({
    brand: { findFirst: jest.fn().mockResolvedValue({ id: 'brand-1' }) },
    order: { findFirst: jest.fn().mockResolvedValue(row) },
    dispute: { findFirst: jest.fn().mockResolvedValue(null) },
    escrowHold: { findUnique: jest.fn().mockResolvedValue(null) },
    financialDocument: { findFirst: jest.fn().mockResolvedValue(null) },
    ledgerTransaction: { findMany: jest.fn().mockResolvedValue([]) },
    paymentAttempt: { findMany: jest.fn().mockResolvedValue([]) },
  }) as any;

const expectNoOwnerProfile = (value: unknown) => {
  const body = JSON.stringify(value);
  expect(body).not.toContain(PRIVATE_PHONE);
  expect(body).not.toContain(HOME_ADDRESS);
  expect(body).not.toContain('FEMALE');
};

describe('private contact exposure', () => {
  const readShopperOrder = (contactEmailPublic: boolean) => {
    const prisma = orderPrisma(orderRow(contactEmailPublic));
    const service = new StoreService(prisma, {} as any, {} as any, {} as any);
    jest
      .spyOn(service as any, 'getReviewStateByOrderItemId')
      .mockResolvedValue(new Map());
    return { prisma, result: service.getMyOrder('buyer-1', 'order-1') };
  };

  it('hides an unpublished brand contact and the owner profile from the shopper order', async () => {
    const { prisma, result } = readShopperOrder(false);
    const order: any = await result;

    expect(order.brand).toEqual({
      id: 'brand-1',
      name: 'Maison',
      logo: 'https://cdn.example.invalid/logo.png',
      currency: 'NGN',
      contactEmail: null,
      owner: { id: 'owner-1', userProfile: null },
    });
    expect(JSON.stringify(order)).not.toContain(LOGIN_EMAIL);
    expectNoOwnerProfile(order);
    expect(
      prisma.order.findFirst.mock.calls[0][0].include.brand.select.owner,
    ).toEqual({ select: { id: true } });
  });

  it('says when a problem still being looked into was reported', async () => {
    const { prisma, result } = readShopperOrder(false);
    expect(((await result) as any).openProblemReportedAt).toBeNull();
    expect(prisma.dispute.findFirst.mock.calls[0][0].where).toEqual({
      type: 'ORDER',
      targetType: 'ORDER',
      targetId: 'order-1',
      status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED'] },
    });

    prisma.dispute.findFirst.mockResolvedValue({
      createdAt: new Date('2026-12-28T10:00:00.000Z'),
    });
    const service = new StoreService(prisma, {} as any, {} as any, {} as any);
    jest
      .spyOn(service as any, 'getReviewStateByOrderItemId')
      .mockResolvedValue(new Map());
    const order: any = await service.getMyOrder('buyer-1', 'order-1');
    expect(order.openProblemReportedAt).toBe('2026-12-28T10:00:00.000Z');
  });

  it('keeps a contact email the brand explicitly published', async () => {
    const order: any = await readShopperOrder(true).result;

    expect(order.brand.contactEmail).toBe(LOGIN_EMAIL);
    expectNoOwnerProfile(order);
  });

  it('masks the shopper contact before dispatch and hides the owner profile from the brand order', async () => {
    const service = new OrderService(
      orderPrisma(orderRow(false)),
      {} as any,
      {} as any,
      {} as any,
      { syncPaidOrdersByOrderIds: jest.fn() } as any,
    );

    const order: any = await service.findOne('brand-1', 'order-1');

    // Not sent yet, so the brand sees the shopper's contact masked.
    expect(order.customerEmail).toBe('c•••@example.invalid');
    expect(order.customerPhone).toBe('•••• 1111');
    expect(order.formattedShippingAddress).toBe('3 Delivery Road, Lagos');
    expect(order.brand.contactEmail).toBeNull();
    expect(order.brand.owner).toEqual({ id: 'owner-1', userProfile: null });
    expectNoOwnerProfile(order);
  });

  it.each([
    [{ city: 'Lagos', state: null, country: 'Nigeria' }, true, 'Lagos, Nigeria'],
    [{ city: null, state: null, country: null }, true, null],
    [{ city: 'Lagos', state: null, country: 'Nigeria' }, false, null],
  ])(
    'lists a followed brand with a coarse location only (%p, visible %p)',
    async (area, showLocation, expected) => {
      const prisma = {
        user: {
          findUnique: jest.fn().mockResolvedValue({
            userProfile: { profileVisibility: 'UNLOCKED' },
          }),
        },
        patchConnection: {
          findMany: jest.fn().mockResolvedValue([
            {
              createdAt: new Date(),
              target: {
                id: 'owner-1',
                username: 'maison',
                userProfile: { ...privateOwnerProfile, showLocation },
                brand: {
                  name: 'Maison',
                  companyLocation: WORKSHOP_ADDRESS,
                  ...area,
                },
              },
            },
          ]),
        },
      } as any;

      const rows = await new UserProfileService(
        prisma,
        {} as any,
      ).getPatchedBrands('shopper-1');

      expect(rows[0].location).toBe(expected);
      expectNoOwnerProfile(rows);
      expect(JSON.stringify(rows)).not.toContain(WORKSHOP_ADDRESS);
    },
  );

  it('separates the public brand location from the private street address', () => {
    const profile = normalizeBrandProfileForBrandResponse({
      brand: { companyLocation: WORKSHOP_ADDRESS },
      userProfile: { address: HOME_ADDRESS },
    });

    expect(profile.location).toBe(WORKSHOP_ADDRESS);
    expect(profile.publicLocation).toBeNull();
  });

  it('strips the shopper login email from new brand order notifications', () => {
    const config = NotificationRegistry.createDefault().getConfig(
      NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
    );
    const { error, value } = config!.schema.validate(
      { customOrderId: 'custom-1', buyerEmail: LOGIN_EMAIL },
      { stripUnknown: true },
    );

    expect(error).toBeUndefined();
    expect(value).toEqual({ customOrderId: 'custom-1' });
  });

  it('redacts stored shopper emails and uses the brand identity for brand actors', async () => {
    const service: any = Object.create(NotificationsService.prototype);
    service.formatMessage = () => 'message';
    const project = (type: NotificationType, actor: unknown) =>
      service.toNotificationItem({
        id: 'notification-1',
        type,
        payload: { customOrderId: 'custom-1', buyerEmail: LOGIN_EMAIL },
        actor,
        createdAt: new Date(),
        isRead: false,
      });

    const toBrand = project(NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED, {
      id: 'buyer-1',
      username: 'shopper',
      userProfile: { firstName: 'Ada', lastName: 'Shopper' },
      brand: null,
    });
    expect(toBrand.payload).toEqual({
      customOrderId: 'custom-1',
      buyerEmail: null,
    });
    expect(toBrand.actor).toMatchObject({
      firstName: 'Ada',
      lastName: 'Shopper',
    });

    const toShopper = project(NotificationType.CUSTOM_ORDER_PAYMENT_RECEIVED, {
      id: 'owner-1',
      username: 'maison',
      userProfile: privateOwnerProfile,
      brand: { name: 'Maison' },
    });
    expect(toShopper.payload.buyerEmail).toBe(LOGIN_EMAIL);
    expect(toShopper.actor).toMatchObject({
      username: 'maison',
      firstName: 'Maison',
      lastName: '',
    });
  });
});
