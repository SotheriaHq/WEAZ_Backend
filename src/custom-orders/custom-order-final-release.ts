import { ConflictException } from '@nestjs/common';
import { CustomOrderLedgerAllocationStatus, CustomOrderLedgerAllocationType, Prisma } from '@prisma/client';
import type { LedgerService } from 'src/finance/ledger.service';

// Ordinary explicit and automatic receipt share this exact transition.
// Call only while holding the canonical capture/brand/order lifecycle locks.
export async function releaseFreshCustomFinalAllocation(
  tx: Prisma.TransactionClient,
  ledger: LedgerService,
  customOrderId: string,
  brandId: string,
  acceptedAt: Date,
) {
  const changed = await tx.customOrderLedgerAllocation.updateMany({
    where: {
      customOrderId,
      allocationType: CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
      status: CustomOrderLedgerAllocationStatus.HELD,
      eligibleAt: null,
      payoutId: null,
      paidOutAt: null,
      reversedAt: null,
      reversalReason: null,
    },
    data: {
      status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
      eligibleAt: acceptedAt,
    },
  });
  if (changed.count > 1) throw new ConflictException('CUSTOM_ORDER_FINAL_ALLOCATION_NOT_UNIQUE');
  if (changed.count !== 1) return false;
  const finalAllocation = await tx.customOrderLedgerAllocation.findFirst({
    where: {
      customOrderId,
      allocationType: CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
      status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
      eligibleAt: acceptedAt,
    },
    select: { amount: true, commissionAmount: true, netBrandAmount: true, currency: true },
  });
  if (!finalAllocation) throw new ConflictException('CUSTOM_ORDER_FINAL_ALLOCATION_CHANGED');
  await ledger.postCustomOrderFinalRelease(tx, {
    customOrderId, brandId,
    currency: finalAllocation.currency,
    amount: Number(finalAllocation.amount),
    commissionAmount: Number(finalAllocation.commissionAmount),
    netBrandAmount: Number(finalAllocation.netBrandAmount),
  });
  return true;
}
