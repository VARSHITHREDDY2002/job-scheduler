import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { Job, CreateJobInput, UpdateJobInput } from './types';
import { logger } from '../config/logger';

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

export async function enqueue(input: CreateJobInput): Promise<Job> {
  const { rows } = await pool.query(
    `INSERT INTO jobs
       (implementation_id, payload, priority, max_attempts, run_at, timeout_ms)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      input.implementationId,
      JSON.stringify(input.payload),
      input.priority,
      input.maxAttempts,
      input.runAt,
      input.timeoutMs,
    ],
  );

  const job = rowToJob(rows[0]);
  logger.info({ jobId: job.id, implementationId: job.implementationId }, 'Job enqueued');
  return job;
}

export async function getJob(id: string): Promise<Job | null> {
  const { rows } = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
  if (rows.length === 0) return null;
  return rowToJob(rows[0]);
}

export interface ListJobsOptions {
  status?: Job['status'];
  implementationId?: string;
  limit?: number;
  offset?: number;
}

export async function listJobs(opts: ListJobsOptions = {}): Promise<{ jobs: Job[]; total: number }> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (opts.status) {
    conditions.push(`status = $${p++}`);
    params.push(opts.status);
  }
  if (opts.implementationId) {
    conditions.push(`implementation_id = $${p++}`);
    params.push(opts.implementationId);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;

  const [dataRes, countRes] = await Promise.all([
    pool.query(
      `SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT $${p} OFFSET $${p + 1}`,
      [...params, limit, offset],
    ),
    pool.query(`SELECT COUNT(*) FROM jobs ${where}`, params),
  ]);

  return {
    jobs: dataRes.rows.map(rowToJob),
    total: parseInt(countRes.rows[0].count, 10),
  };
}

export async function updateJob(id: string, input: UpdateJobInput): Promise<Job | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (input.priority !== undefined) {
    sets.push(`priority = $${p++}`);
    params.push(input.priority);
  }
  if (input.runAt !== undefined) {
    sets.push(`run_at = $${p++}`);
    params.push(input.runAt);
  }
  if (input.status === 'cancelled') {
    sets.push(`status = 'cancelled'`);
  }

  if (sets.length === 0) return getJob(id);

  params.push(id);

  // when cancelling, only allow pending or running (not already completed/failed)
  const whereExtra = input.status === 'cancelled'
    ? `AND status IN ('pending', 'running')`
    : '';

  const { rows } = await pool.query(
    `UPDATE jobs SET ${sets.join(', ')} WHERE id = $${p} ${whereExtra} RETURNING *`,
    params,
  );

  if (rows.length === 0) return null;
  return rowToJob(rows[0]);
}

export async function enqueueBatch(inputs: CreateJobInput[]): Promise<Job[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const jobs: Job[] = [];
    for (const input of inputs) {
      const { rows } = await client.query(
        `INSERT INTO jobs (implementation_id, payload, priority, max_attempts, run_at, timeout_ms)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [input.implementationId, JSON.stringify(input.payload), input.priority, input.maxAttempts, input.runAt, input.timeoutMs],
      );
      jobs.push(rowToJob(rows[0]));
    }
    await client.query('COMMIT');
    logger.info({ count: jobs.length }, 'Batch enqueued');
    return jobs;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export interface JobMetrics {
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
}

export async function getMetrics(): Promise<JobMetrics> {
  const { rows } = await pool.query(
    `SELECT status, COUNT(*)::int AS count FROM jobs GROUP BY status`,
  );
  const metrics: JobMetrics = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0 };
  for (const row of rows) {
    (metrics as unknown as Record<string, number>)[row.status] = row.count;
    metrics.total += row.count;
  }
  return metrics;
}

export async function retryJob(id: string): Promise<Job | null> {
  const { rows } = await pool.query(
    `UPDATE jobs
     SET status = 'pending', last_error = NULL,
         run_at = NOW(), worker_id = NULL, locked_at = NULL
     WHERE id = $1 AND status = 'failed'
     RETURNING *`,
    [id],
  );
  if (rows.length === 0) return null;
  logger.info({ jobId: id }, 'Job queued for retry');
  return rowToJob(rows[0]);
}


// Claims up to `limit` pending jobs atomically.
// No two workers ever receive the same row.
export async function claimJobs(
  workerId: string,
  limit: number,
  client: PoolClient,
): Promise<Job[]> {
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
       ORDER BY priority DESC, run_at ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [workerId, limit],
  );

  return rows.map(rowToJob);
}

export async function markCompleted(jobId: string, durationMs: number, client: PoolClient): Promise<void> {
  await client.query(
    `UPDATE jobs
     SET status = 'completed', completed_at = NOW(), duration_ms = $2,
         worker_id = NULL, locked_at = NULL
     WHERE id = $1`,
    [jobId, durationMs],
  );
}

export async function markFailed(
  jobId: string,
  error: string,
  rescheduleAt: Date | null,
  client: PoolClient,
): Promise<void> {
  if (rescheduleAt) {
    await client.query(
      `UPDATE jobs
       SET status = 'pending', last_error = $2,
           run_at = $3, worker_id = NULL, locked_at = NULL
       WHERE id = $1`,
      [jobId, error, rescheduleAt],
    );
  } else {
    await client.query(
      `UPDATE jobs
       SET status = 'failed', last_error = $2,
           worker_id = NULL, locked_at = NULL
       WHERE id = $1`,
      [jobId, error],
    );
  }
}

export interface JobRun {
  id: string;
  jobId: string;
  attempt: number;
  workerId: string;
  startedAt: Date;
  finishedAt: Date;
  success: boolean;
  error: string | null;
  durationMs: number;
}

export async function getJobRuns(jobId: string): Promise<JobRun[]> {
  const { rows } = await pool.query(
    `SELECT * FROM job_runs WHERE job_id = $1 ORDER BY attempt ASC`,
    [jobId],
  );
  return rows.map((r) => ({
    id: r.id as string,
    jobId: r.job_id as string,
    attempt: r.attempt as number,
    workerId: r.worker_id as string,
    startedAt: r.started_at as Date,
    finishedAt: r.finished_at as Date,
    success: r.success as boolean,
    error: r.error as string | null,
    durationMs: r.duration_ms as number,
  }));
}

export async function recordRun(
  jobId: string,
  attempt: number,
  workerId: string,
  startedAt: Date,
  finishedAt: Date,
  success: boolean,
  error: string | null,
  client: PoolClient,
): Promise<void> {
  const durationMs = finishedAt.getTime() - startedAt.getTime();
  await client.query(
    `INSERT INTO job_runs
       (job_id, attempt, worker_id, started_at, finished_at, success, error, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [jobId, attempt, workerId, startedAt, finishedAt, success, error, durationMs],
  );
}
