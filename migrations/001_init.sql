-- cart-service initial schema. Own database; product_id / variant_id /
-- store_id / customer_id reference other services, with no cross-service
-- foreign keys.
--
-- SECURITY RULE: cart_items stores ONLY product, variant, store and
-- quantity. There is deliberately NO price column: prices live in
-- product-service and are re-read server-side at checkout.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS carts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('guest', 'customer')),
  -- Exactly one of guest_token / customer_id is set, matching owner_kind.
  guest_token TEXT,
  customer_id UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  CHECK (
    (owner_kind = 'guest'    AND guest_token IS NOT NULL AND customer_id IS NULL) OR
    (owner_kind = 'customer' AND customer_id IS NOT NULL AND guest_token IS NULL)
  )
);
-- One live cart per guest session / per customer.
CREATE UNIQUE INDEX IF NOT EXISTS uq_carts_guest
  ON carts (guest_token) WHERE owner_kind = 'guest';
CREATE UNIQUE INDEX IF NOT EXISTS uq_carts_customer
  ON carts (customer_id) WHERE owner_kind = 'customer';
CREATE INDEX IF NOT EXISTS idx_carts_expires ON carts (expires_at);

CREATE TABLE IF NOT EXISTS cart_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id    UUID NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id UUID NOT NULL,
  variant_id UUID,  -- NULL = product without variants
  store_id   UUID NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity >= 1),
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One line per product+variant within a cart (NULL variant coalesced).
CREATE UNIQUE INDEX IF NOT EXISTS uq_cart_items_line
  ON cart_items (cart_id, product_id,
                 COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS idx_cart_items_cart ON cart_items (cart_id);
CREATE INDEX IF NOT EXISTS idx_cart_items_store ON cart_items (store_id);

-- Transactional outbox (see src/events/outbox.ts).
CREATE TABLE IF NOT EXISTS outbox_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type   TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload      JSONB NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished
  ON outbox_events (occurred_at) WHERE published_at IS NULL;
