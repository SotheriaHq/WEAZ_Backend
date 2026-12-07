import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { SystemConfigModule } from 'src/admin/system-config/system-config.module';
import { StandardOrderEscrowService } from './standard-order-escrow.service';
import { LedgerService } from './ledger.service';
import { CommissionService } from './commission.service';
import { ReconciliationService } from './reconciliation.service';
import { FinancialDocumentsService } from './financial-documents.service';
import { StandardOrderFinanceSyncService } from './standard-order-finance-sync.service';
import { SettlementPolicyService } from './settlement-policy.service';
import { SettlementCalculatorService } from './settlement-calculator.service';
import { SettlementSnapshotService } from './settlement-snapshot.service';
import { SettlementBackfillService } from './settlement-backfill.service';
import { CustomOrderFinanceSyncService } from './custom-order-finance-sync.service';
import { BrandBalanceService } from './brand-balance.service';
import { RefundProviderClient } from './refund-provider.client';
import { StandardOrderRefundsService } from './standard-order-refunds.service';
import { LateCaptureRecoveryService } from './late-capture-recovery.service';
import { ExcessCaptureRefundsService } from './excess-capture-refunds.service';
import { NotificationsModule } from 'src/notifications/notifications.module';

@Module({
  imports: [PrismaModule, SystemConfigModule, NotificationsModule],
  providers: [
    RefundProviderClient,
    StandardOrderRefundsService,
    LateCaptureRecoveryService,
    ExcessCaptureRefundsService,
    StandardOrderEscrowService,
    BrandBalanceService,
    LedgerService,
    CommissionService,
    ReconciliationService,
    FinancialDocumentsService,
    StandardOrderFinanceSyncService,
    CustomOrderFinanceSyncService,
    SettlementPolicyService,
    SettlementCalculatorService,
    SettlementSnapshotService,
    SettlementBackfillService,
  ],
  exports: [
    RefundProviderClient,
    StandardOrderRefundsService,
    LateCaptureRecoveryService,
    ExcessCaptureRefundsService,
    StandardOrderEscrowService,
    BrandBalanceService,
    LedgerService,
    CommissionService,
    ReconciliationService,
    FinancialDocumentsService,
    StandardOrderFinanceSyncService,
    CustomOrderFinanceSyncService,
    SettlementPolicyService,
    SettlementCalculatorService,
    SettlementSnapshotService,
    SettlementBackfillService,
  ],
})
export class FinanceModule {}
