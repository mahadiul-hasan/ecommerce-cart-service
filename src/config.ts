// Environment configuration. No secrets in code: every value comes from the
// environment (see .env.example).
//
// Unlike Phase 1 services, DATABASE_URL is OPTIONAL here: cart storage is
// Redis-first by design, and the service must boot standalone for local
// development. Mode selection (first match wins):
//   DATABASE_URL set -> Postgres repository
//   REDIS_URL set    -> Redis-backed store
//   neither          -> in-memory store (dev only, data lost on restart)
export type StorageMode = "postgres" | "redis" | "memory";

export interface Config {
  serviceName: string;
  port: number;
  grpcPort: number;
  databaseUrl: string | null;
  rabbitmqUrl: string | null;
  outboxPollMs: number;
  redisUrl: string | null;
  storageMode: StorageMode;
  cartTtlMs: number;
  maxQuantityPerItem: number;
}

function positiveNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive number`);
  }
  return value;
}

export function loadConfig(serviceName: string, defaultPort: number, defaultGrpcPort: number): Config {
  const databaseUrl = process.env.DATABASE_URL || null;
  const redisUrl = process.env.REDIS_URL || null;
  return {
    serviceName,
    port: Number(process.env.HEALTH_PORT ?? process.env.PORT ?? defaultPort),
    grpcPort: Number(process.env.GRPC_PORT ?? defaultGrpcPort),
    databaseUrl,
    rabbitmqUrl: process.env.RABBITMQ_URL || null,
    outboxPollMs: Math.floor(positiveNumber("OUTBOX_POLL_MS", 2000)),
    redisUrl,
    storageMode: databaseUrl ? "postgres" : redisUrl ? "redis" : "memory",
    cartTtlMs: positiveNumber("CART_TTL_HOURS", 720) * 60 * 60 * 1000,
    maxQuantityPerItem: Math.floor(positiveNumber("MAX_QUANTITY_PER_ITEM", 99)),
  };
}
