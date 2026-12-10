import { buildApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { pgPool, prisma } from './config/prisma.js';
import { initQueue, stopQueue } from './config/queue.js';
import { universalIntegrations } from './modules/engine/universalIntegrations.js';
import { ensureWorkflowTablesOnce } from './modules/workflows/workflow.schema.js';
import { registerWorkers } from './workers/registerWorkers.js';

async function start(): Promise<void> {
  await prisma.$connect();
  // BotConfig.autopilotEnabled is read by every Prisma BotConfig query, so it must exist before serving.
  await ensureWorkflowTablesOnce();
  const migratedCount = await universalIntegrations.syncLegacyOAuthVault().catch((err) => {
    logger.warn({ err }, 'Legacy OAuth vault sync deferred on startup');
    return 0;
  });
  if (migratedCount > 0) {
    logger.info({ migratedCount }, 'Synced legacy OAuth tokens into centralized vault');
  }
  await initQueue();
  await registerWorkers();

  const app = await buildApp();
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    try {
      await app.close();
      await stopQueue();
      await prisma.$disconnect();
      await pgPool.end();
      logger.info('Shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.listen({
    port: env.PORT,
    host: '0.0.0.0'
  });

  logger.info({ port: env.PORT }, 'Jeenora server listening');
}

start().catch(async (error: unknown) => {
  logger.error({ err: error }, 'Fatal startup failure');
  await stopQueue().catch(() => undefined);
  await prisma.$disconnect().catch(() => undefined);
  await pgPool.end().catch(() => undefined);
  process.exit(1);
});
