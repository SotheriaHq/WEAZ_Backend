import './common/observability/sentry.instrument';
import { initSentry } from './common/observability/sentry.instrument';
initSentry();
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import {
  PAYMENT_QUEUE_WORKER_HEARTBEAT_KEY,
  PAYMENT_QUEUE_WORKER_HEARTBEAT_TTL_SECONDS,
} from './common/runtime/payment-runtime.keys';
import { QueueWorkerModule } from './queue/queue-worker.module';
import { buildRedisConnection } from './queue/queue.config';

async function bootstrap() {
  if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME) throw new Error('ISOLATED_COMMERCE_SHARED_RUNTIME_DENIED');
  const app = await NestFactory.createApplicationContext(QueueWorkerModule, {
    logger: ['log', 'warn', 'error'],
  });
  await app.init();

  const config = app.get(ConfigService);
  const redis = new Redis(buildRedisConnection(config));

  const publishHeartbeat = async () => {
    try {
      await redis.set(
        PAYMENT_QUEUE_WORKER_HEARTBEAT_KEY,
        JSON.stringify({
          runAt: new Date().toISOString(),
          role: 'queue-worker',
          pid: process.pid,
          nodeEnv: String(process.env.NODE_ENV ?? 'unknown'),
        }),
        'EX',
        PAYMENT_QUEUE_WORKER_HEARTBEAT_TTL_SECONDS,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[Worker] Failed to publish heartbeat: ${message}`);
    }
  };

  await publishHeartbeat();
  const heartbeatTimer = setInterval(() => {
    void publishHeartbeat();
  }, 30_000);
  heartbeatTimer.unref();

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Worker] ${signal} received, shutting down...`);
    clearInterval(heartbeatTimer);

    const forceExit = setTimeout(() => {
      console.error('[Worker] Shutdown exceeded 8s; forcing exit.');
      process.exit(1);
    }, 8_000);
    forceExit.unref();

    try {
      await redis.quit();
    } catch {
      try {
        redis.disconnect();
      } catch {
        // Heartbeat connection already gone.
      }
    }

    try {
      await app.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[Worker] Error during app.close(): ${message}`);
    }

    clearTimeout(forceExit);
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void bootstrap().catch((error) => {
  console.error('[Worker] FATAL failed to start:', error);
  process.exit(1);
});
