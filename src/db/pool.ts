import { Pool } from 'pg';
import { logger } from '../config/logger';

export const pool = new Pool({
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  database: process.env.DB_NAME ?? 'job_scheduler',
  user: process.env.DB_USER ?? 'scheduler',
  password: process.env.DB_PASSWORD ?? 'scheduler_pass',
  max: 20,              // max pool size
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected DB pool error');
});

export async function checkDb(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    logger.info('Database connection OK');
  } finally {
    client.release();
  }
}
