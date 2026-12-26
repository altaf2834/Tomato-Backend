import { RequestHandler } from 'express';
import { monitorEventLoopDelay } from 'perf_hooks';
import { pool } from '../db/pool';

let requests = 0;
export const countRequests: RequestHandler = (_req, _res, next) => {
  requests++;
  next();
};

// One log line every 10 s while traffic flows. Reading it:
//  loop_lag_p99 above ~200ms -> the CPU is saturated; pg_waiting above 0 -> requests are queuing for the database.
export function startMetricsLogger() {
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  const timer = setInterval(() => {
    if (requests === 0) return;
    console.log(`[metrics] req/s=${(requests / 10).toFixed(0)} loop_lag_p99=${(lag.percentile(99) / 1e6).toFixed(0)}ms pg_waiting=${pool.waitingCount} pg_busy=${pool.totalCount - pool.idleCount}/${pool.totalCount}`);
    requests = 0;
    lag.reset();
  }, 10_000);
  timer.unref();
}
