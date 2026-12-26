import { redis } from '../../redis/client';

const GEO = 'riders:geo';   // latest position of every online rider
const SEEN = 'riders:seen'; // rider id -> last ping (ms)
export const OFFLINE_AFTER_MS = 60_000;

export async function recordLocation(riderId: string, lat: number, lng: number) {
  await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
}

export async function nearbyOnlineRiders(lat: number, lng: number, radiusKm: number): Promise<string[]> {
  const ids = (await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 50)) as string[];
  if (!ids.length) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  const cutoff = Date.now() - OFFLINE_AFTER_MS;
  return ids.filter((_, i) => seen[i] !== null && Number(seen[i]) > cutoff);
}

export async function getLocation(riderId: string): Promise<{ lat: number; lng: number } | null> {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

// Riders silent for 60s are removed, so they stop receiving offers.
export function startOfflineSweeper() {
  const timer = setInterval(async () => {
    const stale = await redis.zrangebyscore(SEEN, '-inf', Date.now() - OFFLINE_AFTER_MS);
    if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
  }, 15_000);
  timer.unref();
  return timer;
}
