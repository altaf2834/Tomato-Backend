import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { h } from '../../lib/http';
import { supportLimiter } from '../../middleware/rateLimit';
import { requireRole } from '../../middleware/auth';
import { activeDelays, ask } from './support.service';

const schema = z.object({ question: z.string().trim().min(1).max(500), order_id: z.string().uuid().optional() });

export const supportRouter = Router();

supportRouter.post('/ask', requireRole('customer', 'admin'), supportLimiter, h(async (req, res) => {
  const { question, order_id } = schema.parse(req.body);
  if (res.locals.user.role === 'admin' && !order_id) throw new AppError(400, 'ORDER_ID_REQUIRED', 'order_id is required for admins');
  res.json(await ask(res.locals.user, question, order_id));
}));

// For ops: every active order that is past its stage limit, labelled with a reason.
supportRouter.get('/delays', requireRole('admin'), h(async (_req, res) => {
  res.json(await activeDelays());
}));
