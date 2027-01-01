import { readFileSync } from 'fs';
import { join } from 'path';
import { pool } from './pool';
import { logger } from '../config/logger';

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Simple migration tracking
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const migrations = [
      { version: '001_initial', file: '001_initial.sql' },
    ];

    for (const migration of migrations) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM schema_migrations WHERE version = $1',
        [migration.version],
      );

      if (rowCount && rowCount > 0) {
        logger.info({ version: migration.version }, 'Migration already applied, skipping');
        continue;
      }

      const sql = readFileSync(join(__dirname, 'migrations', migration.file), 'utf8');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version) VALUES ($1)',
        [migration.version],
      );
      logger.info({ version: migration.version }, 'Migration applied');
    }

    await client.query('COMMIT');
    logger.info('All migrations complete');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, 'Migration failed');
    throw err;
  } finally {
    client.release();
  }
}

migrate()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
