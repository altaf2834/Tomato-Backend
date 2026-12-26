import { Worker } from 'bullmq';
import { pool, withTransaction } from '../../db/pool';
import { redis } from '../../redis/client';
import { nearbyOnlineRiders } from '../riders/location';
import { bullConnection, dispatchQueue, enqueueAssign, OFFER_TTL_MS } from './dispatch.queue';

const RADIUS_KM = 5;
const RETRY_MS = 3000;
const alive = (orderId: string) => `dispatch:alive:${orderId}`; // heartbeat of an order's dispatch loop

// Offer a rider only if (active orders + pending offers) is below capacity.
// The rider row lock serialises parallel workers competing for the same rider.
async function tryOffer(orderId: string, riderId: string): Promise<string | null> {
  return withTransaction(async (db) => {
    const { rows: [r] } = await db.query('SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
    if (!r) return null;
    const { rows: [p] } = await db.query(`SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [riderId]);
    if (r.active_orders + p.n >= r.capacity) return null;
    const { rows } = await db.query(
      `INSERT INTO offers (order_id, rider_id, expires_at)
       SELECT o.id, $2, now() + $3 * interval '1 millisecond' FROM orders o
       WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM offers x WHERE x.order_id = $1 AND x.rider_id = $2 AND x.expires_at > now() - interval '2 minutes')
       ON CONFLICT DO NOTHING RETURNING id`,
      [orderId, riderId, OFFER_TTL_MS],
    );
    return rows[0]?.id ?? null;
  });
}

// Batching: a rider already collecting another order from the same restaurant is offered this one first
// (two orders, one pickup). Capacity rules are unchanged; this only reorders the candidates.
async function preferBatching(orderId: string, riders: string[]): Promise<string[]> {
  if (!riders.length) return riders;
  const { rows } = await pool.query(
    `SELECT DISTINCT o2.rider_id FROM orders o JOIN orders o2 ON o2.restaurant_id = o.restaurant_id AND o2.id <> o.id
     WHERE o.id = $1 AND o2.status = 'READY' AND o2.rider_id = ANY($2::uuid[])`, [orderId, riders]);
  const batch = new Set(rows.map((r) => r.rider_id as string));
  return [...riders.filter((r) => batch.has(r)), ...riders.filter((r) => !batch.has(r))];
}

async function assign(orderId: string) {
  const { rows: [o] } = await pool.query(
    `SELECT o.status, o.rider_id, r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`, [orderId]);
  if (!o || o.status !== 'READY' || o.rider_id) return;
  await redis.set(alive(orderId), '1', 'EX', 15);
  const { rowCount } = await pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
  if (rowCount) return;
  for (const riderId of await preferBatching(orderId, await nearbyOnlineRiders(o.lat, o.lng, RADIUS_KM))) {
    const offerId = await tryOffer(orderId, riderId);
    if (offerId) {
      await dispatchQueue.add('expire', { offerId }, { delay: OFFER_TTL_MS, removeOnComplete: true });
      return;
    }
  }
  await enqueueAssign(orderId, RETRY_MS); // nobody free yet: keep trying while the order is READY
}

async function expire(offerId: string) {
  const { rows } = await pool.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING' RETURNING order_id`, [offerId]);
  if (rows[0]) await enqueueAssign(rows[0].order_id);
}

export function startDispatchWorker() {
  const worker = new Worker('dispatch', async (job) => {
    if (job.name === 'assign') {
      try {
        await assign(job.data.orderId);
      } catch (err) {
        // A transient error (deadlock, dropped connection) must not end the retry loop for this order.
        console.error('assign failed, retrying shortly', err);
        await enqueueAssign(job.data.orderId, RETRY_MS);
      }
    }
    else if (job.name === 'expire') await expire(job.data.offerId);
  }, { connection: bullConnection, concurrency: 10 });
  worker.on('failed', (job, err) => console.error(`dispatch job ${job?.name} failed`, err));
  return worker;
}

// Self-healing. If Redis restarts it forgets queued jobs and offer timers, but Postgres still knows the truth:
// expire offers whose timer was lost, and restart dispatch for READY orders whose loop stopped.
export function startRecoverySweeper() {
  const timer = setInterval(async () => {
    try {
      const { rows: stale } = await pool.query(
        `UPDATE offers SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at < now() - interval '5 seconds' RETURNING order_id`);
      for (const r of stale) await enqueueAssign(r.order_id);
      const { rows } = await pool.query(
        `SELECT o.id FROM orders o WHERE o.status = 'READY' AND o.rider_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') LIMIT 500`);
      for (const { id } of rows) if (!(await redis.exists(alive(id)))) await enqueueAssign(id);
    } catch (err) {
      console.error('recovery sweep failed', err);
    }
  }, 10_000);
  timer.unref();
  return timer;
}
