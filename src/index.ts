import 'dotenv/config';
import { createApp } from './api';
import { checkDb } from './db/pool';
import { Scheduler } from './scheduler';
import { logger } from './config/logger';

const PORT = Number(process.env.PORT ?? 3000);
const SCHEDULER_POLL_MS = Number(process.env.SCHEDULER_POLL_MS ?? 10_000);

async function main(): Promise<void> {
  await checkDb();

  const scheduler = new Scheduler(SCHEDULER_POLL_MS);
  scheduler.start();

  const app = createApp();
  const server = app.listen(PORT, () => {
    logger.info({ port: PORT }, 'API server listening');
    logger.info('POST /api/jobs  — create a job');
    logger.info('GET  /api/jobs  — list jobs');
    logger.info('GET  /api/jobs/:id — get a job');
    logger.info('PATCH /api/jobs/:id — update / cancel a job');
  });

  const shutdown = async (): Promise<void> => {
    logger.info('Shutting down...');
    scheduler.stop();
    server.close(() => process.exit(0));
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  logger.error({ err }, 'Fatal startup error');
  process.exit(1);
});
