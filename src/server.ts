import { app } from './app';
import { env } from './config/env';
import { pool } from './db/pool';
import { ensureAdmin } from './db/seed';
import { dispatchQueue } from './modules/dispatch/dispatch.queue';
import { startMetricsLogger } from './lib/metrics';
import { startDispatchWorker, startRecoverySweeper } from './modules/dispatch/dispatch.worker';
import { startOfflineSweeper } from './modules/riders/location';
import { redis } from './redis/client';

const server = app.listen(env.PORT, () => console.log(`Listening on ${env.PORT}`));
ensureAdmin().catch((e) => console.error('Admin seed failed', e));
const worker = startDispatchWorker();
startOfflineSweeper();
startMetricsLogger();
startRecoverySweeper();

function shutdown() {
  server.close(async () => {
    await worker.close();
    await dispatchQueue.close();
    await Promise.all([pool.end(), redis.quit()]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
