-- Migration 001: initial schema for distributed job scheduler

-- Enum for job status lifecycle
CREATE TYPE job_status AS ENUM (
  'pending',    -- queued, waiting to run
  'running',    -- currently being executed by a worker
  'completed',  -- finished successfully
  'failed',     -- exhausted all retries
  'cancelled'   -- manually cancelled
);

-- Core jobs table
CREATE TABLE IF NOT EXISTS jobs (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  implementation_id  TEXT NOT NULL,                      -- identifies which worker function to run
  payload            JSONB NOT NULL DEFAULT '{}',        -- input data passed to the implementation
  status          job_status NOT NULL DEFAULT 'pending',
  priority        SMALLINT NOT NULL DEFAULT 0,        -- higher = picked first
  max_attempts    SMALLINT NOT NULL DEFAULT 3,
  attempts        SMALLINT NOT NULL DEFAULT 0,
  run_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),  -- earliest allowed execution time (for delayed jobs)
  timeout_ms      INTEGER NOT NULL DEFAULT 30000,     -- per-attempt timeout
  worker_id       TEXT,                               -- ID of the worker currently running this
  last_error      TEXT,                               -- last failure message
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ,
  duration_ms     INTEGER,                              -- total time taken by the last successful run
  locked_at       TIMESTAMPTZ                           -- when the worker claimed this job
);

-- Index for the hot path: workers looking for pending jobs ordered by priority + run_at
CREATE INDEX IF NOT EXISTS idx_jobs_queue
  ON jobs (priority DESC, run_at ASC)
  WHERE status = 'pending';

-- Index for status queries (dashboard / API listing)
CREATE INDEX IF NOT EXISTS idx_jobs_status
  ON jobs (status, created_at DESC);

-- Execution history (each attempt is recorded separately)
CREATE TABLE IF NOT EXISTS job_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt     SMALLINT NOT NULL,
  worker_id   TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  success     BOOLEAN,
  error       TEXT,
  duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_job_runs_job_id ON job_runs (job_id, attempt);

-- Trigger: keep updated_at current
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_jobs_updated_at
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
