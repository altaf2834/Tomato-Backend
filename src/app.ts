import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { pool } from './db/pool';
import { countRequests } from './lib/metrics';
import { AppError } from './lib/errors';
import { errorHandler } from './middleware/error';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './docs/openapi';
import { trackingRouter } from './modules/tracking/tracking.routes';
import { supportRouter } from './modules/support/support.routes';
import { redis } from './redis/client';

export const app = express();
app.set('trust proxy', 1); // behind the host's load balancer: use the real client IP
app.use(countRequests);
app.use(helmet());
// The raw body is kept for payment webhook signature checks.
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));

app.get('/health', async (_req, res, next) => {
  try {
    await Promise.all([pool.query('SELECT 1'), redis.ping()]);
    res.json({ status: 'ok' });
  } catch (err) {
    next(err);
  }
});
app.use('/api/auth', authRouter);
app.use('/api/orders', trackingRouter);
app.use('/api/orders', ordersRouter);
app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.use('/api/riders', ridersRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/support', supportRouter);
if (env.ENABLE_EVAL) app.use('/api/eval', evalRouter);

app.use((_req, _res, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found')));
app.use(errorHandler);
