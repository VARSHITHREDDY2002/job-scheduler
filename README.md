# Distributed Job Scheduler

A distributed job scheduler built with Node.js, TypeScript, and PostgreSQL.

## How it works

1. You push a job to the queue via the API (`implementationId` + `payload`)
2. Workers pick up jobs from the queue and execute them
3. If a job fails it retries automatically with exponential back-off
4. Multiple workers can run simultaneously — PostgreSQL ensures no two workers ever pick the same job

## Prerequisites

- Node.js 20+
- Docker

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Start PostgreSQL

```bash
docker-compose up -d
```

This starts a Postgres container on `localhost:5432`.

### 3. Run migrations

```bash
npm run migrate
```

This creates the `jobs` and `job_runs` tables in the database.

### 4. Start the API server

```bash
npm run dev
```

API will be available at `http://localhost:3000`.

### 5. Start the worker (separate terminal)

```bash
npm run worker
```

## API

### Create a job

```bash
POST /api/jobs
```

```json
{
  "implementationId": "send-email",
  "payload": { "to": "bob@example.com" }
}
```

Response:

```json
{
  "jobId": "b3f1a2c4-...",
  "implementationId": "send-email",
  "status": "pending",
  "createdAt": "2026-12-23T10:00:00Z"
}
```

### Get a job

```bash
GET /api/jobs/:id
```

### List jobs

```bash
GET /api/jobs?status=pending&implementationId=send-email&limit=50&offset=0
```

### Cancel a job

```bash
PATCH /api/jobs/:id
```

```json
{ "status": "cancelled" }
```

## Job fields

| Field | Required | Default | Description |
|---|---|---|---|
| `implementationId` | Yes | — | Which worker function to run |
| `payload` | No | `{}` | Input data passed to the function |
| `priority` | No | `0` | Higher = picked first |
| `maxAttempts` | No | `3` | How many times to retry on failure |
| `runAt` | No | now | Delay execution until this time |
| `timeoutMs` | No | `30000` | Per-attempt timeout in milliseconds |

## Registering implementations

In `src/worker-entry.ts`, register your functions:

```ts
workerPool.register('send-email', async (job) => {
  const { to } = job.payload;
  await sendEmail(to);
});
```

The string key must match the `implementationId` you send in the API request.

## Job lifecycle

```
pending → running → completed
                 ↘ failed (retried with back-off until maxAttempts exhausted)
```

## Reset the database

```bash
docker-compose down -v   # wipes all data
docker-compose up -d
npm run migrate
```
