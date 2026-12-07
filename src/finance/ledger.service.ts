import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';

const LedgerAccountType = {
  ASSET: 'ASSET',
  LIABILITY: 'LIABILITY',
  REVENUE: 'REVENUE',
  EXPENSE: 'EXPENSE',
} as const;

type LedgerAccountType =
  (typeof LedgerAccountType)[keyof typeof LedgerAccountType];

const LedgerEntryDirection = {
  DEBIT: 'DEBIT',
  CREDIT: 'CREDIT',
} as const;

type LedgerEntryDirection =
  (typeof LedgerEntryDirection)[keyof typeof LedgerEntryDirection];

const LedgerTransactionType = {
  PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
  ESCROW_RELEASE: 'ESCROW_RELEASE',
  PAYOUT_DISBURSED: 'PAYOUT_DISBURSED',
  REFUND_ISSUED: 'REFUND_ISSUED',
  REVERSAL: 'REVERSAL',
} as const;

type LedgerTransactionType =
  (typeof LedgerTransactionType)[keyof typeof LedgerTransactionType];

type LedgerAmount = Prisma.Decimal | number | string;

type LedgerLine = {
  code: string;
  name: string;
  type: LedgerAccountType;
  subType: string;
  entityType?: string;
  entityId?: string;
  isSystemAccount?: boolean;
  direction: LedgerEntryDirection;
  amount: LedgerAmount;
};

type PostLedgerTransactionParams = {
  idempotencyKey: string;
  type: LedgerTransactionType;
  description: string;
  referenceType?: string;
  referenceId?: string;
  totalAmount: LedgerAmount;
  currency: string;
  baseCurrency?: string;
  baseCurrencyAmount?: LedgerAmount;
  fxRateSnapshotId?: string | null;
  metadata?: Prisma.InputJsonValue;
  createdById?: string | null;
  lines: LedgerLine[];
};

export type StandardRefundSplit = {
  releasedGross: Prisma.Decimal;
  releasedCommission: Prisma.Decimal;
  releasedNet: Prisma.Decimal;
  unreleasedGross: Prisma.Decimal;
};

const CURRENCY_CODE = /^[A-Z]{3}$/;

@Injectable()
export class LedgerService {
  constructor(private readonly prisma: PrismaService) {}

  async postTransaction(
    tx: Prisma.TransactionClient,
    params: PostLedgerTransactionParams,
  ) {
    const currency = String(params.currency ?? '')
      .trim()
      .toUpperCase();
    const baseCurrency = String(params.baseCurrency ?? currency)
      .trim()
      .toUpperCase();
    if (!CURRENCY_CODE.test(currency) || !CURRENCY_CODE.test(baseCurrency)) {
      throw new BadRequestException('LEDGER_INVALID_CURRENCY');
    }
    const roundedTotal = this.ledgerMoney(params.totalAmount);
    const lines = params.lines.map((line) => ({
      ...line,
      amount: this.ledgerMoney(line.amount),
    }));
    let debitTotal = new Prisma.Decimal(0);
    let creditTotal = new Prisma.Decimal(0);
    for (const line of lines) {
      if (line.direction === LedgerEntryDirection.DEBIT) {
        debitTotal = debitTotal.plus(line.amount);
      } else if (line.direction === LedgerEntryDirection.CREDIT) {
        creditTotal = creditTotal.plus(line.amount);
      } else {
        throw new BadRequestException('LEDGER_INVALID_DIRECTION');
      }
    }

    if (!debitTotal.equals(creditTotal)) {
      throw new BadRequestException('LEDGER_UNBALANCED_TRANSACTION');
    }

    const transactionId = randomUUID();
    const claim = await tx.ledgerTransaction.createMany({
      skipDuplicates: true,
      data: {
        id: transactionId,
        idempotencyKey: params.idempotencyKey,
        type: params.type,
        description: params.description,
        referenceType: params.referenceType ?? null,
        referenceId: params.referenceId ?? null,
        totalAmount: roundedTotal,
        currency,
        baseCurrency,
        baseCurrencyAmount: this.ledgerMoney(
          params.baseCurrencyAmount ?? params.totalAmount,
        ),
        fxRateSnapshotId: params.fxRateSnapshotId ?? null,
        metadata: params.metadata ?? Prisma.JsonNull,
        createdById: params.createdById ?? null,
      },
    });
    if (claim.count === 0) {
      const existing = await tx.ledgerTransaction.findUniqueOrThrow({
        where: { idempotencyKey: params.idempotencyKey },
        include: { entries: { include: { account: true } } },
      });
      const signature = (
        items: Array<{
          code: string;
          direction: string;
          amount: Prisma.Decimal;
        }>,
      ) =>
        items
          .filter((item) => item.amount.greaterThan(0))
          .map(
            (item) =>
              `${item.code}|${item.direction}|${item.amount.toFixed(2)}`,
          )
          .sort()
          .join('\n');
      if (
        existing.type !== params.type ||
        existing.currency !== currency ||
        existing.referenceType !== (params.referenceType ?? null) ||
        existing.referenceId !== (params.referenceId ?? null) ||
        !existing.totalAmount.equals(roundedTotal) ||
        signature(
          existing.entries.map((entry) => ({
            ...entry,
            code: entry.account.code,
          })),
        ) !== signature(lines)
      ) {
        throw new BadRequestException('LEDGER_IDEMPOTENCY_CONFLICT');
      }
      return existing;
    }

    const positiveLines = lines.filter((line) => line.amount.greaterThan(0));
    const definitions = new Map<string, LedgerLine>();
    for (const line of positiveLines) {
      const previous = definitions.get(line.code);
      if (previous && !this.sameAccountDefinition(previous, line)) {
        throw new BadRequestException('LEDGER_ACCOUNT_DEFINITION_MISMATCH');
      }
      definitions.set(line.code, { ...line, amount: 0 });
    }
    const codes = [...definitions.keys()].sort();
    if (codes.length > 0) {
      const existing = await tx.ledgerAccount.findMany({
        where: { code: { in: codes }, currency },
        select: { code: true },
      });
      const existingCodes = new Set(existing.map((account) => account.code));
      const missing = codes.filter((code) => !existingCodes.has(code));
      if (missing.length > 0) {
        await tx.ledgerAccount.createMany({
          skipDuplicates: true,
          data: missing.map((code) => {
            const line = definitions.get(code)!;
            return {
              code,
              name: line.name,
              type: line.type,
              subType: line.subType,
              entityType: line.entityType ?? null,
              entityId: line.entityId ?? null,
              currency,
              currentBalance: new Prisma.Decimal(0),
              isSystemAccount: Boolean(line.isSystemAccount),
              isActive: true,
            };
          }),
        });
      }
      const accounts = await tx.$queryRaw<
        Array<{
          id: string;
          code: string;
          type: LedgerAccountType;
          subType: string;
          entityType: string | null;
          entityId: string | null;
          isSystemAccount: boolean;
          currentBalance: Prisma.Decimal;
        }>
      >(Prisma.sql`
        SELECT "id", "code", "type", "subType", "entityType", "entityId",
               "isSystemAccount", "currentBalance"
        FROM "LedgerAccount" WHERE "code" IN (${Prisma.join(codes)}) AND "currency" = ${currency}
        ORDER BY "code" FOR UPDATE
      `);
      if (accounts.length !== codes.length) {
        throw new BadRequestException('LEDGER_ACCOUNT_LOCK_FAILED');
      }
      for (const account of accounts) {
        if (
          !this.sameAccountDefinition(account, definitions.get(account.code)!)
        ) {
          throw new BadRequestException('LEDGER_ACCOUNT_DEFINITION_MISMATCH');
        }
      }
      const byCode = new Map(
        accounts.map((account) => [account.code, account]),
      );
      const entries: Prisma.LedgerEntryCreateManyInput[] = [];
      for (const line of positiveLines) {
        const account = byCode.get(line.code)!;
        const nextBalance = account.currentBalance.plus(
          this.getBalanceDelta(account.type, line.direction, line.amount),
        );
        if (nextBalance.abs().greaterThan('9999999999999999.99')) {
          throw new BadRequestException('LEDGER_BALANCE_OUT_OF_RANGE');
        }
        account.currentBalance = nextBalance;
        entries.push({
          transactionId,
          accountId: account.id,
          direction: line.direction,
          amount: line.amount,
          balanceAfter: nextBalance,
        });
      }
      const balances = accounts.map(
        (account) => Prisma.sql`
        (${account.id}::uuid, ${account.currentBalance.toFixed(2)}::numeric)
      `,
      );
      await tx.$executeRaw(Prisma.sql`
        UPDATE "LedgerAccount" AS account
        SET "currentBalance" = balances.amount,
            "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        FROM (VALUES ${Prisma.join(balances)}) AS balances(id, amount)
        WHERE account."id" = balances.id
      `);
      await tx.ledgerEntry.createMany({ data: entries });
    }

    return tx.ledgerTransaction.findUniqueOrThrow({
      where: { id: transactionId },
      include: {
        entries: {
          include: {
            account: true,
          },
        },
      },
    });
  }

  async postStandardOrderPaymentReceived(
    tx: Prisma.TransactionClient,
    hold: {
      orderId: string | null;
      totalAmount: Prisma.Decimal;
      currency: string;
    },
  ) {
    if (!hold.orderId) {
      return null;
    }

    return this.postTransaction(tx, {
      idempotencyKey: `ledger:order:${hold.orderId}:payment_received`,
      type: LedgerTransactionType.PAYMENT_RECEIVED,
      description: `Payment received for order ${hold.orderId}`,
      referenceType: 'Order',
      referenceId: hold.orderId,
      totalAmount: hold.totalAmount,
      currency: hold.currency,
      lines: [
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: hold.totalAmount,
        },
        {
          code: 'SYSTEM:STANDARD_ORDER_ESCROW',
          name: 'Standard Order Escrow',
          type: LedgerAccountType.LIABILITY,
          subType: 'STANDARD_ORDER_ESCROW',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: hold.totalAmount,
        },
      ],
    });
  }

  async postStandardOrderShipmentRelease(
    tx: Prisma.TransactionClient,
    hold: {
      orderId: string | null;
      brandId: string;
      currency: string;
      firstReleaseAmount: Prisma.Decimal;
      firstReleaseCommissionAmount: Prisma.Decimal;
      firstReleaseNetAmount: Prisma.Decimal;
    },
  ) {
    if (!hold.orderId) {
      return null;
    }

    return this.postTransaction(tx, {
      idempotencyKey: `ledger:order:${hold.orderId}:shipment_release`,
      type: LedgerTransactionType.ESCROW_RELEASE,
      description: `Shipment release for order ${hold.orderId}`,
      referenceType: 'Order',
      referenceId: hold.orderId,
      totalAmount: hold.firstReleaseAmount,
      currency: hold.currency,
      lines: [
        {
          code: 'SYSTEM:STANDARD_ORDER_ESCROW',
          name: 'Standard Order Escrow',
          type: LedgerAccountType.LIABILITY,
          subType: 'STANDARD_ORDER_ESCROW',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: hold.firstReleaseAmount,
        },
        {
          code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
          name: 'Platform Commission Revenue',
          type: LedgerAccountType.REVENUE,
          subType: 'PLATFORM_COMMISSION',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: hold.firstReleaseCommissionAmount,
        },
        {
          code: this.getBrandWalletCode(hold.brandId),
          name: `Brand Wallet ${hold.brandId}`,
          type: LedgerAccountType.LIABILITY,
          subType: 'BRAND_AVAILABLE',
          entityType: 'BRAND',
          entityId: hold.brandId,
          direction: LedgerEntryDirection.CREDIT,
          amount: hold.firstReleaseNetAmount,
        },
      ],
    });
  }

  async postStandardOrderFinalRelease(
    tx: Prisma.TransactionClient,
    hold: {
      orderId: string | null;
      brandId: string;
      currency: string;
      secondReleaseAmount: Prisma.Decimal;
      secondReleaseCommissionAmount: Prisma.Decimal;
      secondReleaseNetAmount: Prisma.Decimal;
    },
  ) {
    if (!hold.orderId) {
      return null;
    }

    return this.postTransaction(tx, {
      idempotencyKey: `ledger:order:${hold.orderId}:final_release`,
      type: LedgerTransactionType.ESCROW_RELEASE,
      description: `Final escrow release for order ${hold.orderId}`,
      referenceType: 'Order',
      referenceId: hold.orderId,
      totalAmount: hold.secondReleaseAmount,
      currency: hold.currency,
      lines: [
        {
          code: 'SYSTEM:STANDARD_ORDER_ESCROW',
          name: 'Standard Order Escrow',
          type: LedgerAccountType.LIABILITY,
          subType: 'STANDARD_ORDER_ESCROW',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: hold.secondReleaseAmount,
        },
        {
          code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
          name: 'Platform Commission Revenue',
          type: LedgerAccountType.REVENUE,
          subType: 'PLATFORM_COMMISSION',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: hold.secondReleaseCommissionAmount,
        },
        {
          code: this.getBrandWalletCode(hold.brandId),
          name: `Brand Wallet ${hold.brandId}`,
          type: LedgerAccountType.LIABILITY,
          subType: 'BRAND_AVAILABLE',
          entityType: 'BRAND',
          entityId: hold.brandId,
          direction: LedgerEntryDirection.CREDIT,
          amount: hold.secondReleaseNetAmount,
        },
      ],
    });
  }

  async postCustomOrderPaymentReceived(
    tx: Prisma.TransactionClient,
    params: {
      customOrderId: string;
      totalAmount: number;
      currency: string;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:custom-order:${params.customOrderId}:payment_received`,
      type: LedgerTransactionType.PAYMENT_RECEIVED,
      description: `Payment received for custom order ${params.customOrderId}`,
      referenceType: 'CustomOrder',
      referenceId: params.customOrderId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      lines: [
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.totalAmount,
        },
        {
          code: 'SYSTEM:CUSTOM_ORDER_ESCROW',
          name: 'Custom Order Escrow',
          type: LedgerAccountType.LIABILITY,
          subType: 'CUSTOM_ORDER_ESCROW',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.totalAmount,
        },
      ],
    });
  }

  async postCustomOrderImmediateRelease(
    tx: Prisma.TransactionClient,
    params: {
      customOrderId: string;
      brandId: string;
      currency: string;
      amount: number;
      commissionAmount: number;
      netBrandAmount: number;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:custom-order:${params.customOrderId}:acceptance_release`,
      type: LedgerTransactionType.ESCROW_RELEASE,
      description: `Immediate custom-order release for ${params.customOrderId}`,
      referenceType: 'CustomOrder',
      referenceId: params.customOrderId,
      totalAmount: params.amount,
      currency: params.currency,
      lines: [
        {
          code: 'SYSTEM:CUSTOM_ORDER_ESCROW',
          name: 'Custom Order Escrow',
          type: LedgerAccountType.LIABILITY,
          subType: 'CUSTOM_ORDER_ESCROW',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.amount,
        },
        {
          code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
          name: 'Platform Commission Revenue',
          type: LedgerAccountType.REVENUE,
          subType: 'PLATFORM_COMMISSION',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.commissionAmount,
        },
        {
          code: this.getBrandWalletCode(params.brandId),
          name: `Brand Wallet ${params.brandId}`,
          type: LedgerAccountType.LIABILITY,
          subType: 'BRAND_AVAILABLE',
          entityType: 'BRAND',
          entityId: params.brandId,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.netBrandAmount,
        },
      ],
    });
  }

  async postCustomOrderFinalRelease(
    tx: Prisma.TransactionClient,
    params: {
      customOrderId: string;
      brandId: string;
      currency: string;
      amount: number;
      commissionAmount: number;
      netBrandAmount: number;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:custom-order:${params.customOrderId}:final_release`,
      type: LedgerTransactionType.ESCROW_RELEASE,
      description: `Final custom-order release for ${params.customOrderId}`,
      referenceType: 'CustomOrder',
      referenceId: params.customOrderId,
      totalAmount: params.amount,
      currency: params.currency,
      lines: [
        {
          code: 'SYSTEM:CUSTOM_ORDER_ESCROW',
          name: 'Custom Order Escrow',
          type: LedgerAccountType.LIABILITY,
          subType: 'CUSTOM_ORDER_ESCROW',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.amount,
        },
        {
          code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
          name: 'Platform Commission Revenue',
          type: LedgerAccountType.REVENUE,
          subType: 'PLATFORM_COMMISSION',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.commissionAmount,
        },
        {
          code: this.getBrandWalletCode(params.brandId),
          name: `Brand Wallet ${params.brandId}`,
          type: LedgerAccountType.LIABILITY,
          subType: 'BRAND_AVAILABLE',
          entityType: 'BRAND',
          entityId: params.brandId,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.netBrandAmount,
        },
      ],
    });
  }

  standardRefundSplit(hold: {
    totalAmount: Prisma.Decimal;
    firstReleasedAt: Date | null;
    firstReleaseAmount: Prisma.Decimal;
    firstReleaseCommissionAmount: Prisma.Decimal;
    firstReleaseNetAmount: Prisma.Decimal;
    secondReleasedAt: Date | null;
    secondReleaseAmount: Prisma.Decimal;
    secondReleaseCommissionAmount: Prisma.Decimal;
    secondReleaseNetAmount: Prisma.Decimal;
  }): StandardRefundSplit {
    const zero = new Prisma.Decimal(0);
    const first = hold.firstReleasedAt;
    const second = hold.secondReleasedAt;
    const releasedGross = (first ? hold.firstReleaseAmount : zero).plus(
      second ? hold.secondReleaseAmount : zero,
    );
    const releasedCommission = (
      first ? hold.firstReleaseCommissionAmount : zero
    ).plus(second ? hold.secondReleaseCommissionAmount : zero);
    const releasedNet = (first ? hold.firstReleaseNetAmount : zero).plus(
      second ? hold.secondReleaseNetAmount : zero,
    );
    const unreleasedGross = hold.totalAmount.minus(releasedGross);
    if (unreleasedGross.isNegative()) {
      throw new BadRequestException('LEDGER_REFUND_EXCEEDS_HOLD');
    }
    return { releasedGross, releasedCommission, releasedNet, unreleasedGross };
  }

  async postStandardOrderRefundReserved(
    tx: Prisma.TransactionClient,
    params: {
      refundId: string;
      orderId: string;
      brandId: string;
      currency: string;
      totalAmount: Prisma.Decimal;
      split: StandardRefundSplit;
    },
  ) {
    const { split } = params;
    const lines: LedgerLine[] = [
      {
        code: 'SYSTEM:STANDARD_ORDER_ESCROW',
        name: 'Standard Order Escrow',
        type: LedgerAccountType.LIABILITY,
        subType: 'STANDARD_ORDER_ESCROW',
        isSystemAccount: true,
        direction: LedgerEntryDirection.DEBIT,
        amount: split.unreleasedGross,
      },
      {
        code: 'SYSTEM:PLATFORM_COMMISSION_REVENUE',
        name: 'Platform Commission Revenue',
        type: LedgerAccountType.REVENUE,
        subType: 'PLATFORM_COMMISSION',
        isSystemAccount: true,
        direction: LedgerEntryDirection.DEBIT,
        amount: split.releasedCommission,
      },
      {
        code: this.getBrandWalletCode(params.brandId),
        name: `Brand Wallet ${params.brandId}`,
        type: LedgerAccountType.LIABILITY,
        subType: 'BRAND_AVAILABLE',
        entityType: 'BRAND',
        entityId: params.brandId,
        direction: LedgerEntryDirection.DEBIT,
        amount: split.releasedNet,
      },
      {
        code: 'SYSTEM:REFUND_PAYABLE',
        name: 'Refund Payable',
        type: LedgerAccountType.LIABILITY,
        subType: 'REFUND_PAYABLE',
        isSystemAccount: true,
        direction: LedgerEntryDirection.CREDIT,
        amount: params.totalAmount,
      },
    ];

    return this.postTransaction(tx, {
      idempotencyKey: `ledger:order:${params.orderId}:refund_reserved`,
      type: LedgerTransactionType.REVERSAL,
      description: `Refund reserved for order ${params.orderId}`,
      referenceType: 'StandardOrderRefund',
      referenceId: params.refundId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      lines,
    });
  }

  async postStandardOrderRefundSettled(
    tx: Prisma.TransactionClient,
    params: {
      refundId: string;
      orderId: string;
      currency: string;
      totalAmount: Prisma.Decimal;
      captureCurrency: string;
      captureAmount: Prisma.Decimal;
      exchangeRateSnapshotId?: string | null;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:order:${params.orderId}:refund_settled:${params.refundId}`,
      type: LedgerTransactionType.REFUND_ISSUED,
      description: `Provider confirmed refund for order ${params.orderId}`,
      referenceType: 'StandardOrderRefund',
      referenceId: params.refundId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      fxRateSnapshotId: params.exchangeRateSnapshotId ?? null,
      metadata: {
        captureCurrency: params.captureCurrency,
        captureAmount: params.captureAmount.toFixed(2),
      },
      lines: [
        {
          code: 'SYSTEM:REFUND_PAYABLE',
          name: 'Refund Payable',
          type: LedgerAccountType.LIABILITY,
          subType: 'REFUND_PAYABLE',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.totalAmount,
        },
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.totalAmount,
        },
      ],
    });
  }

  async postLateCaptureUnappliedReceived(
    tx: Prisma.TransactionClient,
    params: {
      recoveryId: string;
      paymentAttemptId: string;
      paymentReference: string;
      totalAmount: LedgerAmount;
      currency: string;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:late-capture:${params.paymentAttemptId}:unapplied_received`,
      type: LedgerTransactionType.PAYMENT_RECEIVED,
      description: `Unapplied late provider capture for ${params.paymentReference}`,
      referenceType: 'LateCaptureRecovery',
      referenceId: params.recoveryId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      metadata: {
        paymentAttemptId: params.paymentAttemptId,
        paymentReference: params.paymentReference,
        accountingBucket: 'UNAPPLIED_CUSTOMER_FUNDS',
        ...(params.metadata && typeof params.metadata === 'object'
          ? (params.metadata as Record<string, unknown>)
          : {}),
      } as Prisma.InputJsonValue,
      lines: [
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.totalAmount,
        },
        {
          code: 'SYSTEM:UNAPPLIED_CUSTOMER_FUNDS',
          name: 'Unapplied Customer Funds Liability',
          type: LedgerAccountType.LIABILITY,
          subType: 'UNAPPLIED_CUSTOMER_FUNDS',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.totalAmount,
        },
      ],
    });
  }

  async postExcessCaptureUnappliedReceived(
    tx: Prisma.TransactionClient,
    params: {
      captureEvidenceId: string;
      paymentAttemptId: string;
      paymentReference: string;
      providerTransactionId: string;
      totalAmount: LedgerAmount;
      currency: string;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:excess-capture:${params.captureEvidenceId}:unapplied_received`,
      type: LedgerTransactionType.PAYMENT_RECEIVED,
      description: `Unapplied additional provider capture for ${params.paymentReference}`,
      referenceType: 'PaymentCaptureEvidence',
      referenceId: params.captureEvidenceId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      metadata: {
        paymentAttemptId: params.paymentAttemptId,
        paymentReference: params.paymentReference,
        providerTransactionId: params.providerTransactionId,
        accountingBucket: 'UNAPPLIED_CUSTOMER_FUNDS',
        disposition: 'EXCESS_REVIEW',
      } as Prisma.InputJsonValue,
      lines: [
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.totalAmount,
        },
        {
          code: 'SYSTEM:UNAPPLIED_CUSTOMER_FUNDS',
          name: 'Unapplied Customer Funds Liability',
          type: LedgerAccountType.LIABILITY,
          subType: 'UNAPPLIED_CUSTOMER_FUNDS',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.totalAmount,
        },
      ],
    });
  }

  async postLateCaptureRefundSettled(
    tx: Prisma.TransactionClient,
    params: {
      recoveryId: string;
      paymentAttemptId: string;
      paymentReference: string;
      totalAmount: LedgerAmount;
      currency: string;
      providerRefundId?: string | null;
      createdById?: string | null;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:late-capture:${params.paymentAttemptId}:refund_issued`,
      type: LedgerTransactionType.REFUND_ISSUED,
      description: `Refunded unapplied late capture ${params.paymentReference}`,
      referenceType: 'LateCaptureRecovery',
      referenceId: params.recoveryId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      createdById: params.createdById ?? null,
      metadata: {
        paymentAttemptId: params.paymentAttemptId,
        paymentReference: params.paymentReference,
        providerRefundId: params.providerRefundId ?? null,
        accountingBucket: 'UNAPPLIED_CUSTOMER_FUNDS',
        ...(params.metadata && typeof params.metadata === 'object'
          ? (params.metadata as Record<string, unknown>)
          : {}),
      } as Prisma.InputJsonValue,
      lines: [
        {
          code: 'SYSTEM:UNAPPLIED_CUSTOMER_FUNDS',
          name: 'Unapplied Customer Funds Liability',
          type: LedgerAccountType.LIABILITY,
          subType: 'UNAPPLIED_CUSTOMER_FUNDS',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.totalAmount,
        },
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.totalAmount,
        },
      ],
    });
  }

  async postLateCaptureReconciliationReversal(
    tx: Prisma.TransactionClient,
    params: {
      recoveryId: string;
      paymentAttemptId: string;
      paymentReference: string;
      totalAmount: LedgerAmount;
      currency: string;
      createdById?: string | null;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:late-capture:${params.paymentAttemptId}:reconcile_reversal`,
      type: LedgerTransactionType.REVERSAL,
      description: `Reclassified unapplied late capture ${params.paymentReference} upon authorized fulfillment`,
      referenceType: 'LateCaptureRecovery',
      referenceId: params.recoveryId,
      totalAmount: params.totalAmount,
      currency: params.currency,
      createdById: params.createdById ?? null,
      metadata: {
        paymentAttemptId: params.paymentAttemptId,
        paymentReference: params.paymentReference,
        accountingBucket: 'UNAPPLIED_CUSTOMER_FUNDS',
        ...(params.metadata && typeof params.metadata === 'object'
          ? (params.metadata as Record<string, unknown>)
          : {}),
      } as Prisma.InputJsonValue,
      lines: [
        {
          code: 'SYSTEM:UNAPPLIED_CUSTOMER_FUNDS',
          name: 'Unapplied Customer Funds Liability',
          type: LedgerAccountType.LIABILITY,
          subType: 'UNAPPLIED_CUSTOMER_FUNDS',
          isSystemAccount: true,
          direction: LedgerEntryDirection.DEBIT,
          amount: params.totalAmount,
        },
        {
          code: 'SYSTEM:GATEWAY_RECEIVABLES',
          name: 'Gateway Receivables',
          type: LedgerAccountType.ASSET,
          subType: 'GATEWAY_RECEIVABLES',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: params.totalAmount,
        },
      ],
    });
  }

  async postPayoutDisbursed(
    tx: Prisma.TransactionClient,
    payout: {
      id: string;
      brandId: string;
      amount: Prisma.Decimal;
      currency: string;
    },
  ) {
    return this.postTransaction(tx, {
      idempotencyKey: `ledger:payout:${payout.id}:paid`,
      type: LedgerTransactionType.PAYOUT_DISBURSED,
      description: `Payout disbursed for brand ${payout.brandId}`,
      referenceType: 'Payout',
      referenceId: payout.id,
      totalAmount: payout.amount,
      currency: payout.currency,
      lines: [
        {
          code: this.getBrandWalletCode(payout.brandId),
          name: `Brand Wallet ${payout.brandId}`,
          type: LedgerAccountType.LIABILITY,
          subType: 'BRAND_AVAILABLE',
          entityType: 'BRAND',
          entityId: payout.brandId,
          direction: LedgerEntryDirection.DEBIT,
          amount: payout.amount,
        },
        {
          code: 'SYSTEM:BANK_SETTLEMENT',
          name: 'Bank Settlement Account',
          type: LedgerAccountType.ASSET,
          subType: 'BANK_SETTLEMENT',
          isSystemAccount: true,
          direction: LedgerEntryDirection.CREDIT,
          amount: payout.amount,
        },
      ],
    });
  }

  async listTransactions(params: {
    type?: LedgerTransactionType;
    referenceType?: string;
    referenceId?: string;
    take?: number;
  }) {
    return (this.prisma as any).ledgerTransaction.findMany({
      where: {
        ...(params.type ? { type: params.type } : {}),
        ...(params.referenceType
          ? { referenceType: params.referenceType }
          : {}),
        ...(params.referenceId ? { referenceId: params.referenceId } : {}),
      },
      take: Math.min(params.take ?? 50, 200),
      orderBy: { createdAt: 'desc' },
      include: {
        entries: {
          include: {
            account: true,
          },
        },
      },
    });
  }

  private sameAccountDefinition(
    left: Pick<
      LedgerLine,
      'type' | 'subType' | 'entityType' | 'entityId' | 'isSystemAccount'
    >,
    right: Pick<
      LedgerLine,
      'type' | 'subType' | 'entityType' | 'entityId' | 'isSystemAccount'
    >,
  ) {
    return (
      left.type === right.type &&
      left.subType === right.subType &&
      (left.entityType ?? null) === (right.entityType ?? null) &&
      (left.entityId ?? null) === (right.entityId ?? null) &&
      Boolean(left.isSystemAccount) === Boolean(right.isSystemAccount)
    );
  }

  private ledgerMoney(value: LedgerAmount) {
    let decimal: Prisma.Decimal;
    try {
      decimal = new Prisma.Decimal(
        value instanceof Prisma.Decimal ? value : String(value),
      );
    } catch {
      throw new BadRequestException('LEDGER_INVALID_AMOUNT');
    }
    if (!decimal.isFinite() || decimal.isNegative()) {
      throw new BadRequestException('LEDGER_INVALID_AMOUNT');
    }
    const amount = decimal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (amount.greaterThan('9999999999999999.99')) {
      throw new BadRequestException('LEDGER_AMOUNT_OUT_OF_RANGE');
    }
    return amount;
  }

  private getBrandWalletCode(brandId: string) {
    return `BRAND_WALLET:${brandId}`;
  }

  private getBalanceDelta(
    accountType: LedgerAccountType,
    direction: LedgerEntryDirection,
    amount: Prisma.Decimal,
  ) {
    const isDebitIncrease =
      accountType === LedgerAccountType.ASSET ||
      accountType === LedgerAccountType.EXPENSE;

    if (direction === LedgerEntryDirection.DEBIT) {
      return isDebitIncrease ? amount : amount.negated();
    }

    return isDebitIncrease ? amount.negated() : amount;
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }
}
