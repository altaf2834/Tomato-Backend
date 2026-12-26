import { z } from 'zod';
import { env } from '../../config/env';
import { pool } from '../../db/pool';
import { AppError } from '../../lib/errors';
import { Role } from '../../middleware/auth';
import { getOrder } from '../orders/orders.service';
import { getLocation } from '../riders/location';
import { etaSeconds } from '../tracking/tracking.service';
import { classifyDelay } from './delay';

type User = { id: string; role: Role };

// Every fact the assistant may state comes from this function (authorised per user).
async function orderFacts(user: User, orderId: string) {
  const o = await getOrder(user, orderId);
  const { rows: events } = await pool.query('SELECT to_status, created_at FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]);
  const { rows: [rest] } = await pool.query('SELECT lat, lng FROM restaurants WHERE id = $1', [o.restaurant_id]);
  const { rows: [exp] } = await pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'EXPIRED'`, [orderId]);
  const rider = o.rider_id ? await getLocation(o.rider_id) : null;
  const live = rider && ['READY', 'PICKED_UP'].includes(o.status);
  const last = events[events.length - 1];
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(last.created_at).getTime()) / 60000));
  return {
    order_id: o.id, status: o.status as string, paid: o.paid_at !== null, rider_assigned: !!o.rider_id,
    eta_minutes: live ? Math.round(etaSeconds({ ...o, rlat: rest.lat, rlng: rest.lng }, rider!) / 60) : null,
    timeline: events.map((e) => ({ status: e.to_status, at: e.created_at })),
    offers_expired_without_accept: exp.n,
    delay: classifyDelay({ status: o.status, paid: o.paid_at !== null, has_rider: !!o.rider_id, minutes_in_stage: minutes }),
  };
}
type Facts = Awaited<ReturnType<typeof orderFacts>>;

const tools = [
  { type: 'function', function: { name: 'get_order_status', description: 'Current status, payment, rider assignment and ETA of an order.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } },
  { type: 'function', function: { name: 'get_delay_analysis', description: 'Status timeline, expired offers and the rule-based delay reason for an order.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } },
];

async function runTool(user: User, name: string, args: any) {
  const { order_id } = z.object({ order_id: z.string().uuid() }).parse(args);
  const f = await orderFacts(user, order_id);
  if (name === 'get_order_status') return { order_id: f.order_id, status: f.status, paid: f.paid, rider_assigned: f.rider_assigned, eta_minutes: f.eta_minutes };
  if (name === 'get_delay_analysis') return { order_id: f.order_id, status: f.status, timeline: f.timeline, offers_expired_without_accept: f.offers_expired_without_accept, delay: f.delay };
  throw new Error(`Unknown tool ${name}`);
}

const SYSTEM = `You are Tomato's order support assistant. You can only know what the tools return.
Always call a tool before answering. Never state or guess an order status, ETA or delay reason that a tool did not return.
If a tool errors or has no data, say you could not find that information. Keep answers to 1-3 sentences.`;

async function chat(messages: any[]) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: env.LLM_MODEL, messages, tools, tool_choice: 'auto', temperature: 0 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`LLM ${r.status}`);
  return (await r.json()).choices[0].message;
}

async function askModel(user: User, orderId: string, question: string): Promise<{ answer: string; tools_used: string[] }> {
  const messages: any[] = [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Order id: ${orderId}\nQuestion: ${question}` }];
  const used: string[] = [];
  for (let round = 0; round < 4; round++) {
    const msg = await chat(messages);
    if (!msg.tool_calls?.length) {
      if (!used.length) throw new Error('Model answered without using tools');
      return { answer: msg.content, tools_used: used };
    }
    messages.push(msg);
    for (const call of msg.tool_calls) {
      used.push(call.function.name);
      let content: unknown;
      try { content = await runTool(user, call.function.name, JSON.parse(call.function.arguments)); }
      catch (e: any) { content = { error: e instanceof AppError ? e.message : 'lookup failed' }; }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(content) });
    }
  }
  throw new Error('Too many tool rounds');
}

// Used when the LLM is unavailable: still grounded, built only from database facts.
function fallbackAnswer(f: Facts, question: string) {
  const eta = f.eta_minutes !== null ? ` Estimated arrival in about ${f.eta_minutes} min.` : '';
  if (/late|delay|why|slow/i.test(question)) {
    return f.delay.late
      ? `Your order is ${f.status} and has been in this stage for ${f.delay.minutes_in_stage} min. Likely reason: ${f.delay.reason}.${eta}`
      : `Your order is ${f.status} and is not delayed right now.${eta}`;
  }
  return `Your order is ${f.status}${f.paid ? '' : ' (payment not confirmed yet)'}.${f.rider_assigned ? ' A rider is assigned.' : ''}${eta}`;
}

export async function ask(user: User, question: string, orderId?: string) {
  if (!orderId) {
    const { rows } = await pool.query('SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [user.id]);
    if (!rows[0]) throw new AppError(404, 'NO_ORDER', 'No order found');
    orderId = rows[0].id as string;
  }
  const facts = await orderFacts(user, orderId); // also enforces who may ask about this order
  let answer: string, source: 'llm' | 'fallback' = 'llm', tools_used: string[] = [];
  try {
    if (!env.LLM_API_KEY) throw new Error('no key');
    ({ answer, tools_used } = await askModel(user, orderId, question));
  } catch (e: any) {
    console.warn('support LLM unavailable:', e.message);
    answer = fallbackAnswer(facts, question);
    source = 'fallback';
  }
  return { answer, order_id: orderId, status: facts.status, delay: facts.delay, tools_used, source };
}

export async function activeDelays() {
  const { rows } = await pool.query(
    `SELECT o.id, o.status, o.paid_at IS NOT NULL AS paid, o.rider_id IS NOT NULL AS has_rider,
            floor(extract(epoch FROM now() - e.created_at) / 60)::int AS minutes
     FROM orders o JOIN LATERAL (SELECT created_at FROM order_events WHERE order_id = o.id ORDER BY id DESC LIMIT 1) e ON true
     WHERE o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP')`);
  const delayed = rows
    .map((r) => ({ order_id: r.id, status: r.status, ...classifyDelay({ status: r.status, paid: r.paid, has_rider: r.has_rider, minutes_in_stage: r.minutes }) }))
    .filter((d) => d.late);
  const summary: Record<string, number> = {};
  for (const d of delayed) summary[d.reason] = (summary[d.reason] ?? 0) + 1;
  return { active_orders: rows.length, delayed, summary };
}
