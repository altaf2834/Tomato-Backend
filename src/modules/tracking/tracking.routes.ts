import { RequestHandler, Router } from 'express';
import { h, uuid } from '../../lib/http';
import { requireRole } from '../../middleware/auth';
import { getOrder } from '../orders/orders.service';
import { getLocation } from '../riders/location';
import { addClient, snapshot, sse } from './tracking.service';

// Browsers' EventSource cannot set headers, so a ?token= query is accepted as a fallback.
const tokenFromQuery: RequestHandler = (req, _res, next) => {
  if (!req.headers.authorization && typeof req.query.token === 'string') req.headers.authorization = `Bearer ${req.query.token}`;
  next();
};

export const trackingRouter = Router();

trackingRouter.get('/:id/track', tokenFromQuery, requireRole('customer', 'restaurant', 'rider', 'admin'), h(async (req, res) => {
  const order = await getOrder(res.locals.user, uuid(req.params.id));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const rider = order.rider_id ? await getLocation(order.rider_id) : null;
  sse(res, 'snapshot', await snapshot(order.id, rider));
  const remove = addClient(order.id, res);
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 20_000);
  req.on('close', () => { clearInterval(heartbeat); remove(); });
}));
