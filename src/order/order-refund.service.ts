import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  StandardOrderRefundsService,
  StandardRefundTrigger,
} from 'src/finance/standard-order-refunds.service';

interface InitiateOrderRefundParams {
  orderId: string;
  reason: string;
  trigger: StandardRefundTrigger;
  actorId?: string;
}

@Injectable()
export class OrderRefundService {
  constructor(private readonly refunds: StandardOrderRefundsService) {}

  async initiateRefund(
    tx: Prisma.TransactionClient,
    params: InitiateOrderRefundParams,
  ) {
    const refund = await this.refunds.requestInTransaction(tx, {
      orderId: params.orderId,
      trigger: params.trigger,
      reason: params.reason,
      actorId: params.actorId ?? null,
    });
    return {
      orderId: refund.orderId,
      refundId: refund.id,
      paymentAttemptId: refund.paymentAttemptId,
      status: refund.status,
      amount: refund.amount,
      currency: refund.currency,
      alreadyRefunded: refund.status === 'SETTLED',
    };
  }
}
