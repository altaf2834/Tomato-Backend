import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { h, uuid } from '../../lib/http';
import { requireRole } from '../../middleware/auth';
import { orderLimiter } from '../../middleware/rateLimit';
import { batchedWith, changeStatus, createOrder, getOrder, toJson } from './orders.service';

const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const items = z.array(z.object({ name: z.string().optional(), price: z.number().nonnegative(), quantity: z.number().int().positive().default(1) })).min(1);
const createSchema = z.object({
  restaurant_id: z.string().uuid(), items: items.optional(), total: z.number().nonnegative().optional(), drop: point.optional(),
}).refine((b) => b.items || b.total !== undefined, { message: 'Provide items or total' });

export const ordersRouter = Router();

ordersRouter.post('/', requireRole('customer'), orderLimiter, h(async (req, res) => {
  const key = req.header('idempotency-key')?.trim();
  if (!key || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  const b = createSchema.parse(req.body);
  const total = b.total ?? Math.round(b.items!.reduce((s, i) => s + i.price * i.quantity, 0) * 100) / 100;
  const { order, created } = await createOrder(res.locals.user.id, key, { restaurant_id: b.restaurant_id, total, drop: b.drop });
  res.status(created ? 201 : 200).json(toJson(order));
}));

ordersRouter.get('/:id', requireRole('customer', 'restaurant', 'rider', 'admin'), h(async (req, res) => {
  const order = await getOrder(res.locals.user, uuid(req.params.id));
  res.json({ ...toJson(order), batched_with: await batchedWith(order) });
}));

const statusSchema = z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) });
ordersRouter.post('/:id/status', requireRole('customer', 'restaurant', 'rider', 'admin'), h(async (req, res) => {
  const { status } = statusSchema.parse(req.body);
  res.json(toJson(await changeStatus(res.locals.user, uuid(req.params.id), status)));
}));
