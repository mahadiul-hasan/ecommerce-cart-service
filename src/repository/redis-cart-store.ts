import { Redis } from "ioredis";
import { ownerKey, type Cart, type CartOwner } from "../domain/cart.js";
import type { CartStore } from "./cart-store.js";
import type { DomainEvent } from "../events/outbox.js";

// Redis-backed cart store (REDIS_URL set). One key per cart:
//   cart:guest:<guestToken>  /  cart:customer:<customerId>
// The cart is stored as JSON and the key TTL is set to the cart's
// remaining lifetime, so expiry/pruning is handled natively by Redis.
// Items still contain NO price - productId/variantId/storeId/quantity only.

interface StoredCart extends Omit<Cart, "createdAt" | "updatedAt" | "expiresAt" | "items"> {
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  items: Array<
    Omit<Cart["items"][number], "addedAt" | "updatedAt"> & {
      addedAt: string;
      updatedAt: string;
    }
  >;
}

function serialize(cart: Cart): string {
  return JSON.stringify(cart);
}

function deserialize(raw: string): Cart {
  const stored = JSON.parse(raw) as StoredCart;
  return {
    ...stored,
    createdAt: new Date(stored.createdAt),
    updatedAt: new Date(stored.updatedAt),
    expiresAt: new Date(stored.expiresAt),
    items: stored.items.map((i) => ({
      ...i,
      addedAt: new Date(i.addedAt),
      updatedAt: new Date(i.updatedAt),
    })),
  };
}

export class RedisCartStore implements CartStore {
  private readonly redis: Redis;

  constructor(
    redisUrl: string,
    /** Direct event publishing hook (no outbox table in Redis mode). */
    private readonly onEvent?: (event: DomainEvent) => void,
  ) {
    // lazyConnect: constructing the store never blocks boot; the first
    // command (or /readyz ping) establishes the connection.
    this.redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 3 });
  }

  private key(owner: CartOwner): string {
    return `cart:${ownerKey(owner)}`;
  }

  async getByOwner(owner: CartOwner): Promise<Cart | null> {
    const raw = await this.redis.get(this.key(owner));
    if (!raw) return null;
    const cart = deserialize(raw);
    if (cart.expiresAt.getTime() <= Date.now()) {
      // Belt and braces: the key TTL should have removed it already.
      await this.redis.del(this.key(owner));
      return null;
    }
    return cart;
  }

  async save(cart: Cart, event?: DomainEvent): Promise<void> {
    const ttlMs = cart.expiresAt.getTime() - Date.now();
    if (ttlMs <= 0) {
      await this.redis.del(this.key(cart.owner));
      return;
    }
    await this.redis.set(this.key(cart.owner), serialize(cart), "PX", ttlMs);
    if (event) this.onEvent?.(event);
  }

  async deleteByOwner(owner: CartOwner): Promise<void> {
    await this.redis.del(this.key(owner));
  }

  async pruneExpired(_now: Date): Promise<number> {
    // Redis key TTL expires carts natively; nothing to prune manually.
    return 0;
  }

  async ping(): Promise<void> {
    await this.redis.ping();
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }
}
