import { z } from 'zod';

export type JobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface Job {
  id: string;
  implementationId: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  priority: number;
  maxAttempts: number;
  attempts: number;
  runAt: Date;
  timeoutMs: number;
  workerId: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  durationMs: number | null;
  lockedAt: Date | null;
}

export interface JobRun {
  id: string;
  jobId: string;
  attempt: number;
  workerId: string;
  startedAt: Date;
  finishedAt: Date | null;
  success: boolean | null;
  error: string | null;
  durationMs: number | null;
}

export const CreateJobSchema = z.object({
  implementationId: z.string().min(1).max(255),
  payload: z.record(z.unknown()).optional().default({}),
  priority: z.number().int().min(-100).max(100).optional().default(0),
  maxAttempts: z.number().int().min(1).max(10).optional().default(3),
  runAt: z
    .string()
    .datetime()
    .optional()
    .transform((v) => (v ? new Date(v) : new Date())),
  timeoutMs: z.number().int().min(1000).max(600_000).optional().default(30_000),
});

export type CreateJobInput = z.infer<typeof CreateJobSchema>;

export const UpdateJobSchema = z.object({
  priority: z.number().int().min(-100).max(100).optional(),
  runAt: z
    .string()
    .datetime()
    .optional()
    .transform((v) => (v ? new Date(v) : undefined)),
  status: z.enum(['cancelled']).optional(),
});

export type UpdateJobInput = z.infer<typeof UpdateJobSchema>;
