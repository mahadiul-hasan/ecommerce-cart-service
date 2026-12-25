import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { InMemoryCartStore, type CartStore } from "./repository/cart-store.js";
import { PostgresCartRepository } from "./repository/postgres-cart-repository.js";
import { RedisCartStore } from "./repository/redis-cart-store.js";
import { CartService } from "./service/cart-service.js";

// cart-service - Phase 2.
// Transport plan: gRPC server (contracts from the master repo) for
// service-to-service calls + events via the outbox. The HTTP server here
// exists only for health/readiness probes; business traffic never arrives
// over public HTTP (frontend talks GraphQL to the API Gateway only).
// gRPC surface (planned): GetCart, AddItem, UpdateItemQuantity,
// RemoveItem, ClearCart, MergeGuestCart.
// Storage: DATABASE_URL -> Postgres, else REDIS_URL -> Redis, else
// in-memory (standalone dev boot; see src/config.ts).
const config = loadConfig("cart-service", 8086, 50056);

const store: CartStore =
  config.storageMode === "postgres"
    ? new PostgresCartRepository(createPool(config.databaseUrl!))
    : config.storageMode === "redis"
      ? new RedisCartStore(config.redisUrl!)
      : new InMemoryCartStore();

const cartService = new CartService(store, {
  maxQuantityPerItem: config.maxQuantityPerItem,
  ttlMs: config.cartTtlMs,
});

// Periodic expiry sweep (no-op in Redis mode, where key TTL expires carts).
const pruneTimer = setInterval(() => {
  void cartService.pruneExpiredCarts().catch((err: unknown) => {
    console.error("cart expiry prune failed", err);
  });
}, 10 * 60 * 1000);
pruneTimer.unref();

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.url === "/healthz" || req.url === "/health") {
    // Liveness: process is up. Deliberately does not touch storage.
    return send(200, { status: "ok", service: config.serviceName });
  }
  if (req.url === "/readyz") {
    try {
      await store.ping();
      return send(200, {
        status: "ready",
        service: config.serviceName,
        storage: config.storageMode,
      });
    } catch {
      return send(503, { status: "not-ready", service: config.serviceName });
    }
  }
  return send(404, { error: "not found" });
});

server.listen(config.port, () => {
  console.log(
    `${config.serviceName} listening on :${config.port} (health: /healthz, ` +
      `gRPC planned on :${config.grpcPort}, storage: ${config.storageMode})`,
  );
});

// TODO(phase-2): start the gRPC server here once the .proto contracts land
// in the master repo, and start the outbox relay worker (see src/events).

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    clearInterval(pruneTimer);
    server.close(() => void store.close().then(() => process.exit(0)));
  });
}
