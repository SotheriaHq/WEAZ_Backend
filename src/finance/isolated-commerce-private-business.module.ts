import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrivateIsolatedScopeModule } from './isolated-commerce-private-scope';
import { PrivateRestrictedCheckoutModule } from './isolated-restricted-checkout-provider';
import { PrivateCheckoutLease } from './private-checkout-lease';
import { PaymentService } from 'src/payment/payment.service';
import { FxRateService } from 'src/payment/fx-rate.service';
import { LegalService } from 'src/legal/legal.service';
import { StandardOrderFinanceSyncService } from './standard-order-finance-sync.service';
import { CustomOrderFinanceSyncService } from './custom-order-finance-sync.service';
import { StandardOrderEscrowService } from './standard-order-escrow.service';
import { FinancialDocumentsService } from './financial-documents.service';
import { LedgerService } from './ledger.service';
import { SettlementCalculatorService } from './settlement-calculator.service';
import { SettlementPolicyService } from './settlement-policy.service';
import { SettlementSnapshotService } from './settlement-snapshot.service';
import { CommissionService } from './commission.service';
import { BrandBalanceService } from './brand-balance.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { FeatureFlagsService } from 'src/admin/feature-flags/feature-flags.service';
import { ReviewEligibilityService } from 'src/reviews/review-eligibility.service';
import { CustomOrdersService } from 'src/custom-orders/custom-orders.service';
import { CustomOrderDisputeService } from 'src/custom-orders/custom-order-dispute.service';
import { CustomOrderPricingService } from 'src/custom-order-pricing/custom-order-pricing.service';
import { CustomOrderRuleValidatorService } from 'src/custom-order-pricing/custom-order-rule-validator.service';
import { CustomOrderQueueService } from 'src/custom-orders/queue/custom-order-queue.service';
import { CustomOrderRefundService } from 'src/custom-orders/custom-order-refund.service';
import { CustomOrderSideEffectsService } from 'src/custom-orders/custom-order-side-effects.service';
import { CustomOrderAccessService } from 'src/custom-orders/custom-order-access.service';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { BagValidationService } from 'src/bagging/bag-validation.service';
@Module({
 imports:[PrivateIsolatedScopeModule,PrivateRestrictedCheckoutModule],
 providers:[ConfigService,PrivateCheckoutLease,PaymentService,FxRateService,LegalService,StandardOrderFinanceSyncService,
   CustomOrderFinanceSyncService,StandardOrderEscrowService,FinancialDocumentsService,LedgerService,SettlementCalculatorService,
   SettlementPolicyService,SettlementSnapshotService,CommissionService,BrandBalanceService,SystemConfigService,FeatureFlagsService,
   ReviewEligibilityService,CustomOrdersService,CustomOrderDisputeService,CustomOrderPricingService,CustomOrderRuleValidatorService,
   CustomOrderQueueService,CustomOrderRefundService,CustomOrderSideEffectsService,CustomOrderAccessService,BrandPermissionService,BagValidationService],
 exports:[PaymentService,CustomOrdersService,CustomOrderDisputeService],
})
export class PrivateIsolatedCommerceBusinessModule {}
