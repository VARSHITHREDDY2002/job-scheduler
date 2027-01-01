import { pool } from '../db/pool';
import { Job } from '../queue/types';
import { logger } from '../config/logger';

export type JobHandler = (job: Job) => Promise<void>;

function rowToJob(row: Record<string, unknown>): Job {
  return {
    id: row.id as string,
    implementationId: row.implementation_id as string,
    payload: row.payload as Record<string, unknown>,
    status: row.status as Job['status'],
    priority: row.priority as number,
    maxAttempts: row.max_attempts as number,
    attempts: row.attempts as number,
    runAt: row.run_at as Date,
    timeoutMs: row.timeout_ms as number,
    workerId: row.worker_id as string | null,
    lastError: row.last_error as string | null,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
    completedAt: row.completed_at as Date | null,
    durationMs: row.duration_ms as number | null,
    lockedAt: row.locked_at as Date | null,
  };
}

export class WorkerPool {
  private workerId: string;
  private concurrency: number;
  private pollMs: number;
  private handlers: Map<string, JobHandler> = new Map();

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = 0;

  constructor(opts: { workerId: string; concurrency?: number; pollMs?: number }) {
    this.workerId = opts.workerId;
    this.concurrency = opts.concurrency ?? 5;
    this.pollMs = opts.pollMs ?? 2_000;
  }

  register(implementationId: string, fn: JobHandler): this {
    this.handlers.set(implementationId, fn);
    return this;
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollMs);
    void this.poll();
  }

  async poll(): Promise<void> {
    const available = this.concurrency - this.running;
    if (available <= 0) return;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `UPDATE jobs
         SET status    = 'running',
             worker_id = $1,
             locked_at = NOW(),
             attempts  = attempts + 1
         WHERE id IN (
           SELECT id FROM jobs
           WHERE status = 'pending'
             AND run_at <= NOW()
           ORDER BY priority DESC, created_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [this.workerId, available],
      );

      for (const row of rows) {
        await client.query(
          `INSERT INTO job_runs (job_id, attempt, worker_id, started_at)
           VALUES ($1, $2, $3, NOW())`,
          [row.id, row.attempts, this.workerId],
        );
      }

      await client.query('COMMIT');
      for (const row of rows) {
        this.running++;
        void this.execute(rowToJob(row)).finally(() => {
          this.running--;
        });
      }
      logger.info({ count: rows.length }, 'Jobs fetched');
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ error }, 'Failed to fetch jobs');
    } finally {
      client.release();
    }
  }

  async execute(job: Job): Promise<void> {
    const startedAt = new Date();
    const client = await pool.connect();
    try {
      const handler = this.handlers.get(job.implementationId);
      if (!handler) {
        throw new Error(`No implementation registered for "${job.implementationId}"`);
      }

      let timerId: ReturnType<typeof setTimeout>;

      await Promise.race([
        handler(job),
        new Promise<never>((_, reject) => {
          timerId = setTimeout(() => {
            reject(new Error(`Job timed out after ${job.timeoutMs}ms`));
          }, job.timeoutMs);
        }),
      ]).finally(() => clearTimeout(timerId!));

      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();

      await client.query('BEGIN');

      // mark job completed — WHERE status = 'running' ensures a job cancelled
      // mid-execution keeps its 'cancelled' status and is not overwritten
      const { rowCount } = await client.query(
        `UPDATE jobs
         SET status = 'completed', completed_at = NOW(),
             duration_ms = $2, worker_id = NULL, locked_at = NULL
         WHERE id = $1 AND status = 'running'`,
        [job.id, durationMs],
      );

      // update job_runs with result
      await client.query(
        `UPDATE job_runs
         SET finished_at = NOW(), success = true, duration_ms = $3
         WHERE job_id = $1 AND attempt = $2`,
        [job.id, job.attempts, durationMs],
      );

      await client.query('COMMIT');

      if (rowCount === 0) {
        logger.info({ jobId: job.id }, 'Job completed but was already cancelled — skipping');
      } else {
        logger.info({ jobId: job.id, durationMs }, 'Job completed');
      }

    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});

      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      const errorMessage = error instanceof Error ? error.message : String(error);
      const hasRetriesLeft = job.attempts < job.maxAttempts;
      const rescheduleAt = hasRetriesLeft
        ? new Date(Date.now() + Math.pow(2, job.attempts) * 5_000)
        : null;

      const client2 = await pool.connect();
      try {
        await client2.query('BEGIN');

        // mark job failed or re-queue for retry — AND status = 'running' guard
        // preserves 'cancelled' if job was cancelled while running
        if (rescheduleAt) {
          await client2.query(
            `UPDATE jobs
             SET status = 'pending', last_error = $2,
                 run_at = $3, worker_id = NULL, locked_at = NULL
             WHERE id = $1 AND status = 'running'`,
            [job.id, errorMessage, rescheduleAt],
          );
        } else {
          await client2.query(
            `UPDATE jobs
             SET status = 'failed', last_error = $2,
                 worker_id = NULL, locked_at = NULL
             WHERE id = $1 AND status = 'running'`,
            [job.id, errorMessage],
          );
        }

        // update job_runs with failure
        await client2.query(
          `UPDATE job_runs
           SET finished_at = NOW(), success = false, error = $3, duration_ms = $4
           WHERE job_id = $1 AND attempt = $2`,
          [job.id, job.attempts, errorMessage, durationMs],
        );

        await client2.query('COMMIT');
      } catch (dbErr) {
        await client2.query('ROLLBACK').catch(() => {});
        logger.error({ dbErr, jobId: job.id }, 'Failed to update job status after failure');
      } finally {
        client2.release();
      }

      logger.error({ jobId: job.id, error: errorMessage }, 'Job failed');
    } finally {
      client.release();
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer!);
    const client = await pool.connect();
    try {
      await client.query(
        `UPDATE jobs
         SET status = 'pending', worker_id = NULL, locked_at = NULL
         WHERE status = 'running' AND worker_id = $1`,
        [this.workerId],
      );
      logger.info({ workerId: this.workerId }, 'Worker stopped, jobs re-queued');
    } catch (error) {
      logger.error({ error }, 'Failed to re-queue jobs on stop');
    } finally {
      client.release();
    }
  }
}
