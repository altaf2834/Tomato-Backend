import { Response } from 'express';
import { distanceKm } from '../../lib/geo';
import { pool } from '../../db/pool';
import { redis } from '../../redis/client';

const SPEED_KMH = 25; // assumed average rider speed in city traffic

export const publishOrderEvent = (orderId: string, event: string, data: unknown) =>
  redis.publish(`order:${orderId}`, JSON.stringify({ event, data }));

// ETA covers the remaining legs: rider -> restaurant (if not picked up yet) -> customer.
export function etaSeconds(o: any, rider: { lat: number; lng: number }): number {
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const km = o.status === 'PICKED_UP'
    ? distanceKm(rider, drop)
    : distanceKm(rider, { lat: o.rlat, lng: o.rlng }) + distanceKm({ lat: o.rlat, lng: o.rlng }, drop);
  return Math.round((km / SPEED_KMH) * 3600);
}

const ACTIVE = `SELECT o.id, o.status, o.drop_lat, o.drop_lng, r.lat AS rlat, r.lng AS rlng
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

// Called on every rider ping: fan the new position (and fresh ETA) out to each order they carry.
export async function publishRiderLocation(riderId: string, lat: number, lng: number) {
  const idleKey = `rider:idle:${riderId}`;
  if (await redis.exists(idleKey)) return; // recently found to carry nothing: skip the database
  const { rows } = await pool.query(`${ACTIVE} WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP')`, [riderId]);
  if (!rows.length) await redis.set(idleKey, '1', 'EX', 5);
  await Promise.all(rows.map((o) =>
    publishOrderEvent(o.id, 'location', { lat, lng, status: o.status, eta_seconds: etaSeconds(o, { lat, lng }) })));
}

// Called when a rider accepts an order, so their next ping is looked up straight away.
export const markRiderBusy = (riderId: string) => redis.del(`rider:idle:${riderId}`);

export async function snapshot(orderId: string, riderLocation: { lat: number; lng: number } | null) {
  const { rows: [o] } = await pool.query(`${ACTIVE} WHERE o.id = $1`, [orderId]);
  const live = riderLocation && ['READY', 'PICKED_UP'].includes(o.status);
  return { status: o.status, rider: riderLocation, eta_seconds: live ? etaSeconds(o, riderLocation!) : null };
}

// One Redis subscriber for the whole process; each SSE client is just an entry in a map.
const clients = new Map<string, Set<Response>>();
let started = false;

function startHub() {
  if (started) return;
  started = true;
  const sub = redis.duplicate();
  sub.psubscribe('order:*');
  sub.on('pmessage', (_pattern, channel, message) => {
    const { event, data } = JSON.parse(message);
    for (const res of clients.get(channel.slice('order:'.length)) ?? []) sse(res, event, data);
  });
}

export const sse = (res: Response, event: string, data: unknown) =>
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

export function addClient(orderId: string, res: Response) {
  startHub();
  if (!clients.has(orderId)) clients.set(orderId, new Set());
  clients.get(orderId)!.add(res);
  return () => {
    clients.get(orderId)?.delete(res);
    if (!clients.get(orderId)?.size) clients.delete(orderId);
  };
}
