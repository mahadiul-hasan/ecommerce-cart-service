import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { InMemoryCartStore, type CartStore } from "./repository/cart-store.js";
import { PostgresCartRepository } from "./repository/postgres-cart-repository.js";
import { RedisCartStore } from "./repository/redis-cart-store.js";
import { CartService } from "./service/cart-service.js";
import { createEventPublisher, OutboxRelay } from "./events/publisher.js";
import type { DomainEvent } from "./events/outbox.js";
import { startCartGrpcServer, type RunningGrpcServer } from "./grpc/server.js";

// cart-service - Phase 2.
// Transport: gRPC server (platform.v1.CartService, contracts/cart.proto)
// for service-to-service calls + domain events to RabbitMQ
// (platform.events). The HTTP server here exists only for
// health/readiness probes; business traffic never arrives over public
// HTTP (frontend talks GraphQL to the API Gateway only).
// Storage: DATABASE_URL -> Postgres, else REDIS_URL -> Redis, else
// in-memory (standalone dev boot; see src/config.ts).
const config = loadConfig("cart-service", 8086, 50056);

const publisher = createEventPublisher({
  producer: config.serviceName,
  rabbitmqUrl: config.rabbitmqUrl,
});
// Postgres mode publishes via the transactional outbox + relay; Redis and
// in-memory modes publish directly through the same publisher interface.
const onEvent = (event: DomainEvent): void => {
  void publisher.publishDomainEvent(event).catch((err: unknown) => {
    console.error(`failed to publish ${event.type}`, err);
  });
};

const pool = config.storageMode === "postgres" ? createPool(config.databaseUrl!) : null;
const store: CartStore = pool
  ? new PostgresCartRepository(pool)
  : config.storageMode === "redis"
    ? new RedisCartStore(config.redisUrl!, onEvent)
    : new InMemoryCartStore(onEvent);

const outboxRelay = pool
  ? new OutboxRelay(pool, publisher, config.outboxPollMs)
  : null;
outboxRelay?.start();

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
      `storage: ${config.storageMode}, events: ${config.rabbitmqUrl ? "rabbitmq" : "noop"})`,
  );
});

let grpcServer: RunningGrpcServer | null = null;
startCartGrpcServer(cartService, config.grpcPort)
  .then((running) => {
    grpcServer = running;
    console.log(`${config.serviceName} gRPC listening on 0.0.0.0:${running.port}`);
  })
  .catch((err: unknown) => {
    console.error("failed to start gRPC server", err);
    process.exit(1);
  });

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    clearInterval(pruneTimer);
    outboxRelay?.stop();
    void (async () => {
      await grpcServer?.close().catch(() => undefined);
      await publisher.close().catch(() => undefined);
      server.close(() => void store.close().then(() => process.exit(0)));
    })();
  });
}
