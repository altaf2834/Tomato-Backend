import { createHash } from 'crypto';
import { pool, withTransaction } from '../../db/pool';
import { AppError } from '../../lib/errors';
import { Role } from '../../middleware/auth';
import { enqueueAssign } from '../dispatch/dispatch.queue';
import { publishOrderEvent } from '../tracking/tracking.service';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
const NEXT: Record<Status, Status[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [],
};
const ACTORS: Record<Status, Role[]> = {
  PLACED: [], ACCEPTED: ['restaurant', 'admin'], READY: ['restaurant', 'admin'],
  PICKED_UP: ['rider', 'admin'], DELIVERED: ['rider', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'],
};
type User = { id: string; role: Role };

export const toJson = (o: any) => ({
  id: o.id, status: o.status, total: Number(o.total), restaurant_id: o.restaurant_id, customer_id: o.customer_id,
  rider_id: o.rider_id, paid: o.paid_at !== null, drop: { lat: o.drop_lat, lng: o.drop_lng }, created_at: o.created_at,
});

function canSee(u: User, o: any) {
  return u.role === 'admin' || o.customer_id === u.id || o.restaurant_id === u.id || o.rider_id === u.id;
}

export async function createOrder(customerId: string, key: string, input: { restaurant_id: string; total: number; drop?: { lat: number; lng: number } }) {
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return withTransaction(async (db) => {
    const ins = await db.query(
      `INSERT INTO orders (customer_id, restaurant_id, total, drop_lat, drop_lng, idempotency_key, request_hash)
       SELECT $1, r.id, $3, COALESCE($4::float8, r.lat), COALESCE($5::float8, r.lng), $6, $7 FROM restaurants r WHERE r.id = $2
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, input.restaurant_id, input.total, input.drop?.lat ?? null, input.drop?.lng ?? null, key, hash]);
    if (ins.rows[0]) {
      await db.query(`INSERT INTO order_events (order_id, to_status) VALUES ($1, 'PLACED')`, [ins.rows[0].id]);
      return { order: ins.rows[0], created: true };
    }
    const { rows: [old] } = await db.query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    if (!old) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    if (old.request_hash !== hash) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used with a different request');
    return { order: old, created: false };
  });
}

// Other orders the same rider is carrying from the same restaurant (one pickup, several drops).
export async function batchedWith(o: any): Promise<string[]> {
  if (!o.rider_id) return [];
  const { rows } = await pool.query(
    `SELECT id FROM orders WHERE rider_id = $1 AND restaurant_id = $2 AND id <> $3 AND status IN ('READY','PICKED_UP')`,
    [o.rider_id, o.restaurant_id, o.id]);
  return rows.map((r) => r.id as string);
}

export async function getOrder(user: User, id: string) {
  const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!o || !canSee(user, o)) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  return o;
}

export async function changeStatus(user: User, id: string, to: Status) {
  const order = await withTransaction(async (db) => {
    const { rows: [o] } = await db.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (!o || !canSee(user, o)) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    // Legality first (409), then who may do it (403), so an illegal jump is always a 409.
    if (!NEXT[o.status as Status].includes(to)) throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
    if (!ACTORS[to as Status].includes(user.role)) throw new AppError(403, 'FORBIDDEN', `Role ${user.role} cannot set ${to}`);
    if (to === 'CANCELLED' && user.role === 'customer' && !['PLACED', 'ACCEPTED'].includes(o.status)) {
      throw new AppError(409, 'CANCEL_NOT_ALLOWED', 'Customers can cancel only before the food is ready');
    }
    if (to === 'ACCEPTED' && !o.paid_at) throw new AppError(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
    const { rows: [u] } = await db.query('UPDATE orders SET status = $2 WHERE id = $1 RETURNING *', [id, to]);
    await db.query('INSERT INTO order_events (order_id, from_status, to_status) VALUES ($1, $2, $3)', [id, o.status, to]);
    if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id) {
      await db.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [o.rider_id]);
    }
    if (to === 'CANCELLED') await db.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1 AND status = 'PENDING'`, [id]);
    return u;
  });
  await publishOrderEvent(id, 'status', { status: to });
  if (to === 'READY') await enqueueAssign(id);
  return order;
}
