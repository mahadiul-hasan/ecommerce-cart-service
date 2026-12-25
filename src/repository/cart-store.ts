import { ownerKey, type Cart, type CartOwner } from "../domain/cart.js";
import type { DomainEvent } from "../events/outbox.js";

// Storage interface for carts. Three implementations:
//   - PostgresCartRepository (DATABASE_URL set): durable, outbox events.
//   - RedisCartStore        (REDIS_URL set):    native key TTL expiry.
//   - InMemoryCartStore     (neither set):      standalone/dev boot only.
// The service layer depends only on this interface, never on a concrete
// store, so domain rules are identical in every mode.
export interface CartStore {
  getByOwner(owner: CartOwner): Promise<Cart | null>;
  /**
   * Insert or replace the whole cart (items included). `event`, when
   * given, is written to the transactional outbox by the Postgres
   * implementation in the same transaction; other stores ignore it.
   */
  save(cart: Cart, event?: DomainEvent): Promise<void>;
  deleteByOwner(owner: CartOwner): Promise<void>;
  /** Delete every cart expired at `now`; returns how many were pruned. */
  pruneExpired(now: Date): Promise<number>;
  /** Readiness probe; resolves when the backing store answers. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

function cloneCart(cart: Cart): Cart {
  return {
    ...cart,
    owner: { ...cart.owner },
    items: cart.items.map((i) => ({
      ...i,
      addedAt: new Date(i.addedAt),
      updatedAt: new Date(i.updatedAt),
    })),
    createdAt: new Date(cart.createdAt),
    updatedAt: new Date(cart.updatedAt),
    expiresAt: new Date(cart.expiresAt),
  };
}

/**
 * In-memory fallback so the service boots standalone with no Redis and no
 * Postgres (same pattern as the Phase 1 Go services). Data is lost on
 * restart and not shared between replicas - development/testing only.
 * Deep copies in and out so callers can never mutate stored state.
 */
export class InMemoryCartStore implements CartStore {
  private readonly carts = new Map<string, Cart>();

  /**
   * In non-Postgres modes there is no outbox table, so domain events are
   * handed to this callback for direct publishing (see events/publisher).
   */
  constructor(private readonly onEvent?: (event: DomainEvent) => void) {}

  async getByOwner(owner: CartOwner): Promise<Cart | null> {
    const cart = this.carts.get(ownerKey(owner));
    return cart ? cloneCart(cart) : null;
  }

  async save(cart: Cart, event?: DomainEvent): Promise<void> {
    this.carts.set(ownerKey(cart.owner), cloneCart(cart));
    if (event) this.onEvent?.(event);
  }

  async deleteByOwner(owner: CartOwner): Promise<void> {
    this.carts.delete(ownerKey(owner));
  }

  async pruneExpired(now: Date): Promise<number> {
    let pruned = 0;
    for (const [key, cart] of this.carts) {
      if (cart.expiresAt.getTime() <= now.getTime()) {
        this.carts.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  async ping(): Promise<void> {
    // Always ready: no external dependency.
  }

  async close(): Promise<void> {
    this.carts.clear();
  }
}
