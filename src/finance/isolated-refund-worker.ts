import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaModule } from 'src/prisma/prisma.module';
import { LedgerService } from './ledger.service';
import { CustomOrderQueueRefundsService } from 'src/custom-orders/queue/custom-order-queue-refunds.service';
import { RefundProviderClient } from './refund-provider.client';
import { PrivateRestrictedRefundTransport } from './isolated-restricted-refund-transport';
import { PrivateRestrictedRefundProvider } from './isolated-restricted-refund-provider';
import { readIsolatedRefundScope } from './isolated-refund-profile';

/** No HTTP listener, schedulers, general BullMQ workers, webhook handlers or
 * notification processors are started by this application context. */
@Module({
  imports: [PrismaModule],
  providers: [LedgerService, CustomOrderQueueRefundsService,
    {provide:PrivateRestrictedRefundTransport,useFactory:()=>{readIsolatedRefundScope();return new PrivateRestrictedRefundTransport(fetch);}},
    {provide:RefundProviderClient,useClass:PrivateRestrictedRefundProvider}],
})
export class IsolatedRefundWorkerModule {}

/** Explicit invocation only, after B250's external isolation and action-time
 * approval gates. No automatic launch, no task discovery or retry loop. */
export async function runIsolatedRefundWorker(): Promise<boolean> {
  if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME) throw new Error('Separate worker environment required');
  readIsolatedRefundScope();
  const app = await NestFactory.createApplicationContext(IsolatedRefundWorkerModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    return await app.get(CustomOrderQueueRefundsService).processIsolatedRefund();
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== '--exact-isolated-refund') {
    console.error('Isolated refund worker invocation denied.');
    process.exitCode = 1;
  } else {
    void runIsolatedRefundWorker().then((processed) => {
      console.log(processed ? 'Exact isolated refund step processed.' : 'Exact isolated refund step incomplete; review required.');
      if (!processed) process.exitCode = 1;
    }).catch(() => {
      // No ORM errors, URLs, credentials or provider responses in console.
      console.error('Exact isolated refund worker denied or incomplete; review isolated audit evidence.');
      process.exitCode = 1;
    });
  }
}
