import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { enqueue, enqueueBatch, getJob, getJobRuns, getMetrics, listJobs, retryJob, updateJob } from '../../queue';
import { CreateJobSchema, UpdateJobSchema } from '../../queue/types';
import { logger } from '../../config/logger';

export const jobsRouter = Router();

// POST /api/jobs — enqueue a new job
jobsRouter.post('/', async (req: Request, res: Response) => {
  const parse = CreateJobSchema.safeParse(req.body);
  if (!parse.success) {
    return res.status(400).json({ error: 'Invalid request body', details: parse.error.flatten() });
  }

  try {
    const job = await enqueue(parse.data);
    return res.status(201).json({
      jobId: job.id,
      implementationId: job.implementationId,
      status: job.status,
      priority: job.priority,
      runAt: job.runAt,
      createdAt: job.createdAt,
    });
  } catch (err) {
    logger.error({ err }, 'Failed to enqueue job');
    return res.status(500).json({ error: 'Failed to enqueue job' });
  }
});

// POST /api/jobs/batch — enqueue multiple jobs in one transaction
jobsRouter.post('/batch', async (req: Request, res: Response) => {
  const BatchSchema = z.object({ jobs: z.array(CreateJobSchema).min(1).max(100) });
  const parse = BatchSchema.safeParse(req.body);
  if (!parse.success) {
    return res.status(400).json({ error: 'Invalid request body', details: parse.error.flatten() });
  }

  try {
    const jobs = await enqueueBatch(parse.data.jobs);
    return res.status(201).json({ jobs: jobs.map((j) => ({ jobId: j.id, implementationId: j.implementationId, status: j.status })), count: jobs.length });
  } catch (err) {
    logger.error({ err }, 'Failed to enqueue batch');
    return res.status(500).json({ error: 'Failed to enqueue batch' });
  }
});

// GET /api/jobs/metrics — counts by status
// NOTE: must be registered before /:id or Express will treat "metrics" as an id
jobsRouter.get('/metrics', async (_req: Request, res: Response) => {
  try {
    const metrics = await getMetrics();
    return res.json(metrics);
  } catch (err) {
    logger.error({ err }, 'Failed to get metrics');
    return res.status(500).json({ error: 'Failed to get metrics' });
  }
});

// GET /api/jobs — list jobs (?status= ?implementationId= ?limit= ?offset=)
jobsRouter.get('/', async (req: Request, res: Response) => {
  const QuerySchema = z.object({
    status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']).optional(),
    implementationId: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional().default(50),
    offset: z.coerce.number().int().min(0).optional().default(0),
  });

  const parse = QuerySchema.safeParse(req.query);
  if (!parse.success) {
    return res.status(400).json({ error: 'Invalid query params', details: parse.error.flatten() });
  }

  try {
    const result = await listJobs({
      status: parse.data.status,
      implementationId: parse.data.implementationId,
      limit: parse.data.limit,
      offset: parse.data.offset,
    });
    return res.json({ jobs: result.jobs, total: result.total, limit: parse.data.limit, offset: parse.data.offset });
  } catch (err) {
    logger.error({ err }, 'Failed to list jobs');
    return res.status(500).json({ error: 'Failed to list jobs' });
  }
});

// GET /api/jobs/:id — get a single job
jobsRouter.get('/:id', async (req: Request, res: Response) => {
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    return res.json(job);
  } catch (err) {
    logger.error({ err }, 'Failed to get job');
    return res.status(500).json({ error: 'Failed to get job' });
  }
});

// GET /api/jobs/:id/runs — run history for a job
jobsRouter.get('/:id/runs', async (req: Request, res: Response) => {
  try {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const runs = await getJobRuns(req.params.id);
    return res.json({ runs });
  } catch (err) {
    logger.error({ err }, 'Failed to get job runs');
    return res.status(500).json({ error: 'Failed to get job runs' });
  }
});

// PATCH /api/jobs/:id — update priority / runAt / cancel
jobsRouter.patch('/:id', async (req: Request, res: Response) => {
  const parse = UpdateJobSchema.safeParse(req.body);
  if (!parse.success) {
    return res.status(400).json({ error: 'Invalid request body', details: parse.error.flatten() });
  }

  try {
    const job = await updateJob(req.params.id, parse.data);
    if (!job) return res.status(404).json({ error: 'Job not found or cannot be cancelled' });
    return res.json(job);
  } catch (err) {
    logger.error({ err }, 'Failed to update job');
    return res.status(500).json({ error: 'Failed to update job' });
  }
});

// POST /api/jobs/:id/retry — re-queue a failed job immediately
jobsRouter.post('/:id/retry', async (req: Request, res: Response) => {
  try {
    const job = await retryJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found or not in failed state' });
    return res.json(job);
  } catch (err) {
    logger.error({ err }, 'Failed to retry job');
    return res.status(500).json({ error: 'Failed to retry job' });
  }
});
