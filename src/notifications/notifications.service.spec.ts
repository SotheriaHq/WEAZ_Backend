import { Test, TestingModule } from '@nestjs/testing';
import { NotificationsService } from './notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { EventsGateway } from 'src/realtime/events.gateway';
import { NotificationType, Prisma } from '@prisma/client';
import {
  claimNotificationChannels,
  reapExhaustedNotificationChannels,
} from './notification-channel-query';

jest.mock('./notification-channel-query', () => ({
  cleanupNotificationChannels: jest.fn().mockResolvedValue(0),
  claimNotificationChannels: jest.fn(),
  reapExhaustedNotificationChannels: jest.fn(),
}));
jest.mock('./notification-dedupe-query', () => ({
  loadCurrentNotificationDuplicates: jest.fn(async () => ({
    observedAt: new Date(),
    candidates: [],
    targetDuplicate: undefined,
  })),
}));
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { NotificationRegistry } from './notifications.registry';
import { EmailService } from 'src/email/email.service';
import { ConfigService } from '@nestjs/config';
import { DEFAULT_NOTIFICATION_SETTINGS } from './notifications.types';
import { PushNotificationsService } from './push-notifications.service';
import { NotificationRealtimeBusService } from 'src/realtime/notification-realtime-bus.service';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let mockPrisma: any;
  let cacheManager: any;
  let mockPushNotifications: {
    enqueue: jest.Mock;
    buildPushPayload: jest.Mock;
  };
  let mockNotificationRealtimeBus: { publishOrEmit: jest.Mock };

  beforeEach(async () => {
    const channelRows = new Map<string, any>();
    mockPrisma = {
      $queryRaw: jest.fn(async (query) =>
        query.values.map((id) => ({
          id,
          email: null,
          globalEnabled: null,
          securityCriticalEnabled: null,
          scenarios: {},
          notificationSettings: null,
        })),
      ),
      notification: {
        findMany: jest.fn(),
        count: jest.fn(),
        updateMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
        findFirst: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ notificationSettings: null }),
        update: jest.fn(),
      },
      userEmailPreference: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      userEmailScenarioPreference: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      emailSuppression: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      patchConnection: {
        findFirst: jest.fn(),
      },
      notificationChannelOutbox: {
        create: jest.fn(async ({ data }) => {
          const last = mockPrisma.notification.create.mock.calls.at(-1)[0].data;
          const row = {
            ...data,
            emailPolicyJson:
              data.emailPolicyJson === Prisma.DbNull
                ? null
                : data.emailPolicyJson,
            pushPayloadJson:
              data.pushPayloadJson === Prisma.DbNull
                ? null
                : data.pushPayloadJson,
            notificationType: last.type,
            recipientId: last.recipientId ?? last.recipient.connect.id,
            actorId: last.actorId ?? last.actor?.connect.id ?? null,
            payload: last.payload,
            status: 'PENDING',
            attempts: 0,
            availableAt: new Date(),
            createdAt: new Date(),
          };
          channelRows.set(data.id, row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          const row = channelRows.get(where.id);
          if (
            !row ||
            (where.status && row.status !== where.status) ||
            (where.lockOwner && row.lockOwner !== where.lockOwner)
          )
            return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      $transaction: jest.fn(async (work) => work(mockPrisma)),
    };
    (reapExhaustedNotificationChannels as jest.Mock).mockResolvedValue(0);
    (claimNotificationChannels as jest.Mock).mockImplementation(
      async (_db, take, id) => {
        const rows = [...channelRows.values()]
          .filter(
            (row) =>
              (!id ||
                (Array.isArray(id) ? id.includes(row.id) : row.id === id)) &&
              ['PENDING', 'FAILED'].includes(row.status) &&
              row.availableAt <= new Date(),
          )
          .slice(0, take);
        rows.forEach((row) =>
          Object.assign(row, {
            status: 'PROCESSING',
            lockOwner: 'unit-claim',
            attempts: row.attempts + 1,
          }),
        );
        return rows.map((row) => ({ ...row }));
      },
    );
    mockPrisma.notification.findMany.mockResolvedValue([]);

    const mockEvents = {
      server: {
        to: jest.fn().mockReturnThis(),
        emit: jest.fn(),
      },
    };

    const mockRegistry: Partial<NotificationRegistry> = {
      getAllTypes: jest.fn(() => Object.values(NotificationType)),
      getConfig: jest.fn((type: NotificationType) => {
        if (type === NotificationType.LOGIN) {
          return {
            schema: {
              validate: () => ({ error: new Error('invalid'), value: {} }),
            } as any,
            formatter: () => 'fmt',
          } as any;
        }
        return undefined;
      }),
    };

    const mockCacheManager = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn(),
    };

    const mockEmailService: Partial<EmailService> = {
      getAppName: jest.fn().mockReturnValue('ARU'),
      send: jest.fn().mockResolvedValue(undefined),
    };

    const mockConfigService: Partial<ConfigService> = {
      get: jest.fn(),
    };
    mockPushNotifications = {
      buildPushPayload: jest.fn().mockReturnValue({
        title: 'ARU',
        body: 'Fixture',
        data: {},
        sound: true,
      }),
      enqueue: jest.fn().mockResolvedValue({
        status: 'skipped',
        reason: 'no-active-tokens',
      }),
    };
    mockNotificationRealtimeBus = {
      publishOrEmit: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EventsGateway, useValue: mockEvents },
        { provide: CACHE_MANAGER, useValue: mockCacheManager },
        { provide: NotificationRegistry, useValue: mockRegistry },
        { provide: EmailService, useValue: mockEmailService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: PushNotificationsService, useValue: mockPushNotifications },
        {
          provide: NotificationRealtimeBusService,
          useValue: mockNotificationRealtimeBus,
        },
      ],
    }).compile();

    service = module.get<NotificationsService>(NotificationsService);
    cacheManager = module.get(CACHE_MANAGER);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('list', () => {
    it('should return paginated notifications', async () => {
      const mockNotifications = [
        {
          id: '1',
          type: NotificationType.THREAD,
          payload: {},
          isRead: false,
          createdAt: new Date(),
        },
      ];
      mockPrisma.notification.findMany.mockResolvedValue(mockNotifications);

      const result = await service.list('user-id', { limit: 10 });

      expect(result.items).toHaveLength(1);
      expect(result.hasNextPage).toBe(false);
    });
  });

  describe('getMine', () => {
    it('returns exactly the same canonical projection as the account list', async () => {
      const row = { id: 'fixture-notification', type: NotificationType.THREAD, payload: {},
        isRead: false, createdAt: new Date(), actor: null };
      mockPrisma.notification.findMany.mockResolvedValue([row]);
      mockPrisma.notification.findFirst.mockResolvedValue(row);
      const list = await service.list('fixture-owner', { limit: 10 });
      await expect(service.getMine('fixture-owner', row.id)).resolves.toEqual(list.items[0]);
      expect(mockPrisma.notification.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: row.id, recipientId: 'fixture-owner' },
      }));
      expect(mockPrisma.notification.update).not.toHaveBeenCalled();
    });

    it('does not distinguish another recipient notification from a missing one', async () => {
      mockPrisma.notification.findFirst.mockResolvedValue(null);
      await expect(service.getMine('another-recipient', 'fixture-notification')).rejects.toMatchObject({ status: 404 });
      expect(mockPrisma.notification.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.notification.update).not.toHaveBeenCalled();
    });
  });

  describe('unreadCount', () => {
    it('should return cached count if available', async () => {
      cacheManager.get.mockResolvedValue(5);

      const result = await service.unreadCount('user-id');

      expect(result.count).toBe(5);
      expect(mockPrisma.notification.count).not.toHaveBeenCalled();
    });

    it('should query DB and cache if not cached', async () => {
      cacheManager.get.mockResolvedValue(undefined);
      mockPrisma.notification.count.mockResolvedValue(3);

      const result = await service.unreadCount('user-id');

      expect(result.count).toBe(3);
      expect(cacheManager.set).toHaveBeenCalledWith(
        'unread_count:user-id',
        3,
        300000,
      );
    });
  });

  describe('markRead', () => {
    it('should mark notification as read and invalidate cache', async () => {
      mockPrisma.notification.findFirst.mockResolvedValue({
        id: 'notif-id',
        isRead: false,
      });
      mockPrisma.notification.update.mockResolvedValue({
        id: 'notif-id',
        isRead: true,
      });

      const result = await service.markRead('user-id', 'notif-id');

      expect(result.success).toBe(true);
      expect(result.alreadyRead).toBe(false);
      expect(mockPrisma.notification.update).toHaveBeenCalledWith({
        where: { id: 'notif-id' },
        data: { isRead: true },
      });
      expect(cacheManager.del).toHaveBeenCalledWith('unread_count:user-id');
    });

    it('should throw NotFoundException if notification not found', async () => {
      mockPrisma.notification.findFirst.mockResolvedValue(null);
      mockPrisma.notification.findUnique.mockResolvedValue(null);

      await expect(service.markRead('user-id', 'notif-id')).rejects.toThrow(
        'Notification not found',
      );
    });
  });

  describe('create', () => {
    const stableId = '4465a9a3-b218-4710-81cd-56c671c8a332';

    it('replays a durable notification without generating another delivery or side effect', async () => {
      const existing = {
        id: stableId,
        recipientId: 'recipient-id',
        actorId: null,
        type: NotificationType.THREAD,
      };
      mockPrisma.notification.findUnique.mockResolvedValue(existing);
      await expect(
        service.create('recipient-id', NotificationType.THREAD, {
          notificationId: stableId,
        }),
      ).resolves.toBe(existing);
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
      expect(mockPushNotifications.enqueue).not.toHaveBeenCalled();
    });

    it('replays a concurrent primary-key winner after a durable create conflict', async () => {
      const existing = {
        id: stableId,
        recipientId: 'recipient-id',
        actorId: null,
        type: NotificationType.THREAD,
      };
      mockPrisma.notification.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existing);
      mockPrisma.notification.create.mockRejectedValueOnce({ code: 'P2002' });
      await expect(
        service.create('recipient-id', NotificationType.THREAD, {
          notificationId: stableId,
          payload: { target: { id: 'target-id' } },
        }),
      ).resolves.toBe(existing);
      expect(mockPushNotifications.enqueue).not.toHaveBeenCalled();
      expect(cacheManager.del).not.toHaveBeenCalled();
    });

    it('never returns another recipient notification for a reused durable ID', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue({
        id: stableId,
        recipientId: 'other-recipient',
        actorId: null,
        type: NotificationType.THREAD,
      });
      await expect(
        service.create('recipient-id', NotificationType.THREAD, {
          notificationId: stableId,
        }),
      ).rejects.toThrow('Notification identity');
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it('persists a fresh durable ID rather than relying on a temporary semantic dedupe window', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue(null);
      mockPrisma.notification.create.mockResolvedValue({
        id: stableId,
        recipientId: 'recipient-id',
        actorId: null,
        type: NotificationType.THREAD,
        payload: {},
        actor: null,
        createdAt: new Date(),
      });
      await service.create('recipient-id', NotificationType.THREAD, {
        notificationId: stableId,
        payload: { target: { id: 'target-id' } },
        suppressEmail: true,
        suppressPush: true,
      });
      expect(mockPrisma.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ id: stableId }),
        }),
      );
      expect(mockPrisma.notification.findMany).not.toHaveBeenCalled();
    });

    it('should skip self-notifications', async () => {
      const result = await service.create('user-id', NotificationType.THREAD, {
        actorId: 'user-id',
      });

      expect(result).toBeNull();
    });

    it('should validate and sanitize payload', async () => {
      const mockCreated = {
        id: '1',
        type: NotificationType.THREAD,
        payload: { target: { id: 'target-id' } },
        isRead: false,
        createdAt: new Date(),
        actor: null,
      };
      mockPrisma.notification.create.mockResolvedValue(mockCreated);

      await service.create('recipient-id', NotificationType.THREAD, {
        payload: { target: { id: 'target-id' } },
      });

      expect(mockPrisma.notification.create).toHaveBeenCalled();
      expect(cacheManager.del).toHaveBeenCalledWith(
        'unread_count:recipient-id',
      );
      expect(mockNotificationRealtimeBus.publishOrEmit).toHaveBeenCalledWith({
        event: 'notification.created',
        room: 'USER:recipient-id',
        payload: expect.objectContaining({
          id: mockCreated.id,
          type: NotificationType.THREAD,
          isRead: false,
        }),
      });
      expect(mockPushNotifications.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientId: 'recipient-id',
          notification: expect.objectContaining({
            id: mockCreated.id,
            type: mockCreated.type,
          }),
          notificationTypeEnabled: true,
        }),
        mockPrisma,
      );
    });

    it('should dedupe notifications within window', async () => {
      mockPrisma.notification.findFirst.mockResolvedValue({
        id: 'existing',
        type: NotificationType.THREAD,
        payload: { target: { id: 'target-id' } },
        createdAt: new Date(),
      });

      const result = await service.create(
        'recipient-id',
        NotificationType.THREAD,
        {
          dedupeMs: 60000,
          target: { type: 'POST' as any, id: 'target-id' },
        },
      );

      expect(result.id).toBe('existing');
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it('should dedupe semantically without explicit dedupeMs', async () => {
      mockPrisma.notification.findMany.mockResolvedValue([
        {
          id: 'semantic-existing',
          type: NotificationType.THREAD,
          payload: {
            target: { type: 'POST', id: 'post-1' },
            message: 'New thread reply',
          },
          createdAt: new Date(),
        },
      ]);

      const result = await service.create(
        'recipient-id',
        NotificationType.THREAD,
        {
          payload: {
            target: { type: 'POST', id: 'post-1' },
            message: 'New thread reply',
          },
        },
      );

      expect(result?.id).toBe('semantic-existing');
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it('should not fail notification creation if push delivery fails', async () => {
      const mockCreated = {
        id: 'push-failure-notification',
        type: NotificationType.THREAD,
        payload: { target: { type: 'POST', id: 'post-1' } },
        isRead: false,
        createdAt: new Date(),
        actor: null,
      };
      mockPrisma.notification.create.mockResolvedValue(mockCreated);
      mockPushNotifications.enqueue.mockRejectedValue(
        new Error('Expo is unavailable'),
      );

      await expect(
        service.create('recipient-id', NotificationType.THREAD, {
          payload: { target: { type: 'POST', id: 'post-1' } },
        }),
      ).resolves.toEqual(mockCreated);

      expect(mockPushNotifications.enqueue).toHaveBeenCalled();
    });

    it('should throw error for invalid payload', async () => {
      await expect(
        service.create('recipient-id', NotificationType.LOGIN, {
          payload: { invalidField: 'value' },
        }),
      ).rejects.toThrow('Invalid payload for notification type LOGIN');
    });


    it.each([
      ['social', 'threads', NotificationType.THREAD, { postId: 'post-1' }],
      ['social', 'patches', NotificationType.PATCH, {}],
      ['comments', 'enabled', NotificationType.COMMENT, { collectionId: 'collection-1' }],
      ['security', 'logout', NotificationType.LOGOUT, {}],
      ['orders', 'placed', NotificationType.ORDER_PLACED, { orderId: 'order-1' }],
      ['orders', 'statusChanges', NotificationType.ORDER_STATUS_UPDATED, { orderId: 'order-1', status: 'PROCESSING' }],
      ['collections', 'lifecycle', NotificationType.WISHLIST_PRODUCT_UNAVAILABLE, { productId: 'product-1' }],
      ['collections', 'access', NotificationType.PRIVATE_ACCESS_REQUESTED, { collectionId: 'collection-1', requesterId: 'buyer-1' }],
      ['brand', 'patchRequests', NotificationType.BRAND_PATCH_REQUEST, {}],
      ['brand', 'contributions', NotificationType.CONTRIBUTION_REQUEST, { collectionId: 'collection-1' }],
      ['brand', 'verificationPrompts', NotificationType.VERIFICATION_APPROVED, { brandId: 'brand-1' }],
      ['reviews', 'reminders', NotificationType.REVIEW_REMINDER, { orderId: 'order-1' }],
      ['fit', 'reminders', NotificationType.SIZE_FIT_UPDATE_REMINDER, {}],
      ['fit', 'shares', NotificationType.SIZE_FIT_SHARED, { ownerId: 'owner-1' }],
      ['fit', 'approvals', NotificationType.SIZE_FIT_SHARE_APPROVED, { ownerId: 'owner-1' }],
      ['messaging', 'newMessages', NotificationType.MESSAGE_RECEIVED, { threadId: '4e62f2fa-9447-4f42-80a2-e9d20e4cbd96', messageId: 'message-1' }],
      ['messaging', 'reminders', NotificationType.MESSAGE_UNREAD_REMINDER, { threadId: '4e62f2fa-9447-4f42-80a2-e9d20e4cbd96' }],
    ] as const)('applies %s.%s to %s inbox and channel persistence', async (section, key, type, payload) => {
      const recipientId = '36e432af-dbf0-4a80-9527-a659a575066f';
      const setPreference = (enabled: boolean) => mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: { [section]: { [key]: enabled }, push: { enabled: true } },
      });
      mockPrisma.notification.create.mockImplementation(async ({ data }) => ({
        ...data,
        recipientId,
        actor: null,
        actorId: null,
        createdAt: new Date(),
      }));
      const opts = { payload, dedupeMs: 0, suppressEmail: true };

      setPreference(false);
      await expect(service.create(recipientId, type, opts)).resolves.toBeNull();
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
      expect(mockPrisma.notificationChannelOutbox.create).not.toHaveBeenCalled();

      setPreference(true);
      await expect(service.create(recipientId, type, opts))
        .resolves.toMatchObject({ recipientId, type, isRead: false });
      expect(mockPrisma.notification.create).toHaveBeenCalledTimes(1);
      expect(mockPrisma.notificationChannelOutbox.create).toHaveBeenCalledTimes(1);
    });

    it('should skip TAG_MENTION from unpatched actor when disabled in settings', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          tags: { mentions: true, fromUnpatchedUsers: false },
        },
      });
      mockPrisma.patchConnection.findFirst.mockResolvedValue(null);

      const result = await service.create(
        'recipient-id',
        'TAG_MENTION' as NotificationType,
        { actorId: 'actor-id', payload: { tag: 'fresh' } },
      );

      expect(result).toBeNull();
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it('should skip COMMENT reply notifications when replies toggle is off', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          comments: { enabled: true, replies: false, fromUnpatchedUsers: true },
        },
      });

      const result = await service.create(
        'recipient-id',
        NotificationType.COMMENT,
        {
          actorId: 'actor-id',
          payload: { parentId: 'parent-comment-id' },
        },
      );

      expect(result).toBeNull();
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it('should skip ORDER_STATUS_UPDATED notifications when order updates are disabled', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          orders: { statusChanges: false },
        },
      });

      const result = await service.create(
        'recipient-id',
        NotificationType.ORDER_STATUS_UPDATED,
        {
          actorId: 'brand-owner-id',
          payload: { orderId: 'order-123', status: 'PROCESSING' },
        },
      );

      expect(result).toBeNull();
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it('should skip ORDER_PLACED notifications when order placement confirmations are disabled', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          orders: { placed: false },
        },
      });

      const result = await service.create(
        'recipient-id',
        NotificationType.ORDER_PLACED,
        {
          payload: { orderId: 'order-123' },
        },
      );

      expect(result).toBeNull();
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });

    it.each([
      NotificationType.WISHLIST_PRODUCT_UNAVAILABLE,
      NotificationType.WISHLIST_PRODUCT_AVAILABLE,
    ])(
      'should skip %s notifications when product lifecycle notifications are disabled',
      async (type) => {
        mockPrisma.user.findUnique.mockResolvedValue({
          notificationSettings: {
            collections: { lifecycle: false },
          },
        });

        const result = await service.create('recipient-id', type, {
          actorId: 'brand-owner-id',
          payload: {
            productId: 'product-123',
            productName: 'Linen Wrap Dress',
            brandName: 'Aso Studio',
          },
        });

        expect(result).toBeNull();
        expect(mockPrisma.notification.create).not.toHaveBeenCalled();
      },
    );

    it('should migrate legacy orders.updates settings into the split order preferences', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          orders: { updates: false },
        },
      });

      const result = await service.getSettings('user-id');

      expect(result.orders.placed).toBe(false);
      expect(result.orders.statusChanges).toBe(false);
    });
  });

  describe('settings', () => {
    it('should return default settings with push settings if none stored', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: null,
      });

      const result = await service.getSettings('user-id');

      expect(result.push).toEqual({
        enabled: true,
        sound: true,
        vibration: true,
        showPreview: true,
        quietHoursEnabled: false,
        quietHoursStart: null,
        quietHoursEnd: null,
      });
      expect(result.social.threads).toBe(true);
      expect(result.security.login).toBe(false);
    });

    it('should merge push defaults for users with legacy settings', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          social: { threads: false },
        },
      });

      const result = await service.getSettings('user-id');

      expect(result.push).toEqual(DEFAULT_NOTIFICATION_SETTINGS.push);
      expect(result.social.threads).toBe(false);
      expect(result.social.follows).toBe(true);
    });

    it('should normalize stored push quiet hours without breaking legacy settings', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        notificationSettings: {
          push: {
            enabled: false,
            quietHoursEnabled: true,
            quietHoursStart: ' 22:30 ',
            quietHoursEnd: '25:00',
          },
        },
      });

      const result = await service.getSettings('user-id');

      expect(result.push.enabled).toBe(false);
      expect(result.push.sound).toBe(true);
      expect(result.push.quietHoursEnabled).toBe(true);
      expect(result.push.quietHoursStart).toBe('22:30');
      expect(result.push.quietHoursEnd).toBeNull();
    });
  });

  describe('updateSettings', () => {
    beforeEach(() => {
      mockPrisma.$queryRaw.mockResolvedValue([{ notificationSettings: null }]);
    });
    it('locks the account before merging sanitized keys', async () => {
      const result = await service.updateSettings('user-id', {
        orders: { placed: false }, social: { follows: false }, bogus: { nope: true },
      } as any);
      expect(result.orders.placed).toBe(false); expect(result.social.follows).toBe(false);
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
      const sql = mockPrisma.$queryRaw.mock.calls[0][0];
      expect(sql.values).toEqual(['user-id']); expect(sql.text).toContain('FOR UPDATE');
      expect(sql.text).not.toContain('user-id');
      expect(mockPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.user.update.mock.invocationCallOrder[0]);
      expect(mockPrisma.user.update.mock.calls[0][0].data.notificationSettings.bogus).toBeUndefined();
    });
    it('preserves effective sibling preferences from an older record', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ notificationSettings: { security: { login: false } } }]);
      const result = await service.updateSettings('user-id', { security: { login: true } });
      expect(result.security).toEqual({ login: true, logout: false });
    });
    it('returns complete normalized defaults after a partial push update', async () => {
      const result = await service.updateSettings('user-id', { push: { enabled: false } });
      expect(result.push).toEqual({ ...DEFAULT_NOTIFICATION_SETTINGS.push, enabled: false });
      expect(result.reviews).toEqual(DEFAULT_NOTIFICATION_SETTINGS.reviews);
    });
    it('patches sound, vibration and preview without changing push enabled', async () => {
      const result = await service.updateSettings('user-id', { push: { sound: false, vibration: false, showPreview: false } });
      expect(result.push).toEqual({ ...DEFAULT_NOTIFICATION_SETTINGS.push, sound: false, vibration: false, showPreview: false });
    });
    it('accepts valid quiet hours and explicit null', async () => {
      const result = await service.updateSettings('user-id', { push: { quietHoursEnabled: true, quietHoursStart: ' 22:30 ', quietHoursEnd: null } });
      expect(result.push.quietHoursStart).toBe('22:30'); expect(result.push.quietHoursEnd).toBeNull();
    });
    it('ignores unknown and invalid values without writing', async () => {
      const result = await service.updateSettings('user-id', { push: { enabled: 'false', quietHoursStart: '24:00', unknown: true } } as any);
      expect(result.push).toEqual(DEFAULT_NOTIFICATION_SETTINGS.push);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });
    it('rejects a missing account instead of returning invented saved preferences', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([]);
      await expect(service.updateSettings('user-id', { push: { enabled: false } })).rejects.toThrow('Account not found');
    });
  });

  describe('push settings helpers', () => {
    it('should detect quiet hours across midnight', () => {
      const settings = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        push: {
          ...DEFAULT_NOTIFICATION_SETTINGS.push,
          quietHoursEnabled: true,
          quietHoursStart: '22:00',
          quietHoursEnd: '06:00',
        },
      };

      expect(
        service.isWithinQuietHours(
          settings,
          new Date(Date.UTC(2026, 0, 1, 23, 0)),
        ),
      ).toBe(true);
      expect(
        service.isWithinQuietHours(
          settings,
          new Date(Date.UTC(2026, 0, 1, 12, 0)),
        ),
      ).toBe(false);
    });

    it('should require global push, quiet hours, and type settings to allow push', () => {
      const disabledGlobally = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        push: {
          ...DEFAULT_NOTIFICATION_SETTINGS.push,
          enabled: false,
        },
      };
      const disabledForType = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        orders: {
          ...DEFAULT_NOTIFICATION_SETTINGS.orders,
          placed: false,
        },
      };
      const quietHours = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        push: {
          ...DEFAULT_NOTIFICATION_SETTINGS.push,
          quietHoursEnabled: true,
          quietHoursStart: '22:00',
          quietHoursEnd: '06:00',
        },
      };
      const pushEnabled = {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        push: {
          ...DEFAULT_NOTIFICATION_SETTINGS.push,
          enabled: true,
        },
      };

      expect(
        service.isPushAllowedForType(
          NotificationType.ORDER_PLACED,
          pushEnabled,
          new Date(Date.UTC(2026, 0, 1, 12, 0)),
        ),
      ).toBe(true);
      expect(
        service.isPushAllowedForType(
          NotificationType.ORDER_PLACED,
          disabledGlobally,
          new Date(Date.UTC(2026, 0, 1, 12, 0)),
        ),
      ).toBe(false);
      expect(
        service.isPushAllowedForType(
          NotificationType.ORDER_PLACED,
          disabledForType,
          new Date(Date.UTC(2026, 0, 1, 12, 0)),
        ),
      ).toBe(false);
      expect(
        service.isPushAllowedForType(
          NotificationType.ORDER_PLACED,
          quietHours,
          new Date(Date.UTC(2026, 0, 1, 23, 0)),
        ),
      ).toBe(false);
    });
  });

  describe('email settings defaults', () => {
    it('defaults non-MVP social email scenarios off while keeping required MVP scenarios on', async () => {
      mockPrisma.userEmailPreference.findUnique.mockResolvedValue(null);
      mockPrisma.userEmailScenarioPreference.findMany.mockResolvedValue([]);

      const result = await service.getEmailSettings('user-id');

      expect(result.scenarios['notification.COMMENT']).toBe(false);
      expect(result.scenarios['notification.THREAD']).toBe(false);
      expect(result.scenarios['notification.WISHLIST_PRODUCT_AVAILABLE']).toBe(
        false,
      );
      expect(result.scenarios['notification.ORDER_PLACED']).toBe(true);
      expect(result.scenarios['notification.CONTENT_REVIEW_REJECTED']).toBe(
        true,
      );
      expect(result.scenarios['notification.VERIFICATION_APPROVED']).toBe(true);
      expect(result.scenarios['auth.signin.new_device']).toBe(true);
    });

    it('respects explicit opt-in for a non-MVP email scenario', async () => {
      mockPrisma.userEmailPreference.findUnique.mockResolvedValue(null);
      mockPrisma.userEmailScenarioPreference.findUnique.mockResolvedValue({
        enabled: true,
      });

      await expect(
        service.canSendScenarioEmail('user-id', 'notification.COMMENT'),
      ).resolves.toBe(true);
    });

    it('does not block direct auth email scenarios that are outside notification enum scenarios', async () => {
      mockPrisma.userEmailPreference.findUnique.mockResolvedValue(null);
      mockPrisma.userEmailScenarioPreference.findUnique.mockResolvedValue(null);

      await expect(
        service.canSendScenarioEmail('user-id', 'auth.password_reset'),
      ).resolves.toBe(true);
    });
  });
});
