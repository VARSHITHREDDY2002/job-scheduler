# Job Scheduler - Learning Notes

## Q: What is `name` vs `handler` — how are they different?

`name` was just a human-readable label (e.g. "Send welcome email to user 42"). It had zero effect on execution.

`handler` was the key that told the worker which function to run (e.g. "send-email").

They were redundant. We removed both and replaced with a single `implementationId` which is what actually matters — it identifies which worker function to call.

---

## Q: What does `handler` store — is it the payload?

No. `handler` (now `implementationId`) stores the **string key** of the function to run. `payload` stores the input data passed into that function. They are two separate fields.

```json
{
  "implementationId": "send-email",
  "payload": { "to": "bob@example.com" }
}
```

---

## Q: How does a job scheduler work — implementationId and payload?

Yes, exactly:
1. You register an implementation (function) in the worker with a key
2. You push a job to the queue with `implementationId` + `payload`
3. Worker picks up the job, looks up the function by `implementationId`, executes it with `payload`

---

## Q: What does `runAt` mean — why do we need it?

`runAt` means "don't execute this job before this time." It is for **delayed jobs**.

Examples:
- Send a reminder email 24 hours from now
- Charge a subscription on the 1st of next month
- Retry something after a cooldown period

If you don't set it, it defaults to now and runs immediately.

---

## Q: What is a pool and what does it do?

A pool is a collection of pre-opened database connections that your app reuses.

Without pool: every request opens a connection → queries → closes it (slow, expensive)

With pool: app opens 20 connections at startup, requests grab an idle one, use it, return it (fast)

You only need a raw connection (`pool.connect()`) when doing a **transaction**, because all queries in a transaction must run on the same connection.

---

## Q: We just gave the database a name like `job_scheduler` — how does the pool find whether that database exists?

The pool passes the credentials (host, port, database name, user, password) to Postgres. Postgres itself checks:
- Does this user exist?
- Does this database exist?
- Is the password correct?

If yes → connection opened. If no → throws an error.

The pool itself does not know or check — it just hands the config to Postgres and Postgres accepts or rejects it.

---

## Q: If Postgres is not started at all, what does the pool do?

The pool throws a connection refused error:

```
Error: connect ECONNREFUSED 127.0.0.1:5432
```

It waits up to `connectionTimeoutMillis` (5 seconds in our config) for a response, then gives up. Nobody is listening on port 5432 so it fails immediately.

---

## Q: Docker Postgres vs local Postgres — which is better?

**Docker** is better for a project like this because:
- No local install needed, no version conflicts
- Anyone can run the project with just `docker-compose up`
- Isolated — your local Postgres stays clean
- Easy reset with `docker-compose down -v`

---

## Q: Our pool says `host: localhost` — how does it connect to Docker's Postgres?

Docker maps the container's port to your localhost:

```yaml
ports:
  - '5432:5432'   # your machine:5432 → docker container:5432
```

So the app talks to `localhost:5432` as normal. Docker transparently forwards it to Postgres inside the container. The app has no idea it's Docker — it just sees localhost:5432 either way.

---

## Q: What exactly does Docker do — how does the port work?

Docker:
1. **Creates an isolated environment** (container) — has its own OS, filesystem, network
2. **Runs Postgres inside it** — Postgres listens on port 5432 inside the container
3. **Punches a hole** — maps container's 5432 to your machine's 5432

```
Your Machine                    Docker
─────────────────────────────────────────────
                                ┌─────────────────┐
                                │   Container      │
                                │                  │
App (pool → localhost:5432) ───►│ 5432 → 5432      │
                                │   Postgres       │
                                │   running here   │
                                └─────────────────┘
```

```yaml
ports:
  - '5432:5432'
#    ^^^^  ^^^^
#    your  container's
#    machine port  port
```

When your app says `localhost:5432`, your OS receives it, Docker intercepts it and forwards it into the container where Postgres is actually running.

The left side (`5432:...`) is YOUR machine's port. The right side (`...:5432`) is the container's port. They don't have to be the same — you could do `6000:5432` and your app would connect on `localhost:6000`.

---

## Q: What does migrate do?

Migration runs your SQL files against the database to create the tables. Steps:

1. Creates a `schema_migrations` table to track which files have already run
2. Loops through migration files (`001_initial.sql` etc.)
3. For each file — checks if already applied → if yes skip, if no → run it and record it

Run once after starting Docker: `npm run migrate`

If you add new tables in future — add a new SQL file, run migrate again. Only the new file runs.

---

## Q: What does `schema_migrations` table do?

It's just a record-keeping table to track which SQL files have been applied:

```
version              applied_at
─────────────────────────────────────────
001_initial          2026-12-23 10:00:00
```

Before running any file it checks — row exists? → skip. No row? → run it, then insert a row. Prevents running the same SQL file twice.

---

## What tables do we have?

**`jobs`** — the main queue
```
id, implementation_id, payload, status, priority,
max_attempts, attempts, run_at, timeout_ms,
worker_id, last_error, duration_ms,
created_at, updated_at, completed_at, locked_at
```

**`job_runs`** — history of every attempt
```
id, job_id, attempt, worker_id,
started_at, finished_at, success, error, duration_ms
```

**`schema_migrations`** — migration tracker
```
version, applied_at
```

---

## Q: What does the scheduler do?

The scheduler runs every 10 seconds and looks for jobs stuck in `running` longer than their `timeout_ms`. This handles crashed workers — if a worker dies mid-job, the job stays `running` forever. The scheduler fixes this:

- `attempts >= maxAttempts` → mark as `failed`
- `attempts < maxAttempts` → put back to `pending` with exponential back-off delay

It uses `FOR UPDATE SKIP LOCKED` so multiple schedulers never fix the same job twice.

---

## Q: What is `FOR UPDATE SKIP LOCKED`?

When a SELECT query locks rows, other workers that try to access the same rows can either:
- Wait for the lock to release
- Skip those rows and move on (`SKIP LOCKED`)

We use `SKIP LOCKED` so multiple workers never pick the same job. Each worker gets different rows atomically. No coordination needed between workers — Postgres handles it.

---

## Q: Why do we use transactions (BEGIN/COMMIT)?

A single query is always atomic. But multiple queries together are NOT automatically atomic — another worker can jump in between them.

Transactions group multiple queries into one atomic operation:
```sql
BEGIN
  query 1
  query 2
  query 3
COMMIT   -- all three land at once, or none do
```

If anything fails → `ROLLBACK` → all changes undone.

---

## Q: Why does `claimJobs` do SELECT + UPDATE in one query?

To avoid a race condition. If you do them separately:
```
worker 1: SELECT job → finds job A
worker 2: SELECT job → also finds job A   ← gap here
worker 1: UPDATE job A → running
worker 2: UPDATE job A → running          ← same job claimed twice!
```

By combining into one query with `FOR UPDATE SKIP LOCKED`, find + claim is atomic. No gap. No duplicates.

---

## Q: What is `client.release()`? Why use `finally`?

`pool.connect()` gives you an exclusive connection from the pool. You MUST call `client.release()` when done or that connection is stuck forever — pool runs out of connections.

`finally` ensures release always runs even if an error is thrown:
```ts
const client = await pool.connect();
try {
  // queries
} catch (err) {
  // handle error
} finally {
  client.release();  // ← always runs
}
```

---

## How the WorkerPool was built — step by step

### 1. Register implementations
```ts
private handlers: Map<string, JobHandler> = new Map();

register(implementationId: string, fn: JobHandler): this {
  this.handlers.set(implementationId, fn);
  return this;
}
```
Just stores functions in a Map keyed by implementationId.

### 2. start() — sets up polling
```ts
start(): void {
  this.timer = setInterval(() => void this.poll(), this.pollMs);
  void this.poll();  // run immediately too
}
```
Runs `poll()` every 2 seconds AND immediately on start.

### 3. poll() — claims available jobs
```ts
const available = this.concurrency - this.running;
if (available <= 0) return;  // at max concurrency, skip
```
Only picks up as many jobs as there are free slots.

Then in a transaction:
- SELECT pending jobs `FOR UPDATE SKIP LOCKED`
- UPDATE them to `running`
- INSERT into `job_runs` with `started_at`
- COMMIT
- Call `execute()` for each job

### 4. execute() — runs the job
```ts
this.running++;
// Promise.race — handler vs timeout
await Promise.race([
  handler(job),
  new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('timed out')), job.timeoutMs)
  )
]);
// success → markCompleted, update job_runs
// failure → markFailed or re-queue with back-off
this.running--;
```

### 5. stop() — graceful shutdown
```ts
clearInterval(this.timer);  // stop polling new jobs
// put all running jobs of this worker back to pending
UPDATE jobs SET status = 'pending' WHERE worker_id = this.workerId
```

---

## Q: How does stop() get called on Ctrl+C?

```ts
process.on('SIGINT', () => void shutdown())  // Ctrl+C sends SIGINT
```

OS sends SIGINT signal → Node catches it → calls shutdown() → calls workerPool.stop().

If the process crashes (not Ctrl+C) → no signal → stop() never runs → scheduler's stall reaper catches stuck jobs.

---

## Q: What is exponential back-off?

When a job fails, instead of retrying immediately (which could hammer a failing service), we wait longer each time:

```
attempt 1 fails → wait 10s   (2^1 * 5000)
attempt 2 fails → wait 20s   (2^2 * 5000)
attempt 3 fails → wait 40s   (2^3 * 5000)
attempt 4 fails → mark failed permanently
```

We set `run_at = future time` and put status back to `pending`. Workers see it but skip it until `run_at <= NOW()`.

---

## Q: What is `Promise.race` for timeout?

Two promises race — whichever resolves/rejects first wins:

```ts
await Promise.race([
  handler(job),                    // actual work
  new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('timed out')), job.timeoutMs)
  )
])
```

- Handler finishes first → success
- Timeout fires first → throws error → job marked failed

Without this, a hanging handler blocks a concurrency slot forever.

---

## Q: What is `running` counter for?

Tracks how many jobs are currently executing in this worker:

```ts
private running = 0;

// in poll():
const available = this.concurrency - this.running;
if (available <= 0) return;  // at max, don't pick more

// around execute():
this.running++;
void this.execute(job).finally(() => this.running--);
```

`.finally()` ensures counter decrements whether job succeeds or fails.

---

## Full end-to-end flow

```
POST /api/jobs { implementationId, payload }
    ↓
INSERT into jobs table, status = 'pending'
    ↓
Worker polls every 2s
    ↓
available = concurrency - running > 0?
    ↓
SELECT pending jobs FOR UPDATE SKIP LOCKED
UPDATE to 'running', INSERT job_runs
    ↓
execute() called
    ↓
Promise.race(handler, timeout)
    ↓
success → UPDATE jobs completed, UPDATE job_runs
failed  → retries left? → pending with delay
          no retries → failed permanently
    ↓
Ctrl+C → stop() → re-queue running jobs → exit
crashed → scheduler reaps stalled jobs every 10s
```

---

## Q: What does `RETURNING *` do?

After an UPDATE or INSERT, Postgres normally returns nothing — just "1 row affected." `RETURNING *` tells Postgres to return the actual rows after the operation.

```sql
UPDATE jobs SET attempts = attempts + 1 WHERE id = $1
-- returns nothing, you don't know new values

UPDATE jobs SET attempts = attempts + 1 WHERE id = $1 RETURNING *
-- returns the row with attempts already incremented
```

This is important because it gives you the **post-update** values, not the stale pre-update snapshot.

---

## Q: What was the stale attempts bug and how was it fixed?

**The bug — SELECT then UPDATE separately:**
```
Step 1 → SELECT rows  →  row.attempts = 0  (snapshot at this moment)
Step 2 → UPDATE SET attempts = attempts + 1  →  DB now has attempts = 1
Step 3 → rowToJob(row)  →  job.attempts = 0  ← STALE!
```

`job.attempts` in memory was 0, DB had 1. So when execute() ran:
- `INSERT job_runs (attempt = row.attempts + 1)` — worked by coincidence (manual +1)
- `UPDATE job_runs WHERE attempt = job.attempts` — looked for attempt 0 → found nothing → job_runs never got success/failure written

**The fix — single `UPDATE ... RETURNING *`:**
```sql
UPDATE jobs
SET status = 'running', attempts = attempts + 1 ...
WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)
RETURNING *
```

`RETURNING *` gives back rows with `attempts = 1` already set. Everything downstream uses the correct value.

---

## Q: Why is `worker_id` stored on the jobs table when job_runs already has it?

They serve different purposes:

| Column | Purpose |
|---|---|
| `jobs.worker_id` | Who owns this job **right now** (live state) — set to NULL after completion |
| `job_runs.worker_id` | Who ran each attempt **historically** (audit log) — permanent |

`jobs.worker_id` is needed for `stop()`:
```sql
UPDATE jobs SET status = 'pending'
WHERE status = 'running' AND worker_id = $1
```
When a worker shuts down it needs to find ONLY the jobs IT is currently holding. You can't do this from `job_runs` alone because job_runs has ALL historical attempts — same job could have been tried by worker-1 (failed), then worker-2 (currently running). Without `worker_id` on jobs you can't find "jobs currently held by worker-2" with one simple query.

`jobs.worker_id` is a denormalization — the truth is in job_runs but we copy it to jobs so shutdown is a single fast query.

---

## Q: What is the ghost timer problem and how was it fixed?

`Promise.race` runs BOTH promises — the handler AND the timeout timer. If the handler finishes first, the timer is still running in the background for the remaining duration.

**Problem:**
```ts
await Promise.race([
  handler(job),          // finishes in 2s
  new Promise((_, reject) =>
    setTimeout(() => reject(...), 30_000)  // still ticking for 28 more seconds
  )
]);
// handler done, but setTimeout ghost runs for 28 more seconds
```

With 100 completed jobs you have 100 ghost timers keeping Node.js alive.

**Fix — save the timer id and clear it in `.finally()`:**
```ts
let timerId: ReturnType<typeof setTimeout>;

await Promise.race([
  handler(job),
  new Promise<never>((_, reject) => {
    timerId = setTimeout(() => reject(...), job.timeoutMs);
  }),
]).finally(() => clearTimeout(timerId));
// whether handler succeeds, fails, or times out — timer is cleared
```

---

## Q: What is AbortController and do we need it?

`AbortController` lets you signal a running async operation to stop. You'd pass the signal to the handler:

```ts
const controller = new AbortController();
await Promise.race([
  handler(job, controller.signal),
  new Promise<never>((_, reject) => {
    setTimeout(() => {
      controller.abort();  // tell handler to stop
      reject(new Error('timed out'));
    }, job.timeoutMs);
  }),
]);
```

The handler would then check `signal.aborted` or pass it to fetch:
```ts
await fetch('https://...', { signal });  // fetch cancels the HTTP call
```

**Why we didn't add it:** JavaScript cannot force-kill a Promise. AbortSignal is cooperative — the handler has to actively check it. Our handlers don't make external HTTP calls so the signal would be ignored. The `clearTimeout` fix is all we actually needed. AbortSignal is useful when handlers use `fetch` or other APIs that natively support it.

---

## Q: What is a worker heartbeat and do we need it?

A worker heartbeat is when workers periodically update a `last_heartbeat` timestamp in a `workers` table every few seconds to prove they're alive. A monitor checks — if `last_heartbeat < NOW() - 30s` → worker is dead → re-queue its jobs immediately.

**We don't need it** because:
- Our stall reaper already handles crashed workers
- When a worker crashes, its jobs sit in `running` state
- Stall reaper runs every 10s and finds `locked_at < NOW() - timeout_ms` → re-queues them
- It doesn't matter WHY the job is stuck — crashed worker, slow handler, deadlock — stall reaper fixes it regardless

Heartbeat gives you faster recovery (don't wait for timeout) and visibility into which workers are alive. For correctness, stall reaper is sufficient.

---

## Q: What if ALL workers crash? How do we handle that?

The scheduler does NOT need to know workers crashed. Here's why:

When all workers crash, their jobs stay in DB with `status = 'running'`. Stall reaper finds them after `timeout_ms` and re-queues to `pending`. Jobs are safe — not lost, just waiting.

**The pending jobs just sit there until a worker comes back online.** This is correct behavior.

**How production systems handle "all workers down":**

1. **Process manager** — Run workers with `pm2` or `systemd`. Worker process dies → auto-restarts.
2. **Kubernetes** — Run workers as pods with `restartPolicy: Always`. Pod crashes → Kubernetes restarts it.
3. **Alerting** — Monitor `pending` job count. If `pending` keeps growing and nothing moves to `running` for X minutes → fire an alert → someone restarts workers.

**Key insight:** Job schedulers separate **durability** (jobs survive in DB) from **liveness** (workers are running). Our system guarantees durability. Liveness is an infrastructure concern — pm2, Kubernetes, or alerting handles it, not the scheduler.

This is how Sidekiq, BullMQ, and Celery work too.

---

## New APIs built

### `GET /api/jobs/:id/runs`
Returns run history for a job — every attempt with worker, timing, success/failure.

### `POST /api/jobs/batch`
Enqueue up to 100 jobs in one transaction. Body: `{ jobs: [...] }`. All succeed or all fail together.

### `GET /api/jobs/metrics`
Returns counts by status:
```json
{ "pending": 12, "running": 3, "completed": 45, "failed": 2, "cancelled": 1, "total": 63 }
```
**Note:** `/metrics` route must be registered BEFORE `/:id` in Express, otherwise Express treats the string "metrics" as a job id.

### `POST /api/jobs/:id/retry`
Re-queues a `failed` job immediately with `run_at = NOW()`. Only works on jobs in `failed` state.

### `PATCH /api/jobs/:id` — cancellation while running
Before: could only cancel `pending` jobs.
After: cancels both `pending` and `running` jobs. Query uses `AND status IN ('pending', 'running')` so already-completed or failed jobs can't be cancelled.

---

## Q: How does job cancellation work while a job is running?

When you cancel a running job via `PATCH /api/jobs/:id`, the DB sets `status = 'cancelled'`. But the worker already has the job in memory and is executing the handler.

**The problem:** when the handler finishes, `execute()` would do:
```sql
UPDATE jobs SET status = 'completed' WHERE id = $1
```
This overwrites `cancelled` with `completed` — cancellation is lost.

**The fix — add `AND status = 'running'` to the WHERE clause:**
```sql
UPDATE jobs SET status = 'completed' WHERE id = $1 AND status = 'running'
```
If the job was cancelled mid-execution, its status is now `cancelled`, not `running`. So this UPDATE affects 0 rows — the cancellation is preserved. Same guard is added to the failure path.

---

## Q: Is this project sufficient for SDE-2?

**What's strong (interviewers notice):**
- `FOR UPDATE SKIP LOCKED` — specific distributed systems knowledge
- Stall reaper — shows you thought about failure modes
- `UPDATE ... RETURNING *` — no stale reads
- Exponential backoff retry
- Concurrency control with `running` counter
- Graceful shutdown on SIGTERM/SIGINT
- Connection pooling + transactions correctly
- Cancellation guard (`AND status = 'running'`)

**What's missing:**
- Tests — biggest gap. SDE-2 is expected to write tests. Even a few integration tests that enqueue a job and assert it gets picked up shows maturity.
- UUID validation on `:id` params — if someone passes `abc` as an id, Postgres throws a raw error instead of a clean 400.

**Next steps to make it deployable:**
1. Add Dockerfile for API and worker
2. Add API + worker back to docker-compose
3. Deploy to Railway or Render (free tier, one-click Postgres)

