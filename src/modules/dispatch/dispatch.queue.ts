import { Queue } from 'bullmq';
import { env } from '../../config/env';

const u = new URL(env.REDIS_URL);
export const bullConnection = {
  host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined,
  username: u.username || undefined, maxRetriesPerRequest: null as null,
};
export const OFFER_TTL_MS = 30_000;
export const dispatchQueue = new Queue('dispatch', { connection: bullConnection });

// Always called after the order's transaction commits, so the worker sees READY.
export const enqueueAssign = (orderId: string, delay = 0) =>
  dispatchQueue.add('assign', { orderId }, { delay, removeOnComplete: true, removeOnFail: 1000 });
