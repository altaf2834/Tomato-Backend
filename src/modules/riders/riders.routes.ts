import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../db/pool';
import { AppError } from '../../lib/errors';
import { h, uuid } from '../../lib/http';
import { requireRole } from '../../middleware/auth';
import { markRiderBusy, publishOrderEvent, publishRiderLocation } from '../tracking/tracking.service';
import { recordLocation } from './location';

const self = (req: any, res: any) => {
  if (uuid(req.params.id) !== res.locals.user.id) throw new AppError(403, 'FORBIDDEN', 'Riders can only act for themselves');
};
const conflict = () => new AppError(409, 'OFFER_NOT_AVAILABLE', 'Offer expired, taken back, or no longer available');

export const ridersRouter = Router();

ridersRouter.post('/:id/location', requireRole('rider'), h(async (req, res) => {
  self(req, res);
  const { lat, lng } = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).parse(req.body);
  await recordLocation(res.locals.user.id, lat, lng);
  await publishRiderLocation(res.locals.user.id, lat, lng);
  res.status(202).json({ ok: true });
}));

ridersRouter.get('/:id/offers', requireRole('rider'), h(async (req, res) => {
  self(req, res);
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()`, [res.locals.user.id]);
  res.json({ offers: rows });
}));

// One transaction: claim the offer, take a capacity slot, bind the order. Any miss rolls everything back.
ridersRouter.post('/:id/offers/:offerId/accept', requireRole('rider'), h(async (req, res) => {
  self(req, res);
  const riderId = res.locals.user.id;
  const result = await withTransaction(async (db) => {
    const { rows: [o] } = await db.query(
      `UPDATE offers SET status = 'ACCEPTED' WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > now() RETURNING order_id`,
      [uuid(req.params.offerId), riderId]);
    if (!o) throw conflict();
    const slot = await db.query('UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity', [riderId]);
    if (!slot.rowCount) throw new AppError(409, 'AT_CAPACITY', 'Rider is at capacity');
    const bound = await db.query(`UPDATE orders SET rider_id = $1 WHERE id = $2 AND status = 'READY' AND rider_id IS NULL`, [riderId, o.order_id]);
    if (!bound.rowCount) throw conflict();
    return { order_id: o.order_id, status: 'ASSIGNED' };
  });
  await markRiderBusy(riderId);
  await publishOrderEvent(result.order_id, 'assigned', { rider_id: riderId });
  res.json(result);
}));
