import { createHmac, timingSafeEqual } from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { withTransaction } from '../../db/pool';
import { AppError } from '../../lib/errors';
import { h } from '../../lib/http';

const TOLERANCE_S = 300;
const eventSchema = z.object({ id: z.string().min(1), type: z.string(), data: z.object({ order_id: z.string().uuid(), amount: z.number() }) });

function verifySignature(raw: Buffer | undefined, header: string | undefined) {
  const bad = () => new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  const parts = Object.fromEntries((header ?? '').split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  if (!raw || !parts.v1 || !Number.isFinite(t)) throw bad();
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_S) throw bad(); // stale: blocks replays of old captures
  const expected = createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET).update(`${t}.`).update(raw).digest();
  const given = Buffer.from(parts.v1, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw bad();
}

export const paymentsRouter = Router();

paymentsRouter.post('/webhook', h(async (req, res) => {
  verifySignature((req as any).rawBody, req.header('x-signature'));
  const evt = eventSchema.parse(req.body);
  if (evt.type !== 'payment.succeeded') return res.json({ received: true, ignored: true });
  const result = await withTransaction(async (db) => {
    const { rows: [o] } = await db.query('SELECT total FROM orders WHERE id = $1 FOR UPDATE', [evt.data.order_id]);
    if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (Number(o.total) !== evt.data.amount) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    const ins = await db.query('INSERT INTO payment_events (id, order_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [evt.id, evt.data.order_id]);
    if (!ins.rowCount) return { received: true, duplicate: true };
    await db.query('UPDATE orders SET paid_at = COALESCE(paid_at, now()) WHERE id = $1', [evt.data.order_id]);
    return { received: true };
  });
  res.json(result);
}));
