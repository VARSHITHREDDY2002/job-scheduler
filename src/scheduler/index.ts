import { pool } from '../db/pool';
import { logger } from '../config/logger';

// Polls for jobs stuck in 'running' longer than their timeout
// (handles crashed workers so jobs never get permanently stuck).
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollMs: number;

  constructor(pollMs = 10_000) {
    this.pollMs = pollMs;
  }

  start(): void {
    logger.info({ pollMs: this.pollMs }, 'Scheduler started');
    this.timer = setInterval(() => void this.reapStalledJobs(), this.pollMs);
    void this.reapStalledJobs();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    logger.info('Scheduler stopped');
  }

  private async reapStalledJobs(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query<{
        id: string;
        attempts: number;
        max_attempts: number;
        timeout_ms: number;
      }>(
        `SELECT id, attempts, max_attempts, timeout_ms
         FROM jobs
         WHERE status = 'running'
           AND locked_at < NOW() - (timeout_ms || ' milliseconds')::INTERVAL
         FOR UPDATE SKIP LOCKED`,
      );

      if (rows.length > 0) {
        logger.warn({ count: rows.length }, 'Reaping stalled jobs');
      }

      for (const row of rows) {
        if (row.attempts >= row.max_attempts) {
          await client.query(
            `UPDATE jobs
             SET status = 'failed', last_error = 'Job timed out',
                 worker_id = NULL, locked_at = NULL
             WHERE id = $1`,
            [row.id],
          );
        } else {
          const delayMs = Math.pow(2, row.attempts) * 5_000;
          const retryAt = new Date(Date.now() + delayMs);
          await client.query(
            `UPDATE jobs
             SET status = 'pending', last_error = 'Job timed out (retrying)',
                 run_at = $2, worker_id = NULL, locked_at = NULL
             WHERE id = $1`,
            [row.id, retryAt],
          );
          logger.info({ jobId: row.id, retryAt }, 'Stalled job re-queued');
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      logger.error({ err }, 'Scheduler tick error');
    } finally {
      client.release();
    }
  }
}
