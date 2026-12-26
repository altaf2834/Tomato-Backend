# Architecture

Tomato is a single deployable (one Node process) made of clear modules. Postgres is the source of truth; Redis holds the
queue, rider positions and the pub/sub used for live tracking.

```mermaid
flowchart LR
  Cust[Customer app] -->|POST /api/orders| API
  Rest[Restaurant app] -->|POST status| API
  Rider[Rider app] -->|location, offers, accept| API
  PSP[Payment provider] -->|signed webhook| API
  subgraph Process[One Node process]
    API[Express API<br/>auth, orders, payments, riders, support]
    W[Dispatch worker<br/>BullMQ]
    GW[SSE gateway]
    SW[Sweepers<br/>offline + recovery]
  end
  API --> PG[(Postgres<br/>orders, offers, events)]
  W --> PG
  API -->|enqueue assign| RD[(Redis<br/>GEO, queue, pub/sub)]
  RD --> W
  API -->|GEOADD ping| RD
  W -->|GEOSEARCH nearest| RD
  API -->|publish events| RD
  RD -->|psubscribe order:*| GW
  GW -->|SSE: status, location, ETA| Cust
  API -->|tool calls| LLM[Groq LLM]
  SW --> PG
  SW --> RD
```

## Modules

`auth`, `orders` (state machine, idempotency), `payments` (webhook), `riders` (location, offers, accept), `dispatch` (queue and worker),
`tracking` (SSE and ETA), `support` (AI and delay rules), `eval` (test hook). Each has routes and a service; shared code is in `lib`, `middleware`, `db`, `redis`.

## Data model (Postgres)

| Table | Purpose | Key constraints |
|---|---|---|
| `users` | everyone who logs in; role is customer, restaurant, rider or admin | unique email |
| `restaurants`, `riders` | role details, same id as the user; riders hold `capacity` and `active_orders` | `CHECK (active_orders BETWEEN 0 AND capacity)` |
| `orders` | status, total, drop point, rider, `paid_at`, idempotency key and request hash | `UNIQUE (customer_id, idempotency_key)`, status `CHECK` |
| `offers` | an order offered to a rider, with `expires_at` and status PENDING, ACCEPTED or EXPIRED | partial unique index: one PENDING offer per order |
| `order_events` | every status change with a timestamp (feeds support and delay analysis) | |
| `payment_events` | processed webhook ids | primary key on the provider event id |

Redis: `riders:geo` (GEO set, latest position per rider), `riders:seen` (sorted set, last ping time),
`order:<id>` pub/sub channels, the BullMQ `dispatch` queue, and short-lived keys (`dispatch:alive:*`, `rider:idle:*`).

## Key flows

**Order life.** Create (idempotent) -> payment webhook sets `paid_at` -> restaurant ACCEPTED (needs payment) -> READY enqueues `assign`
-> rider accepts -> PICKED_UP -> DELIVERED. Illegal transitions return 409 before any role check.

**Dispatch.** The worker reads the restaurant position, runs `GEOSEARCH` (5 km, nearest first), drops riders silent for over 60 s,
prefers a rider already collecting from the same restaurant (batching), then tries each rider: lock the rider row, check
`active_orders + pending offers < capacity`, insert an offer (30 s). A delayed `expire` job moves the order on. If nobody is free it retries every 3 s.

**Accept.** One transaction: claim the pending, unexpired offer; take a capacity slot (`active_orders < capacity`); bind the order
(`rider_id IS NULL AND status = READY`). Any miss rolls everything back with 409.

**Tracking.** A rider ping publishes a `location` event (position and recalculated ETA) to each order the rider carries.
Status changes and assignment publish `status` and `assigned`. One Redis subscriber fans events out to open SSE connections.

**Payments.** HMAC over `<t>.<raw body>`, timing-safe compare, 5-minute tolerance, provider event id stored once, amount must match.

**Support.** The LLM can only call `get_order_status` and `get_delay_analysis`, both scoped to the caller. Answers fall back to
database templates if the LLM fails. Delay reasons are rule-based on time spent in the current stage.

## Correctness and failure handling

- **No double assignment:** the one-pending-offer index, the transactional accept, and the `rider_id IS NULL` guard each stop it independently.
- **Capacity:** row lock when offering, guarded increment when accepting, and a table CHECK as the last line.
- **Late accept:** requires `expires_at > now()` in the accept query, so it does not depend on the expiry job having run.
- **Redis restart:** it loses queued jobs and timers. A sweep every 10 s expires stale offers and restarts dispatch for READY orders
  with no live loop. Riders reappear on their next ping.
- **Offline riders:** filtered at query time (last ping over 60 s old) and removed by a background sweep.
- **Rate limiting:** per-user and per-IP limits on login, register, order creation and support, as `429 RATE_LIMITED`.

## Scaling notes

50,000 orders a day is about 0.6 orders/s on average, perhaps 5 to 10/s at peak. A ping costs one Redis pipeline and, only for riders
carrying orders, one indexed query. The API is stateless apart from the SSE connections, so it can run as several instances: dispatch correctness lives
in Postgres, and BullMQ shares one queue. For a bigger city: shard the GEO set by area, split the worker into its own process, and use a Redis-backed rate limiter.

## Trade-offs

- One process keeps deployment simple but couples API load to the worker; the worker can be split out unchanged.
- Offers go to one rider at a time. That is easy to reason about and never double-offers, but it is slower than offering to several riders at once.
- ETA uses straight-line distance at a fixed 25 km/h, with no road routing or traffic.
- Rate limits are in memory, so they are per instance.
- Surge-aware assignment is not built. A natural next step is widening the radius and prioritising the longest-waiting orders when demand exceeds supply.
