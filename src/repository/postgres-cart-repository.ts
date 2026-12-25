import type pg from "pg";
import type { Cart, CartItem, CartOwner } from "../domain/cart.js";
import { publishEvent, type DomainEvent } from "../events/outbox.js";
import type { CartStore } from "./cart-store.js";

// Postgres repository: parameterized SQL only ($1, $2, ...), never
// interpolation. A cart save replaces the item set inside one transaction
// (cart upsert + item rewrite + optional outbox event), so readers never
// see a half-written cart.

type Row = Record<string, unknown>;

function toItem(r: Row): CartItem {
  return {
    productId: r.product_id as string,
    variantId: (r.variant_id as string | null) ?? null,
    storeId: r.store_id as string,
    quantity: Number(r.quantity),
    addedAt: r.added_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

const CART_COLUMNS =
  "id, owner_kind, guest_token, customer_id, created_at, updated_at, expires_at";

export class PostgresCartRepository implements CartStore {
  constructor(private readonly pool: pg.Pool) {}

  async getByOwner(owner: CartOwner): Promise<Cart | null> {
    const { rows } =
      owner.kind === "guest"
        ? await this.pool.query(
            `SELECT ${CART_COLUMNS} FROM carts
              WHERE owner_kind = 'guest' AND guest_token = $1`,
            [owner.guestToken],
          )
        : await this.pool.query(
            `SELECT ${CART_COLUMNS} FROM carts
              WHERE owner_kind = 'customer' AND customer_id = $1`,
            [owner.customerId],
          );
    if (!rows[0]) return null;
    const row = rows[0] as Row;
    const { rows: itemRows } = await this.pool.query(
      `SELECT product_id, variant_id, store_id, quantity, added_at, updated_at
         FROM cart_items WHERE cart_id = $1 ORDER BY added_at ASC`,
      [row.id as string],
    );
    return {
      id: row.id as string,
      owner,
      items: itemRows.map(toItem),
      createdAt: row.created_at as Date,
      updatedAt: row.updated_at as Date,
      expiresAt: row.expires_at as Date,
    };
  }

  async save(cart: Cart, event?: DomainEvent): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Upsert keyed by the partial unique index for the owner kind.
      const upsert =
        cart.owner.kind === "guest"
          ? await client.query(
              `INSERT INTO carts (id, owner_kind, guest_token, customer_id,
                                  created_at, updated_at, expires_at)
               VALUES ($1, 'guest', $2, NULL, $3, $4, $5)
               ON CONFLICT (guest_token) WHERE owner_kind = 'guest'
               DO UPDATE SET updated_at = EXCLUDED.updated_at,
                             expires_at = EXCLUDED.expires_at
               RETURNING id`,
              [cart.id, cart.owner.guestToken, cart.createdAt, cart.updatedAt, cart.expiresAt],
            )
          : await client.query(
              `INSERT INTO carts (id, owner_kind, guest_token, customer_id,
                                  created_at, updated_at, expires_at)
               VALUES ($1, 'customer', NULL, $2, $3, $4, $5)
               ON CONFLICT (customer_id) WHERE owner_kind = 'customer'
               DO UPDATE SET updated_at = EXCLUDED.updated_at,
                             expires_at = EXCLUDED.expires_at
               RETURNING id`,
              [cart.id, cart.owner.customerId, cart.createdAt, cart.updatedAt, cart.expiresAt],
            );
      const cartId = upsert.rows[0].id as string;
      await client.query(`DELETE FROM cart_items WHERE cart_id = $1`, [cartId]);
      for (const item of cart.items) {
        await client.query(
          `INSERT INTO cart_items
             (cart_id, product_id, variant_id, store_id, quantity, added_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            cartId, item.productId, item.variantId, item.storeId,
            item.quantity, item.addedAt, item.updatedAt,
          ],
        );
      }
      if (event) await publishEvent(client, event);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteByOwner(owner: CartOwner): Promise<void> {
    // cart_items rows cascade-delete with the cart.
    if (owner.kind === "guest") {
      await this.pool.query(
        `DELETE FROM carts WHERE owner_kind = 'guest' AND guest_token = $1`,
        [owner.guestToken],
      );
    } else {
      await this.pool.query(
        `DELETE FROM carts WHERE owner_kind = 'customer' AND customer_id = $1`,
        [owner.customerId],
      );
    }
  }

  async pruneExpired(now: Date): Promise<number> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM carts WHERE expires_at <= $1`,
      [now],
    );
    return rowCount ?? 0;
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
