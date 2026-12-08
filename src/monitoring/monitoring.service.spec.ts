import { MonitoringService } from './monitoring.service';

describe('MonitoringService', () => {
  const buildPersistingService = (overrides?: {
    upsertResult?: Record<string, unknown>;
  }) => {
    const alertRow = {
      id: 'alert-1',
      category: 'PAYMENT',
      severity: 'CRITICAL',
      event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
      title: 'Payment mismatch',
      message: 'Payment mismatch detected',
      status: 'OPEN',
      actorId: null,
      userId: null,
      entityType: 'PaymentAttempt',
      entityId: 'attempt-1',
      correlationId: 'corr-1',
      metadata: { webhookSignature: '[REDACTED]' },
      dedupeKey: 'dedupe-1',
      occurrenceCount: 1,
      firstSeenAt: new Date('2026-05-31T10:00:00.000Z'),
      lastSeenAt: new Date('2026-05-31T10:00:00.000Z'),
      createdAt: new Date('2026-05-31T10:00:00.000Z'),
      ...overrides?.upsertResult,
    };
    const prisma = {
      operationalAlert: {
        upsert: jest.fn().mockResolvedValue(alertRow),
        create: jest.fn().mockResolvedValue(alertRow),
        update: jest.fn().mockResolvedValue(alertRow),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'admin-1',
            email: 'admin@example.test',
          },
        ]),
      },
    };
    const emailService = {
      send: jest.fn().mockResolvedValue({ outboxId: 'outbox-1' }),
    };
    const notificationsService = {
      create: jest.fn().mockResolvedValue({ id: 'notification-1' }),
    };
    const service = new MonitoringService(
      prisma as any,
      undefined,
      emailService as any,
      notificationsService as any,
    );
    return { service, prisma, emailService, notificationsService };
  };

  it('redacts secrets and private payload fields before buffering alerts', () => {
    const service = new MonitoringService();

    const alert = service.emitAlert({
      category: 'PAYMENT',
      severity: 'critical',
      event: 'payment_mismatch',
      message: 'Payment mismatch detected',
      metadata: {
        token: 'jwt-token',
        cookie: 'session=raw',
        password: 'RawPassword123',
        webhookSignature: 'paystack-signature',
        paystackSecret: 'sk_live_sensitive',
        s3Key: 'PRIVATE/user_1/file.png',
        signedUrl:
          'https://bucket.s3.eu-north-1.amazonaws.com/key?X-Amz-Signature=raw',
        payment: {
          cardNumber: '4084084084084081',
          cvv: '123',
          paymentMetadata: { email: 'buyer@example.com' },
        },
      },
    });

    expect(alert.metadata).toEqual({
      token: '[REDACTED]',
      cookie: '[REDACTED]',
      password: '[REDACTED]',
      webhookSignature: '[REDACTED]',
      paystackSecret: '[REDACTED]',
      s3Key: '[REDACTED]',
      signedUrl: '[REDACTED]',
      payment: {
        cardNumber: '[REDACTED]',
        cvv: '[REDACTED]',
        paymentMetadata: { email: '[REDACTED]' },
      },
    });
    expect(JSON.stringify(alert)).not.toContain('sk_live_sensitive');
    expect(JSON.stringify(alert)).not.toContain('X-Amz-Signature');
  });

  it('buffers metric-like events for local tests without external delivery', () => {
    const service = new MonitoringService();

    service.emitMetric(
      'market_signal_duplicate_replay',
      { count: 2 },
      'RANKING',
    );

    expect(service.getBufferedAlerts()).toEqual([
      expect.objectContaining({
        category: 'RANKING',
        severity: 'info',
        event: 'market_signal_duplicate_replay',
        metadata: { count: 2 },
      }),
    ]);
  });

  it('persists critical alerts and routes redacted admin notification plus email outbox', async () => {
    const { service, prisma, emailService, notificationsService } =
      buildPersistingService();

    const alert = service.emitAlert({
      category: 'PAYMENT',
      severity: 'critical',
      event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
      message: 'Payment mismatch detected',
      correlationId: 'corr-1',
      entityType: 'PaymentAttempt',
      entityId: 'attempt-1',
      metadata: {
        webhookSignature: 'raw-signature',
        paystackSecret: 'sk_live_sensitive',
      },
    });
    await service.flushPendingPersistenceForTests();

    expect(prisma.operationalAlert.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          severity: 'CRITICAL',
          metadata: expect.objectContaining({
            webhookSignature: '[REDACTED]',
            paystackSecret: '[REDACTED]',
          }),
        }),
      }),
    );
    expect(notificationsService.create).toHaveBeenCalledWith(
      'admin-1',
      'ADMIN_ACTION',
      expect.objectContaining({
        payload: expect.objectContaining({
          operationalAlertId: 'alert-1',
          targetUrl: '/admin/monitoring?alertId=alert-1',
        }),
        suppressEmail: true,
        suppressPush: true,
      }),
    );
    expect(emailService.send).toHaveBeenCalledWith(
      'admin@example.test',
      expect.stringContaining('CRITICAL PAYMENT alert'),
      expect.not.stringContaining('sk_live_sensitive'),
      expect.not.stringContaining('raw-signature'),
      expect.objectContaining({
        scenarioKey: 'operational.alert.critical',
      }),
    );
    expect(JSON.stringify(alert)).not.toContain('sk_live_sensitive');
  });

  it('dedupes repeated alert delivery using occurrence count', async () => {
    const { service, emailService, notificationsService } =
      buildPersistingService({
        upsertResult: { occurrenceCount: 3 },
      });

    service.emitAlert({
      category: 'WEBHOOK',
      severity: 'critical',
      event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
      message: 'Payment mismatch detected',
    });
    await service.flushPendingPersistenceForTests();

    expect(notificationsService.create).not.toHaveBeenCalled();
    expect(emailService.send).not.toHaveBeenCalled();
  });

  it('creates in-app admin notifications for configured warning events without email', async () => {
    const { service, emailService, notificationsService } =
      buildPersistingService({
        upsertResult: {
          category: 'UPLOAD',
          severity: 'WARNING',
          event: 'upload_finalize_owner_mismatch',
          occurrenceCount: 1,
        },
      });

    service.emitAlert({
      category: 'UPLOAD',
      severity: 'warning',
      event: 'upload_finalize_owner_mismatch',
      message: 'Upload owner mismatch',
    });
    await service.flushPendingPersistenceForTests();

    expect(notificationsService.create).toHaveBeenCalled();
    expect(emailService.send).not.toHaveBeenCalled();
  });

  it('notifies again when a resolved alert recurs, with a fresh email key', async () => {
    const { service, prisma, emailService, notificationsService } =
      buildPersistingService({ upsertResult: { occurrenceCount: 7 } });
    (prisma.operationalAlert as any).findUnique = jest
      .fn()
      .mockResolvedValue({ status: 'RESOLVED' });

    service.emitAlert({
      category: 'PAYMENT',
      severity: 'critical',
      event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
      message: 'Payment mismatch detected',
    });
    await service.flushPendingPersistenceForTests();

    expect(notificationsService.create).toHaveBeenCalled();
    expect(emailService.send).toHaveBeenCalled();
    expect(emailService.send.mock.calls[0][4].idempotencyKey).toMatch(
      /:reopen:\d+$/,
    );
  });

  it('does not notify again while an alert stays acknowledged', async () => {
    const { service, prisma, emailService, notificationsService } =
      buildPersistingService({ upsertResult: { occurrenceCount: 7 } });
    (prisma.operationalAlert as any).findUnique = jest
      .fn()
      .mockResolvedValue({ status: 'ACKNOWLEDGED' });

    service.emitAlert({
      category: 'PAYMENT',
      severity: 'critical',
      event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
      message: 'Payment mismatch detected',
    });
    await service.flushPendingPersistenceForTests();

    expect(notificationsService.create).not.toHaveBeenCalled();
    expect(emailService.send).not.toHaveBeenCalled();
  });

  describe('flood coalescing', () => {
    const flood = (service: MonitoringService, times: number) => {
      for (let index = 0; index < times; index += 1) {
        service.emitAlert({
          category: 'SECURITY',
          severity: 'warning',
          event: 'http_auth_or_permission_failure',
          message: 'HTTP auth or permission failure',
          metadata: { status: 401, authorization: 'Bearer secret-token' },
        });
      }
    };

    it('writes one row per window for a flood and keeps an exact count', async () => {
      const { service, prisma } = buildPersistingService({
        upsertResult: { occurrenceCount: 2 },
      });
      (prisma.operationalAlert as any).updateMany = jest
        .fn()
        .mockResolvedValue({ count: 1 });

      flood(service, 1000);
      await service.flushPendingPersistenceForTests();

      expect(prisma.operationalAlert.upsert).toHaveBeenCalledTimes(1);
      expect(service.getBufferedAlerts()).toHaveLength(200);

      service.flushCoalescedForTests();
      await service.flushPendingPersistenceForTests();

      const updateMany = (prisma.operationalAlert as any).updateMany;
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany.mock.calls[0][0].data.occurrenceCount).toEqual({
        increment: 999,
      });
      expect(JSON.stringify(updateMany.mock.calls)).not.toContain(
        'secret-token',
      );
      expect(service.coalescedKeyCount()).toBe(0);
      service.onModuleDestroy();
    });

    it('carries suppressed counts into the next window upsert', async () => {
      const { service, prisma } = buildPersistingService({
        upsertResult: { occurrenceCount: 5 },
      });
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValue(1_000_000);
      flood(service, 4);
      now.mockReturnValue(1_000_000 + 61_000);
      flood(service, 1);
      await service.flushPendingPersistenceForTests();
      now.mockRestore();

      const calls = prisma.operationalAlert.upsert.mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1][0].update.occurrenceCount).toEqual({ increment: 4 });
      service.onModuleDestroy();
    });

    it('never coalesces critical alerts', async () => {
      const { service, prisma } = buildPersistingService({
        upsertResult: { occurrenceCount: 2 },
      });
      for (let index = 0; index < 3; index += 1) {
        service.emitAlert({
          category: 'PAYMENT',
          severity: 'critical',
          event: 'PAYMENT_WEBHOOK_AMOUNT_CURRENCY_MISMATCH',
          message: 'Payment mismatch detected',
        });
      }
      await service.flushPendingPersistenceForTests();
      expect(prisma.operationalAlert.upsert).toHaveBeenCalledTimes(3);
      service.onModuleDestroy();
    });

    it('bounds tracked keys under a high-cardinality flood', async () => {
      const { service, prisma } = buildPersistingService();
      (prisma.operationalAlert as any).updateMany = jest
        .fn()
        .mockResolvedValue({ count: 1 });
      for (let index = 0; index < 2000; index += 1) {
        service.emitAlert({
          category: 'SECURITY',
          severity: 'warning',
          event: 'http_auth_or_permission_failure',
          message: 'x',
          entityType: 'User',
          entityId: `user-${index}`,
        });
      }
      await service.flushPendingPersistenceForTests();
      expect(service.coalescedKeyCount()).toBeLessThanOrEqual(500);
      expect(prisma.operationalAlert.upsert).toHaveBeenCalledTimes(100);

      service.flushCoalescedForTests();
      await service.flushPendingPersistenceForTests();

      const calls = prisma.operationalAlert.upsert.mock.calls;
      expect(calls).toHaveLength(101);
      const overflow = calls[100][0];
      expect(overflow.create.entityType).toBe('AlertOverflow');
      expect(overflow.create.metadata).toEqual({ aggregatedOccurrences: 1900 });
      expect(overflow.update.occurrenceCount).toEqual({ increment: 1900 });
      // The first writer creates the row with the full aggregated count.
      expect(overflow.create.occurrenceCount).toBe(1900);
      service.onModuleDestroy();
    });

    it('waits for the first write before flushing the coalesced count', async () => {
      const order: string[] = [];
      let releaseUpsert: () => void = () => undefined;
      const { service, prisma } = buildPersistingService();
      prisma.operationalAlert.upsert.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseUpsert = () => {
              order.push('upsert');
              resolve({
                id: 'alert-1',
                occurrenceCount: 2,
                severity: 'WARNING',
              });
            };
          }),
      );
      (prisma.operationalAlert as any).updateMany = jest.fn(async () => {
        order.push('updateMany');
        return { count: 1 };
      });

      flood(service, 3);
      await new Promise((resolve) => setImmediate(resolve));
      service.flushCoalescedForTests();
      await new Promise((resolve) => setImmediate(resolve));
      releaseUpsert();
      await service.flushPendingPersistenceForTests();

      expect(order).toEqual(['upsert', 'updateMany']);
      service.onModuleDestroy();
    });

    it('can be disabled with a zero window', async () => {
      const { prisma } = buildPersistingService();
      const service = new MonitoringService(
        prisma as any,
        { get: () => '0' } as any,
      );
      flood(service, 3);
      await service.flushPendingPersistenceForTests();
      expect(prisma.operationalAlert.upsert).toHaveBeenCalledTimes(3);
    });
  });
});
