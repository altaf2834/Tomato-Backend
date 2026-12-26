// Load simulator: many riders + orders, then verifies dispatch invariants.
// Usage: npm run simulate   (env: BASE_URL, RIDERS, ORDERS, DURATION_S, WEBHOOK_SECRET)
import { createHmac } from 'crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 300);
const DURATION_S = Number(process.env.DURATION_S ?? 120);
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const CAPACITY = 2;
const CENTER = { lat: 28.61, lng: 77.2 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function rawApi(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
// Network failures are counted, not fatal: a struggling server must not crash the simulator.
async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  try { return await rawApi(method, path, token, body, headers); } catch { stats.netErrors++; return { status: 0, body: null as any }; }
}
async function pay(orderId: string, total: number, id: string) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount: total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return fetch(`${BASE}/api/payments/webhook`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` } });
}

type Actor = { id: string; token: string };
const mine = new Set<string>(); // only orders created by this run are counted
const stats = { netErrors: 0, created: 0, delivered: 0, lateAccepts: 0, errors: 0, capacityViolations: 0 };
const accepts = new Map<string, string[]>();   // order -> riders whose accept succeeded
const readyAt = new Map<string, number>();
const latencies: number[] = [];
let stop = false;

async function runRider(r: Actor) {
  let active = 0;
  let pos = { lat: CENTER.lat + (Math.random() - 0.5) * 0.02, lng: CENTER.lng + (Math.random() - 0.5) * 0.02 };
  const ping = async () => {
    pos = { lat: pos.lat + (Math.random() - 0.5) * 0.001, lng: pos.lng + (Math.random() - 0.5) * 0.001 };
    await api('POST', `/api/riders/${r.id}/location`, r.token, pos);
  };
  await ping();
  const pinger = setInterval(() => { ping().catch(() => stats.errors++); }, 5000);
  while (!stop) {
    const { body } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of body?.offers ?? []) {
      const res = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
      if (res.status !== 200) { stats.lateAccepts++; continue; }
      const own = mine.has(o.order_id); // leftovers from earlier runs are still served, but not counted
      if (own) {
        accepts.set(o.order_id, [...(accepts.get(o.order_id) ?? []), r.id]);
        latencies.push(Date.now() - (readyAt.get(o.order_id) ?? Date.now()));
      }
      if (++active > CAPACITY) stats.capacityViolations++;
      (async () => { // drive: pick up after 2s, deliver after 4 more
        await sleep(2000); await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'PICKED_UP' });
        await sleep(4000);
        const d = await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'DELIVERED' });
        active--; if (d.status !== 200) stats.errors++; else if (own) stats.delivered++;
      })();
    }
    await sleep(1000);
  }
  clearInterval(pinger);
}

async function placeOrder(i: number, c: Actor, rest: Actor) {
  const total = 100 + (i % 50);
  const created = await api('POST', '/api/orders', c.token, { restaurant_id: rest.id, total }, { 'Idempotency-Key': `sim-${Date.now()}-${i}` });
  if (created.status !== 201) return void stats.errors++;
  const id = created.body.id as string; stats.created++; mine.add(id);
  await pay(id, total, `evt-${id}`);
  const acc = await api('POST', `/api/orders/${id}/status`, rest.token, { status: 'ACCEPTED' });
  if (acc.status !== 200) return void stats.errors++;
  await sleep(1000 + Math.random() * 2000);
  readyAt.set(id, Date.now());
  const ready = await api('POST', `/api/orders/${id}/status`, rest.token, { status: 'READY' });
  if (ready.status !== 200) stats.errors++;
  return { id, customer: c };
}

async function main() {
  console.log(`Simulating ${ORDERS} orders and ${RIDERS} riders over ${DURATION_S}s against ${BASE}`);
  const actors = (await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: ORDERS, near: CENTER, rider_capacity: CAPACITY })).body;
  if (!actors) throw new Error('Could not create actors: is ENABLE_EVAL=true?');
  const riders = actors.riders.map(runRider.bind(null)) as Promise<void>[];
  void riders; // riders run until `stop`
  await sleep(3000); // let first pings land
  const placed: Promise<{ id: string; customer: Actor } | void>[] = [];
  for (let i = 0; i < ORDERS; i++) {
    placed.push(placeOrder(i, actors.customers[i], actors.restaurants[i % actors.restaurants.length]).catch(() => { stats.errors++; }));
    await sleep((DURATION_S * 1000) / ORDERS);
  }
  const orders = (await Promise.all(placed)).filter(Boolean) as { id: string; customer: Actor }[];
  console.log('All orders placed, waiting for deliveries...');
  for (let w = 0; w < 90 && stats.delivered < orders.length; w++) await sleep(1000);
  stop = true; await sleep(1500);

  const doubles = [...accepts.entries()].filter(([, r]) => r.length > 1);
  let mismatched = 0, unassigned = 0;
  for (const o of orders) {
    const server = (await api('GET', `/api/orders/${o.id}`, o.customer.token)).body;
    const winners = accepts.get(o.id) ?? [];
    if (!winners.length) unassigned++;
    else if (server?.rider_id !== winners[0]) mismatched++;
  }
  latencies.sort((a, b) => a - b);
  const pct = (p: number) => (latencies.length ? (latencies[Math.floor(latencies.length * p)] ?? latencies.at(-1)!) / 1000 : NaN);
  console.log('\n=== RESULT ===');
  console.log(`orders created: ${stats.created}   delivered: ${stats.delivered}   never assigned: ${unassigned}`);
  console.log(`assignment latency (READY -> rider accepted): p50 ${pct(0.5).toFixed(1)}s  p95 ${pct(0.95).toFixed(1)}s`);
  console.log(`late/lost accepts (409, expected under load): ${stats.lateAccepts}   other errors: ${stats.errors}   network errors: ${stats.netErrors}`);
  console.log(`DOUBLE ASSIGNMENTS: ${doubles.length}   CAPACITY VIOLATIONS: ${stats.capacityViolations}   DB/accept mismatches: ${mismatched}`);
  const ok = !doubles.length && !stats.capacityViolations && !mismatched;
  console.log(ok ? 'PASS: invariants held' : 'FAIL: see counts above');
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
