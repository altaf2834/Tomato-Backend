CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE restaurants (
  id uuid PRIMARY KEY REFERENCES users(id),
  lat double precision NOT NULL,
  lng double precision NOT NULL
);
CREATE TABLE riders (
  id uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_orders int NOT NULL DEFAULT 0,
  CHECK (active_orders BETWEEN 0 AND capacity)
);
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  rider_id uuid REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  total numeric(10,2) NOT NULL CHECK (total >= 0),
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED')),
  expires_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX one_pending_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE INDEX offers_by_rider ON offers (rider_id, status);
CREATE TABLE order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  from_status text,
  to_status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_by_order ON order_events (order_id);
CREATE TABLE payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
