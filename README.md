# cart-service

Phase 2 service of the multi-vendor microservice e-commerce platform.
Independent repo / independent database / independent deploy.

## Responsibilities
- Guest carts (bound to a guest token/session id) and customer carts
  (bound to a customer id). One live cart per owner.
- **Guest -> login merge**: quantities summed per product+variant,
  capped at the per-item maximum (`MAX_QUANTITY_PER_ITEM`, default 99);
  capped lines are reported back so the UI can inform the customer.
  The guest cart is deleted after merging.
- **Multi-store grouping**: the cart view groups items by store;
  checkout later splits into one order per store.
- Quantity limits (min 1, configurable max), add / update / remove /
  clear, and cart expiry (configurable TTL, refreshed on mutation;
  expired carts are ignored on read and pruned periodically).
- Events: `cart.merged` via the transactional outbox (Postgres mode).

## Price rule (security)
A cart item stores **only** `productId`, `variantId`, `storeId` and
`quantity` — never a price, in any storage mode, and there is no price
column in the schema. The gateway joins live server-side prices from
product-service for display; order-service re-reads them at checkout.
A client-sent price is ignored by design, everywhere.

## Storage modes (first match wins)
| Env | Mode | Notes |
| --- | --- | --- |
| `DATABASE_URL` set | Postgres | Durable; own database; outbox events. Run `migrations/001_init.sql`. |
| `REDIS_URL` set | Redis | One key per cart (`cart:guest:<token>` / `cart:customer:<id>`), native key TTL = cart expiry. |
| neither set | In-memory | Standalone/dev boot only; data lost on restart, not shared between replicas. Never use in production. |

## Run locally
```bash
cp .env.example .env   # optional: with no DATABASE_URL/REDIS_URL it boots in-memory
npm install
npm run dev            # health: GET http://localhost:8086/healthz
npm test               # unit tests (node:test via tsx)
npm run typecheck
```

Ports: health `8086` (`HEALTH_PORT`), gRPC `50056` (`GRPC_PORT`, planned —
contracts land in the master repo; the HTTP server serves only
`/health`, `/healthz`, `/readyz`).

## Rules
- Parameterized SQL only (`$1` placeholders).
- Ownership check before every cart operation (`cart:read`,
  `cart:update`, `cart:merge` — see `src/rbac/permissions.ts`); sellers
  and admins have no cart access.
- Domain logic is pure and transport-independent (`src/domain/cart.ts`);
  the service layer (`src/service/cart-service.ts`) runs it over any
  storage implementation.
- No secrets in code; configuration via environment only.
