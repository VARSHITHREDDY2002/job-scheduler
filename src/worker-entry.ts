import 'dotenv/config';
import { v4 as uuidv4 } from 'uuid';
import { checkDb } from './db/pool';
import { WorkerPool } from './worker';
import { Job } from './queue/types';
import { logger } from './config/logger';

const WORKER_ID = process.env.WORKER_ID ?? `worker-${uuidv4()}`;
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 5);
const POLL_MS = Number(process.env.WORKER_POLL_MS ?? 2_000);

async function main(): Promise<void> {
  await checkDb();

  const workerPool = new WorkerPool({
    workerId: WORKER_ID,
    concurrency: CONCURRENCY,
    pollMs: POLL_MS,
  });

  workerPool.register('send-email', async (job: Job) => {
    logger.info({ jobId: job.id, payload: job.payload }, '[send-email] Sending email...');
    await new Promise((r) => setTimeout(r, 500));
    logger.info({ jobId: job.id }, '[send-email] Email sent');
  });

  workerPool.register('generate-report', async (job: Job) => {
    logger.info({ jobId: job.id, payload: job.payload }, '[generate-report] Generating report...');
    await new Promise((r) => setTimeout(r, 1_000));
    logger.info({ jobId: job.id }, '[generate-report] Report done');
  });

  workerPool.start();
  logger.info({ workerId: WORKER_ID, concurrency: CONCURRENCY }, 'Worker started');

  const shutdown = async (): Promise<void> => {
    logger.info('Worker shutting down...');
    await workerPool.stop();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  logger.error({ err }, 'Worker fatal error');
  process.exit(1);
});
