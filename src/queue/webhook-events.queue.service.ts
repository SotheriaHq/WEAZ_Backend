import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  WEBHOOK_EVENTS_QUEUE,
  WEBHOOK_PAYMENT_PROCESS_JOB,
  WEBHOOK_PAYOUT_PROCESS_JOB,
} from './queue.constants';

export interface PaymentWebhookProcessJob {
  version?: 2;
  receiptId?: string;
  gateway: string;
  payload?: Record<string, any>;
  providerEventKey: string;
  reference: string;
  correlationId?: string;
}

export function paymentWebhookJobId(providerEventKey: string): string {
  return `payment-${createHash('sha256').update(providerEventKey).digest('hex').slice(0, 48)}`;
}

export interface PayoutWebhookProcessJob {
  payload: Record<string, any>;
  providerEventKey: string;
  payoutId: string;
  providerEventType: string;
  correlationId?: string;
}

@Injectable()
export class WebhookEventsQueueService {
  constructor(
    @InjectQueue(WEBHOOK_EVENTS_QUEUE) private readonly queue: Queue,
  ) {}

  async getRedisClient(): Promise<any> {
    return (this.queue as any).client;
  }

  async enqueuePaymentWebhook(job: PaymentWebhookProcessJob): Promise<void> {
    const minimal: PaymentWebhookProcessJob = {
      version: 2,
      receiptId: job.receiptId,
      gateway: job.gateway,
      providerEventKey: job.providerEventKey,
      reference: job.reference,
      correlationId: job.correlationId,
    };
    await this.queue.add(WEBHOOK_PAYMENT_PROCESS_JOB, minimal, {
      jobId: paymentWebhookJobId(job.providerEventKey),
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: true,
      removeOnFail: 500,
    });
  }

  async enqueuePayoutWebhook(job: PayoutWebhookProcessJob): Promise<void> {
    await this.queue.add(WEBHOOK_PAYOUT_PROCESS_JOB, job, {
      jobId: `payout-${createHash('sha256').update(job.providerEventKey).digest('hex').slice(0, 48)}`,
      attempts: 8,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: true,
      removeOnFail: 500,
    });
  }
}
