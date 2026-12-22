import { EmailPriority, NotificationType } from '@prisma/client';
import { NotificationRegistry } from 'src/notifications/notifications.registry';
import { getEmailPriorityForScenario, getEmailScenarioKey, isEmailScenarioEnabledByDefault, renderNotificationEmail } from 'src/notifications/email.policy';
import { PaymentReviewSlaService } from './payment-review-sla.service';
import { duePaymentReviewStages, paymentReviewSlaCandidatesQuery } from './payment-review-sla-query';
import { buyerPaymentStatusNotice, BUYER_PAYMENT_REVIEW_REMINDER } from './payment-status-notice';

const HOUR = 60 * 60 * 1000;
const observedAt = new Date('2026-12-22T10:00:00Z');
const later = (hours: number) => new Date(observedAt.getTime() + hours * HOUR);
const candidate = { id: '12345678-1234-1234-1234-123456789abc', reference: 'TH-UC-review-fixture', observedAt };
const attempt = { ...candidate, buyerId: 'buyer-owner', provider: 'PAYSTACK', correlationId: null };

describe('payment review SLA stages', () => {
  it('uses capture observation time, including exact boundaries, suppresses repeat reminder and superseded 24h alert', () => {
    expect(duePaymentReviewStages(observedAt, later(2 - 1 / HOUR), [])).toEqual({ buyer: false, admin: null });
    expect(duePaymentReviewStages(observedAt, later(2), [])).toEqual({ buyer: true, admin: null });
    expect(duePaymentReviewStages(observedAt, later(24), ['BUYER_2H'])).toEqual({ buyer: false, admin: 'ADMIN_24H' });
    expect(duePaymentReviewStages(observedAt, later(48), ['BUYER_2H','ADMIN_24H'])).toEqual({ buyer: false, admin: 'ADMIN_48H' });
    expect(duePaymentReviewStages(observedAt, later(72), ['BUYER_2H','ADMIN_48H'])).toEqual({ buyer: false, admin: null });
    expect(duePaymentReviewStages(observedAt, later(100), [])).toEqual({ buyer: true, admin: 'ADMIN_48H' });
  });

  it('uses safe owner status link and neutral reassurance without payment or refund promises', () => {
    expect(BUYER_PAYMENT_REVIEW_REMINDER).toContain('still reviewing your payment');
    expect(BUYER_PAYMENT_REVIEW_REMINDER).toContain('Please don’t pay again');
    expect(BUYER_PAYMENT_REVIEW_REMINDER).not.toMatch(/refund|bank|discrepancy|mismatch/i);
    const event = buyerPaymentStatusNotice(attempt, 'REVIEW', true);
    expect(event).toMatchObject({ recipientId: 'buyer-owner', opts: { payload: { status:'REVIEW', reviewReminder:true, targetUrl: '/bag/payment-return?reference=TH-UC-review-fixture&gateway=PAYSTACK&statusOnly=1' } } });
    expect(buyerPaymentStatusNotice(attempt, 'PAID', true)?.opts?.payload).not.toHaveProperty('reviewReminder');
    expect(buyerPaymentStatusNotice({ ...attempt, buyerId:null }, 'REVIEW', true)).toBeNull();
  });

  it('registers the reminder as a permitted transactional notification and email without exposing technical evidence', () => {
    const event = buyerPaymentStatusNotice(attempt, 'REVIEW', true)!;
    const config = NotificationRegistry.createDefault().getConfig(NotificationType.PAYMENT_STATUS_UPDATED)!;
    const validated = config.schema.validate(event.opts!.payload);
    expect(validated.error).toBeUndefined();
    const message = config.formatter({ payload: validated.value });
    expect(message).toBe(BUYER_PAYMENT_REVIEW_REMINDER);
    const scenario = getEmailScenarioKey(NotificationType.PAYMENT_STATUS_UPDATED, validated.value);
    expect(isEmailScenarioEnabledByDefault(scenario)).toBe(true);
    expect(getEmailPriorityForScenario(NotificationType.PAYMENT_STATUS_UPDATED, scenario)).toBe(EmailPriority.P1_TRANSACTIONAL);
    const email = renderNotificationEmail({ appName:'ARU', heading:'Payment status updated', message, notificationType: NotificationType.PAYMENT_STATUS_UPDATED, payload:validated.value, targetUrl:'https://example.invalid/bag/payment-return?reference=TH-UC-review-fixture&statusOnly=1' });
    expect(email.text).toContain('still reviewing your payment');
    expect(email.text).toContain('Please don’t pay again');
    expect(config.schema.validate({...validated.value,status:'PAID'}).error).toBeDefined();
  });

  it('bounds candidates and includes only persisted capture evidence/current unresolved state', () => {
    const query = paymentReviewSlaCandidatesQuery(later(48), 1000);
    expect(query.sql).toContain('PaymentReviewSlaMarker');
    expect(query.sql).toContain('PROVIDER_EVIDENCE_DISCREPANCY');
    expect(query.sql).toContain('rawStatus');
    expect(query.sql).toContain('COMMITTED');
    expect(query.sql).toContain('SETTLED');
    expect(query.values.at(-1)).toBe(120);
  });

  function fixture() {
    let markers: string[] = [];
    let current = true;
    const tx = {
      $queryRaw: jest.fn(async (...args: unknown[]) => Array.isArray(args[0]) ? [attempt] : current ? [candidate] : []),
      paymentReviewSlaMarker: {
        findMany: jest.fn(async () => markers.map(stage => ({stage}))),
        create: jest.fn(async ({data}) => { markers.push(data.stage); }),
        createMany: jest.fn(async ({data}) => { for (const row of data) if (!markers.includes(row.stage)) markers.push(row.stage); }),
      },
      operationalAlert: {
        upsert: jest.fn(async ({create}) => ({ id:'alert', ...create })),
        update: jest.fn(),
      },
    };
    const prisma = { $queryRaw: jest.fn(async () => [candidate]), $transaction: jest.fn(async work => work(tx)) };
    const notifications = { stagePaymentStatusEvents: jest.fn(async () => 1), stageFinancePaymentReviewEscalation: jest.fn(async () => 1) };
    return { service: new PaymentReviewSlaService(prisma as any, notifications as any), tx, prisma, notifications, resolve: () => {current = false;}, markers: () => markers };
  }

  it('stages a single shopper outbox and distinct admin escalation exactly once across sweeps', async () => {
    const f = fixture();
    await f.service.sweep(later(2));
    await f.service.sweep(later(3));
    await f.service.sweep(later(24));
    await f.service.sweep(later(25));
    await f.service.sweep(later(48));
    await f.service.sweep(later(60));
    expect(f.notifications.stagePaymentStatusEvents).toHaveBeenCalledTimes(1);
    expect(f.notifications.stageFinancePaymentReviewEscalation).toHaveBeenCalledTimes(2);
    expect(f.tx.operationalAlert.upsert.mock.calls.map(([args]) => args.create.severity)).toEqual(['HIGH','CRITICAL']);
    expect(f.markers()).toEqual(['BUYER_2H','ADMIN_24H','ADMIN_48H']);
    expect(f.tx.operationalAlert.update).toHaveBeenCalledTimes(2);
  });

  it('does not send stale notices if capture was resolved between candidate selection and lock', async () => {
    const f = fixture();
    f.resolve();
    expect(await f.service.sweep(later(60))).toMatchObject({ skipped:1, buyerNotices:0, adminEscalations:0 });
    expect(f.notifications.stagePaymentStatusEvents).not.toHaveBeenCalled();
    expect(f.tx.operationalAlert.upsert).not.toHaveBeenCalled();
  });

  it('bounds work time as well as selected candidates while keeping unprocessed stages eligible next sweep', async () => {
    const f = fixture();
    f.prisma.$queryRaw.mockResolvedValue([candidate, {...candidate,id:'other'}]);
    const clock = jest.spyOn(Date,'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(46_000);
    try {
      expect(await f.service.sweep(later(2))).toMatchObject({ scanned:2, buyerNotices:1, deferred:1 });
      expect(f.prisma.$transaction).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });
  it('old backlog creates only one critical alert and disabled notification is not retried', async () => {
    const f = fixture();
    f.notifications.stagePaymentStatusEvents.mockResolvedValue(0);
    await f.service.sweep(later(90));
    await f.service.sweep(later(91));
    expect(f.notifications.stagePaymentStatusEvents).toHaveBeenCalledTimes(1);
    expect(f.notifications.stageFinancePaymentReviewEscalation).toHaveBeenCalledTimes(1);
    expect(f.markers()).toEqual(['BUYER_2H','ADMIN_48H','ADMIN_24H']);
  });
});
