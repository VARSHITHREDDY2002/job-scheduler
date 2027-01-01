import express from 'express';
import { jobsRouter } from './routes/jobs';
import { logger } from '../config/logger';

export function createApp(): express.Application {
  const app = express();
  app.use(express.json());

  // Health check
  app.get('/health', (_req, res) => res.json({ status: 'ok', ts: new Date() }));

  // Job routes
  app.use('/api/jobs', jobsRouter);

  // 404 handler
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

  // Global error handler
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logger.error({ err }, 'Unhandled error');
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
