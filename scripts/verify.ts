// End-to-end verification of the brief's requirements. Usage: npm run verify
// env: BASE_URL, WEBHOOK_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD (admin checks are skipped if unset). Takes ~90s.
import { createHmac, randomUUID } from 'crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
type R = { status: number; body: any };
type Actor = { id: string; token: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = () => Math.random() - 0.5; // +-0.5 degrees (~55 km): each run gets its own area, so earlier runs' riders never interfere
const code = (r: R) => r.body?.error?.code;

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<R> {
  const res = await fetch(BASE + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers } });
  const text = await res.text();
  let parsed: any = null; try { parsed = text ? JSON.parse(text) : null; } catch { /* html */ }
  return { status: res.status, body: parsed };
}
const results: boolean[] = [];
function check(name: string, ok: boolean, info = '') {
  results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !info ? '' : `   -> ${info}`}`);
}
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms: number, step = 500): Promise<T | null> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) { const v = await fn(); if (v) return v as T; }
  return null;
}
async function webhook(orderId: string, amount: number, id: string, o: { offset?: number; secret?: string } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000) + (o.offset ?? 0);
  const v1 = createHmac('sha256', o.secret ?? SECRET).update(`${t}.${raw}`).digest('hex');
  const res = await fetch(`${BASE}/api/payments/webhook`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` } });
  return { status: res.status, body: await res.json().catch(() => null) } as R;
}
async function actors(riders: number, customers: number, near: { lat: number; lng: number }, cap = 2) {
  return (await api('POST', '/api/eval/actors', undefined, { riders, restaurants: 1, customers, near, rider_capacity: cap })).body as
    { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
}
const ping = (r: Actor, lat: number, lng: number) => api('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng });
const offersOf = async (r: Actor): Promise<{ offer_id: string; order_id: string }[]> => (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body?.offers ?? [];
const setStatus = (id: string, tok: string, status: string) => api('POST', `/api/orders/${id}/status`, tok, { status });
const created: { id: string; token: string }[] = []; // cancelled at the end so reruns start clean
async function prep(c: Actor, rest: Actor, total = 200) { // create + pay + restaurant accepts
  const o = await api('POST', '/api/orders', c.token, { restaurant_id: rest.id, total }, { 'Idempotency-Key': randomUUID() });
  created.push({ id: o.body.id, token: rest.token });
  await webhook(o.body.id, total, randomUUID());
  await setStatus(o.body.id, rest.token, 'ACCEPTED');
  return o.body.id as string;
}
async function openStream(path: string, token: string) {
  const events: { event: string; data: any }[] = []; const ac = new AbortController();
  const res = await fetch(BASE + path, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
  (async () => {
    try {
      const rd = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        for (let i; (i = buf.indexOf('\n\n')) >= 0; ) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /event: (.+)/.exec(block)?.[1], d = /data: (.+)/.exec(block)?.[1];
          if (ev && d) events.push({ event: ev, data: JSON.parse(d) });
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, status: res.status, close: () => ac.abort() };
}

async function basics() {
  const email = `v${Date.now()}@test.com`;
  let r = await api('POST', '/api/auth/register', undefined, { role: 'customer', email, password: 'password123' });
  check('register customer', r.status === 201 && !!r.body?.token);
  r = await api('POST', '/api/auth/register', undefined, { role: 'customer', email, password: 'password123' });
  check('duplicate email rejected (409)', r.status === 409);
  r = await api('POST', '/api/auth/register', undefined, { role: 'customer', email: `x${email}`, password: 'short' });
  check('validation error uses standard format (400)', r.status === 400 && code(r) === 'VALIDATION_ERROR');
  r = await api('POST', '/api/auth/register', undefined, { role: 'admin', email: `y${email}`, password: 'password123' });
  check('cannot self-register as admin', r.status === 400);
  r = await api('POST', '/api/auth/login', undefined, { email, password: 'wrongpass1' });
  check('wrong password (401)', r.status === 401 && code(r) === 'INVALID_CREDENTIALS');
  let limited: R | null = null;
  for (let i = 0; i < 12 && !limited; i++) {
    const x = await api('POST', '/api/auth/login', undefined, { email: `brute-${email}`, password: 'wrongpass1' });
    if (x.status === 429) limited = x;
  }
  check('bonus rate limiting: repeated failed logins get 429', !!limited && code(limited) === 'RATE_LIMITED');
  r = await api('POST', '/api/auth/login', undefined, { email, password: 'password123' });
  check('login works', r.status === 200 && !!r.body?.token);
  r = await api('GET', '/nope');
  check('unknown route uses standard error format (404)', r.status === 404 && code(r) === 'NOT_FOUND');

  const a = await actors(1, 2, { lat: 28.5, lng: 77.0 }); const [c1, c2] = a.customers; const rest = a.restaurants[0]; const rider = a.riders[0];
  check('eval actors endpoint', !!c1?.token && !!rest?.token && a.riders[0].id !== undefined);
  r = await api('POST', '/api/orders', undefined, { restaurant_id: rest.id, total: 100 }, { 'Idempotency-Key': 'k' });
  check('no token -> 401', r.status === 401);
  r = await api('POST', '/api/orders', rider.token, { restaurant_id: rest.id, total: 100 }, { 'Idempotency-Key': 'k' });
  check('wrong role -> 403', r.status === 403);
  r = await api('POST', '/api/orders', c1.token, { restaurant_id: rest.id, total: 100 });
  check('missing Idempotency-Key -> 400', r.status === 400);

  const key = randomUUID(); const body = { restaurant_id: rest.id, total: 250 };
  const o1 = await api('POST', '/api/orders', c1.token, body, { 'Idempotency-Key': key });
  const o2 = await api('POST', '/api/orders', c1.token, body, { 'Idempotency-Key': key });
  check('create order returns id, status, total', o1.status === 201 && o1.body.status === 'PLACED' && o1.body.total === 250);
  check('same Idempotency-Key returns same order', o2.status === 200 && o2.body.id === o1.body.id);
  r = await api('POST', '/api/orders', c1.token, { ...body, total: 999 }, { 'Idempotency-Key': key });
  check('same key, different body -> 422', r.status === 422);
  const id = o1.body.id as string;
  r = await setStatus(id, rest.token, 'ACCEPTED');
  check('cannot accept an unpaid order', r.status === 409 && code(r) === 'PAYMENT_REQUIRED');

  r = await webhook(id, 250, 'evt-forged', { secret: 'whsec_wrong' });
  check('forged webhook signature rejected', r.status === 401);
  r = await webhook(id, 250, 'evt-stale', { offset: -1000 });
  check('old-timestamp webhook rejected', r.status === 401);
  r = await webhook(id, 1, 'evt-amount');
  check('wrong payment amount rejected', r.status === 422);
  r = await webhook(randomUUID(), 250, 'evt-unknown');
  check('webhook for unknown order -> 404', r.status === 404);
  const evt = randomUUID();
  r = await webhook(id, 250, evt);
  check('valid webhook accepted', r.status === 200 && r.body?.received === true);
  r = await webhook(id, 250, evt);
  check('replayed webhook is a no-op (duplicate)', r.status === 200 && r.body?.duplicate === true);

  r = await setStatus(id, rest.token, 'DELIVERED');
  check('illegal transition PLACED->DELIVERED (409)', r.status === 409 && code(r) === 'ILLEGAL_TRANSITION');
  r = await setStatus(id, rest.token, 'ACCEPTED');
  check('restaurant accepts a paid order', r.status === 200 && r.body.status === 'ACCEPTED');
  r = await setStatus(id, c1.token, 'READY');
  check('customer cannot mark READY (403)', r.status === 403);
  r = await setStatus(id, rest.token, 'DELIVERED');
  check('illegal transition ACCEPTED->DELIVERED (409)', r.status === 409);
  r = await api('GET', `/api/orders/${id}`, c2.token);
  check("another customer cannot read the order (404)", r.status === 404);
  r = await api('GET', `/api/orders/${id}`, c1.token);
  check('owner can GET order', r.status === 200 && r.body.paid === true);

  const cx = await api('POST', '/api/orders', c1.token, { restaurant_id: rest.id, total: 50 }, { 'Idempotency-Key': randomUUID() });
  r = await setStatus(cx.body.id, c1.token, 'CANCELLED');
  check('customer can cancel a PLACED order', r.status === 200 && r.body.status === 'CANCELLED');
  r = await setStatus(cx.body.id, rest.token, 'ACCEPTED');
  check('cancelled order cannot move on (409)', r.status === 409);

  r = await api('POST', '/api/support/ask', c1.token, { question: 'where is my order?', order_id: id });
  check('support answers from real data', r.status === 200 && typeof r.body?.answer === 'string' && r.body.status === 'ACCEPTED', `source=${r.body?.source}`);
  console.log(`      (support source: ${r.body?.source}, tools: ${(r.body?.tools_used ?? []).join(',') || 'none'})`);
  r = await api('POST', '/api/support/ask', c2.token, { question: 'where is my order?', order_id: id });
  check("support refuses another customer's order (404)", r.status === 404);
  const ADMIN = { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD };
  if (ADMIN.email && ADMIN.password) {
    const adm = await api('POST', '/api/auth/login', undefined, ADMIN);
    r = await api('GET', '/api/support/delays', adm.body?.token);
    check('admin can read delay report', r.status === 200 && Array.isArray(r.body?.delayed));
    r = await api('GET', '/api/support/delays', c1.token);
    check('customer cannot read delay report (403)', r.status === 403);
  } else console.log('SKIP  admin checks (set ADMIN_EMAIL and ADMIN_PASSWORD)');
  const docs = await fetch(`${BASE}/docs/`), spec = await api('GET', '/openapi.json'), health = await api('GET', '/health');
  check('/docs, /openapi.json and /health respond', docs.status === 200 && !!spec.body?.paths?.['/api/orders'] && health.status === 200);
}

async function timeoutScenario() {
  const near = { lat: 19.07 + jitter(), lng: 72.87 + jitter() }; const a = await actors(2, 1, near); const [A, B] = a.riders; const rest = a.restaurants[0];
  const pingAll = () => Promise.all([A, B].map((r) => ping(r, near.lat, near.lng)));
  await pingAll(); const timer = setInterval(pingAll, 4000);
  const o = await prep(a.customers[0], rest); await setStatus(o, rest.token, 'READY'); const t0 = Date.now();
  const first = await waitFor(async () => { for (const r of [A, B]) { const of = await offersOf(r); if (of.length) return { r, of }; } return null; }, 10000);
  if (!first) { check('dispatch: an offer is created for a READY order', false, 'no offer in 10s'); clearInterval(timer); return; }
  const other = first.r === A ? B : A;
  check('dispatch: only ONE rider is offered the order at a time', (await offersOf(other)).length === 0);
  const second = await waitFor(async () => { const of = await offersOf(other); return of.length ? of : null; }, 45000);
  const el = (Date.now() - t0) / 1000;
  check('dispatch: unaccepted offer moves to the next rider after ~30s', !!second && el >= 28 && el <= 40, `after ${el.toFixed(1)}s`);
  const late = await api('POST', `/api/riders/${first.r.id}/offers/${first.of[0].offer_id}/accept`, first.r.token);
  check('accept after timeout is rejected (409)', late.status === 409 && code(late) === 'OFFER_NOT_AVAILABLE');
  const acc = second ? await api('POST', `/api/riders/${other.id}/offers/${second[0].offer_id}/accept`, other.token) : null;
  const ord = await api('GET', `/api/orders/${o}`, a.customers[0].token);
  check('second rider accepts and owns the order', acc?.status === 200 && ord.body.rider_id === other.id);
  clearInterval(timer);
}

async function offlineScenario() {
  const near = { lat: 13.08 + jitter(), lng: 80.27 + jitter() }; const a = await actors(1, 1, near); const [R] = a.riders; const rest = a.restaurants[0];
  await ping(R, near.lat, near.lng);
  const o = await prep(a.customers[0], rest);
  await sleep(62000); // rider silent for > 60s
  await setStatus(o, rest.token, 'READY'); await sleep(6000);
  check('rider silent for 60s gets no offers', (await offersOf(R)).length === 0);
  await ping(R, near.lat, near.lng);
  const back = await waitFor(async () => { const of = await offersOf(R); return of.length ? of : null; }, 12000);
  check('rider receives the waiting order after pinging again', !!back && back[0].order_id === o);
}

async function capacityScenario() {
  const near = { lat: 22.57 + jitter(), lng: 88.36 + jitter() }; const a = await actors(1, 2, near, 1); const [R] = a.riders; const rest = a.restaurants[0]; const [c1, c2] = a.customers;
  await ping(R, near.lat, near.lng); const timer = setInterval(() => { ping(R, near.lat, near.lng); }, 4000);
  const o1 = await prep(c1, rest); const stream = await openStream(`/api/orders/${o1}/track`, c1.token);
  await setStatus(o1, rest.token, 'READY');
  const f1 = await waitFor(async () => { const of = await offersOf(R); return of.length ? of : null; }, 8000);
  check('capacity: rider is offered the first order', f1?.length === 1 && f1[0].order_id === o1);
  const o2 = await prep(c2, rest); await setStatus(o2, rest.token, 'READY'); await sleep(5000);
  const mid = await offersOf(R);
  check('capacity: second order not offered while rider is full', mid.length === 1 && mid[0].order_id === o1);
  const cc = await setStatus(o2, c2.token, 'CANCELLED');
  check('customer cannot cancel a READY order (409)', cc.status === 409 && code(cc) === 'CANCEL_NOT_ALLOWED');
  const acc = await api('POST', `/api/riders/${R.id}/offers/${f1![0].offer_id}/accept`, R.token);
  check('rider accepts the offer', acc.status === 200);
  await sleep(5000);
  check('capacity: no new offer while rider is at capacity', (await offersOf(R)).length === 0);
  await ping(R, near.lat + 0.01, near.lng + 0.01); await sleep(1000);
  await setStatus(o1, R.token, 'PICKED_UP'); await sleep(500);
  await ping(R, near.lat + 0.005, near.lng + 0.005); await sleep(1000);
  const del = await setStatus(o1, R.token, 'DELIVERED');
  check('rider delivers', del.status === 200 && del.body.status === 'DELIVERED');
  const f2 = await waitFor(async () => (await offersOf(R)).find((x) => x.order_id === o2), 10000);
  check('capacity: waiting order is offered once a slot frees up', !!f2);
  const ev = stream.events; const loc = ev.find((e) => e.event === 'location');
  check('tracking: SSE stream opens with a snapshot', stream.status === 200 && ev[0]?.event === 'snapshot');
  check('tracking: receives status and assigned events', ev.some((e) => e.event === 'status') && ev.some((e) => e.event === 'assigned'));
  check('tracking: location events carry an ETA', !!loc && typeof loc.data.eta_seconds === 'number', JSON.stringify(loc?.data));
  const etas = ev.filter((e) => e.event === 'location').map((e) => e.data.eta_seconds);
  check('tracking: ETA updates as the rider moves', new Set(etas).size > 1, `etas=${etas.join(',')}`);
  stream.close(); clearInterval(timer);
}

async function batchingScenario() {
  const near = { lat: 18.52 + jitter(), lng: 73.85 + jitter() }; const a = await actors(2, 2, near); const [A, B] = a.riders; const rest = a.restaurants[0]; const [c1, c2] = a.customers;
  const pingAll = () => Promise.all([A, B].map((r) => ping(r, near.lat, near.lng)));
  await pingAll(); const timer = setInterval(pingAll, 4000);
  const find = (orderId: string) => waitFor(async () => {
    for (const r of [A, B]) { const of = (await offersOf(r)).find((x) => x.order_id === orderId); if (of) return { r, of }; }
    return null;
  }, 12000);
  const o1 = await prep(c1, rest), o2 = await prep(c2, rest);
  await setStatus(o1, rest.token, 'READY');
  const first = await find(o1);
  if (!first) { check('bonus batching: first order is offered', false); clearInterval(timer); return; }
  await api('POST', `/api/riders/${first.r.id}/offers/${first.of.offer_id}/accept`, first.r.token);
  await setStatus(o2, rest.token, 'READY');
  const second = await find(o2);
  check('bonus batching: 2nd order from the same restaurant goes to the rider already collecting', second?.r === first.r);
  if (second) await api('POST', `/api/riders/${second.r.id}/offers/${second.of.offer_id}/accept`, second.r.token);
  const view = await api('GET', `/api/orders/${o2}`, c2.token);
  check('bonus batching: order shows batched_with', Array.isArray(view.body?.batched_with) && view.body.batched_with.includes(o1));
  clearInterval(timer);
}

async function main() {
  console.log(`Verifying ${BASE}\n--- basics ---`);
  await basics();
  console.log('--- dispatch, offline and capacity (runs in parallel, ~75s) ---');
  await Promise.all([timeoutScenario(), offlineScenario(), capacityScenario(), batchingScenario()]);
  await Promise.all(created.map((c) => setStatus(c.id, c.token, 'CANCELLED'))); // stop leftover READY orders from being re-offered
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed${failed ? `, ${failed} FAILED` : ''}`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
