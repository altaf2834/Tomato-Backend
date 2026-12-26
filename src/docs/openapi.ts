type Op = [method: 'get' | 'post', path: string, summary: string, tag: string, auth: boolean, body?: Record<string, string>, headers?: string[]];

const ops: Op[] = [
  ['post', '/api/auth/register', 'Register (customer, rider or restaurant)', 'Auth', false, { role: 'string', email: 'string', password: 'string', lat: 'number (restaurant)', lng: 'number (restaurant)' }],
  ['post', '/api/auth/login', 'Log in and get a JWT', 'Auth', false, { email: 'string', password: 'string' }],
  ['post', '/api/orders', 'Place an order (customer)', 'Orders', true, { restaurant_id: 'uuid', total: 'number', items: 'array', drop: 'object {lat,lng}' }, ['Idempotency-Key']],
  ['get', '/api/orders/{id}', 'Get an order', 'Orders', true],
  ['post', '/api/orders/{id}/status', 'Move an order to the next legal status', 'Orders', true, { status: 'ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED' }],
  ['get', '/api/orders/{id}/track', 'Live tracking over SSE: events snapshot, status, assigned, location (with eta_seconds)', 'Tracking', true],
  ['post', '/api/riders/{id}/location', 'Rider location ping (every 5s)', 'Riders', true, { lat: 'number', lng: 'number' }],
  ['get', '/api/riders/{id}/offers', 'Pending offers for a rider', 'Riders', true],
  ['post', '/api/riders/{id}/offers/{offerId}/accept', 'Accept an offer within 30s', 'Riders', true],
  ['post', '/api/payments/webhook', 'Signed payment webhook (X-Signature: t=<unix>,v1=<hmac>)', 'Payments', false, { id: 'string', type: 'payment.succeeded', data: 'object {order_id, amount}' }, ['X-Signature']],
  ['post', '/api/support/ask', 'Ask about an order, e.g. where is my order / why is it late (answers come from tool calls on real data)', 'Support', true, { question: 'string', order_id: 'uuid (optional for customers: defaults to latest order)' }],
  ['get', '/api/support/delays', 'Ops: active orders past their stage limit, with delay reason (admin)', 'Support', true],
  ['post', '/api/eval/actors', 'Create test riders, restaurants and customers (ENABLE_EVAL=true)', 'Eval', false, { riders: 'number', restaurants: 'number', customers: 'number', near: 'object {lat,lng}', rider_capacity: 'number' }],
];

const paths: Record<string, any> = {};
for (const [method, path, summary, tag, auth, body, headers] of ops) {
  paths[path] = {
    ...paths[path],
    [method]: {
      summary, tags: [tag],
      security: auth ? [{ bearerAuth: [] }] : [],
      parameters: [
        ...[...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } })),
        ...(headers ?? []).map((name) => ({ name, in: 'header', required: true, schema: { type: 'string' } })),
      ],
      ...(body && { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, { description: v }])) } } } } }),
      responses: {
        '200': { description: 'Success' },
        default: { description: 'Error: { "error": { "code", "message", "details" } }' },
      },
    },
  };
}

export const openApiSpec = {
  openapi: '3.0.3',
  info: { title: 'Tomato delivery API', version: '1.0.0', description: 'Orders, dispatch, rider tracking and payments.' },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  paths,
};
