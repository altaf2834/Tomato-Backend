# Tomato: food-delivery dispatch backend

Order API, queue-driven rider dispatch, live tracking (SSE), signed payment webhooks and an AI support endpoint.
Node 20, TypeScript, Express, Postgres, Redis (GEO + BullMQ). One deployable: the API and the dispatch worker run in the same process.

- Architecture, data model and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md)
- Interactive API docs: `GET /docs` (OpenAPI JSON at `/openapi.json`)
- Health check: `GET /health`

## Architecture

| Module | Responsibility |
|---|---|
| `auth` | JWT auth, roles `customer`, `restaurant`, `rider`, `admin` (admin is created from env, never self-registered) |
| `orders` | Order API, state machine, idempotent creation |
| `payments` | Signed webhook, replay protection; order can only be accepted after payment |
| `riders` | Location ingestion (Redis GEO), offers, accept |
| `dispatch` | BullMQ queue + worker: offers READY orders to the nearest free rider |
| `tracking` | SSE stream with rider location and ETA, fed by Redis pub/sub |
| `support` | AI support via tool calls (Groq), plus rule-based delay classification for ops |
| `eval` | Test hook that creates actors (enabled by `ENABLE_EVAL=true`) |

Flow: customer places order -> payment webhook marks it paid -> restaurant `ACCEPTED` -> `READY` enqueues a dispatch job ->
worker offers it to the nearest online rider with free capacity (30 s to accept, else next rider) -> rider accepts ->
`PICKED_UP` -> `DELIVERED`.

## Run locally

```bash
npm install
cp .env.example .env        # fill in values; DATABASE_URL / REDIS_URL must match docker-compose.yml ports
docker compose up -d        # Postgres + Redis
npm run migrate
npm run dev
```

Docker image (applies migrations, then starts the server): `docker build -t tomato . && docker run --env-file .env -p 3000:3000 tomato`

### Environment variables

| Name | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Postgres and Redis connections |
| `JWT_SECRET` | At least 32 characters |
| `PAYMENT_WEBHOOK_SECRET` | Webhook HMAC secret (`whsec_aiopen_r2_test` for the evaluation) |
| `ENABLE_EVAL` | `true` enables `POST /api/eval/actors` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Optional: creates an admin account at startup |
| `LLM_API_KEY`, `LLM_MODEL` | Groq key and model (default `openai/gpt-oss-120b`). Without a key, support falls back to template answers built from the database |
| `PORT` | Defaults to 3000 |

## API summary

All errors look like `{"error": {"code", "message", "details"}}`. Send `Authorization: Bearer <jwt>`.

| Route | Who | Notes |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | public | roles: customer, rider, restaurant (needs `lat`,`lng`) |
| `POST /api/orders` | customer | header `Idempotency-Key` required; body `restaurant_id` + (`total` or `items`), optional `drop {lat,lng}` |
| `GET /api/orders/:id` | participants, admin | returns `id`, `status`, `total`, ... |
| `POST /api/orders/:id/status` | restaurant, rider, customer, admin | body `{status}`; illegal transitions return 409 |
| `GET /api/orders/:id/track` | participants | SSE, see below |
| `POST /api/riders/:id/location` | rider (self) | body `{lat,lng}`, send every 5 s |
| `GET /api/riders/:id/offers` | rider (self) | `{offers:[{offer_id, order_id}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider (self) | 409 if expired, taken, or rider at capacity |
| `POST /api/payments/webhook` | provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |
| `POST /api/support/ask` | customer, admin | `{question, order_id?}` |
| `GET /api/support/delays` | admin | active orders past their stage limit, with reason |
| `POST /api/eval/actors` | public (flag) | returns riders, restaurants, customers with tokens |

### Live tracking (SSE)

`GET /api/orders/:id/track` with `Authorization: Bearer <token>` (or `?token=<jwt>` for browsers' EventSource). Events:

- `snapshot`: `{status, rider: {lat,lng}|null, eta_seconds}` (sent first)
- `status`: `{status}`
- `assigned`: `{rider_id}`
- `location`: `{lat, lng, status, eta_seconds}` on every rider ping while the order is READY or PICKED_UP

ETA = remaining distance (rider -> restaurant -> customer before pickup, rider -> customer after) at an assumed 25 km/h.

### Order state machine

`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus `CANCELLED`.
Customers may cancel only in `PLACED`/`ACCEPTED`; the restaurant or an admin may cancel up to `READY`. `ACCEPTED` requires a successful payment.
The legality of a transition is checked before the caller's role, so an illegal jump is always a 409.

## Feature status

| Item | Status |
|---|---|
| M1 Auth, roles, validation, one error format | Done |
| M2 State machine and idempotent orders | Done |
| M3 Rider locations (Redis GEO), offline after 60 s | Done |
| M4 Dispatch: nearest rider, 30 s offers, race-safe | Done |
| M5 Live tracking with ETA (SSE) | Done |
| M6 Signed, idempotent payment webhook | Done |
| M7 AI support (tool calls) and delay classification | Done |
| G1 Dispatch race tests | Partial: `verify` and `simulate` are scripts against a running server, not a unit-test framework |
| G2 Simulator (default 300 orders, 100 riders; configurable) | Done |
| Bonus: rate limiting | Done (login, register, orders, support) |
| Bonus: batching | Done (same-restaurant: a rider already collecting gets the next order first; shown as `batched_with`) |
| Bonus: surge-aware assignment | Not built |

## Test logins

There are no fixed passwords in the repo.
- **Test actors:** `POST /api/eval/actors` (with `ENABLE_EVAL=true`) returns ready-to-use riders, restaurants and customers, each with a JWT.
- **Your own account:** `POST /api/auth/register` for customer, rider or restaurant, then `POST /api/auth/login`.
- **Admin:** created at startup from `ADMIN_EMAIL` and `ADMIN_PASSWORD`, then `POST /api/auth/login`.

## Testing

```bash
npm run verify     # ~90 s: about 55 end-to-end checks against a running server (auth, state machine, webhook, dispatch, timeout, offline, capacity, SSE, support)
npm run simulate   # 100 riders / 300 orders over 2 min; reports double assignments and capacity violations
```

`verify` reads `ADMIN_EMAIL`/`ADMIN_PASSWORD` from the environment to include the admin checks.

## Design notes (walkthrough answers)

**How double assignment is prevented.** Three independent layers in Postgres:
1. A partial unique index allows only one `PENDING` offer per order, so two riders can never hold the same order at once.
2. Accepting is one transaction: `UPDATE offers ... WHERE status='PENDING' AND expires_at > now()` claims the offer, `UPDATE riders SET active_orders = active_orders + 1 WHERE active_orders < capacity` takes a slot, and `UPDATE orders SET rider_id = ... WHERE rider_id IS NULL AND status='READY'` binds the order. If any step matches no row, the whole transaction rolls back.
3. Capacity also has a `CHECK (active_orders <= capacity)` constraint. When the worker creates an offer it locks the rider row (`FOR UPDATE`) and counts active orders plus pending offers, so parallel workers cannot over-offer one rider.
The design stays correct with several app instances, because correctness lives in the database, not in process memory.

**What happens when a rider accepts after the timeout.** The accept query requires `status='PENDING' AND expires_at > now()`, so a late accept returns 409 `OFFER_NOT_AVAILABLE` even if the expiry job has not run yet. The expiry job marks the offer `EXPIRED` and re-enqueues dispatch, which offers the order to the next rider (a rider who just let an offer expire is skipped for 2 minutes).

**How location writes scale.** A ping never touches Postgres. It is one Redis pipeline: `GEOADD` (latest position, overwritten in place) plus `ZADD` (last-seen time). 100 riders pinging every 5 s is 20 writes/s, and 50,000 orders/day is far below Redis capacity. "Nearest riders" is a single `GEOSEARCH`. Riders silent for 60 s are filtered out at query time and swept by a background job. For a larger deployment, Redis can be sharded by city/geohash, and pings batched.

**Recovery after a Redis restart.** Postgres is the source of truth; Redis holds only the queue, timers and rider positions. A background sweep every 10 s expires offers whose timer was lost and restarts dispatch for any READY order with no rider and no live dispatch loop, so a Redis restart cannot strand an order. Riders reappear on their next ping.

**Rate limiting and batching (bonus).** Limits are per client: 10 login attempts per minute per IP and email, 100 registrations per minute per IP, 120 orders and 30 support questions per minute per user. They return `429 RATE_LIMITED` and sit far above normal use. Batching only reorders dispatch candidates: a rider already collecting another READY order from the same restaurant is tried first, and the usual capacity and offer rules still apply.

**Payments.** The signature is verified over the raw body with a timing-safe compare, timestamps older than 5 minutes are rejected, event ids are stored (`payment_events` primary key) so a replay is a no-op, and the amount must match the order total.

**AI support.** The model has two tools (`get_order_status`, `get_delay_analysis`) that read real order data, scoped to what the caller may see. The prompt forbids stating anything a tool did not return, the response also includes the status straight from the database, and if the LLM is unavailable the endpoint answers from the same data using templates. Delay reasons for ops (`PAYMENT_PENDING`, `RESTAURANT_NOT_ACCEPTING`, `RESTAURANT_PREPARING_SLOW`, `NO_RIDER_AVAILABLE`, `RIDER_SLOW_TO_PICKUP`, `DELIVERY_SLOW`) come from deterministic rules on time-in-stage, not from the model.

## Assumptions and limitations

- The order body shape and the `amount == total` check are assumptions; `drop` defaults to the restaurant's location.
- ETA uses straight-line distance at a fixed speed, no road routing.
- Dispatch radius is 5 km; offers retry every 3 s while an order is READY and no rider is free.
- Not implemented: surge-aware assignment. Rate limits are in memory (per instance).

## AI usage log

- **Claude (Anthropic)** was used as a pair-programming assistant: planning the architecture, drafting the modules, the verification and simulation scripts, this documentation, and debugging deployment problems. I ran the code locally and on Render, ran the checks, and fixed configuration issues myself.
- **In the product:** the support endpoint calls a Groq-hosted model (`openai/gpt-oss-120b`) with two read-only tools. Its answers are constrained to tool results, and the endpoint falls back to database templates if the model is unavailable.
