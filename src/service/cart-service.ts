import { randomUUID } from "node:crypto";
import {
  addItem,
  assertValidOwner,
  clearCart,
  createCart,
  groupItemsByStore,
  isExpired,
  mergeCarts,
  removeItem,
  updateItemQuantity,
  type AddItemInput,
  type Cart,
  type CartOptions,
  type CartOwner,
  type CappedItem,
  type StoreCartGroup,
} from "../domain/cart.js";
import type { CartStore } from "../repository/cart-store.js";

// Application service: orchestrates the pure domain rules over whichever
// CartStore is configured (Postgres / Redis / in-memory). Transport
// (gRPC handlers, later) calls this layer only - never the store directly.

export interface CartView {
  cartId: string;
  owner: CartOwner;
  /** One group per store; checkout splits into one order per store. */
  stores: StoreCartGroup[];
  itemCount: number;
  totalQuantity: number;
  expiresAt: Date;
  // Deliberately NO prices or totals in money: the gateway joins live
  // server-side prices from product-service for display, and
  // order-service re-reads them at checkout. A client-sent price is
  // ignored by design, everywhere.
}

export class CartService {
  constructor(
    private readonly store: CartStore,
    private readonly opts: CartOptions,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Existing cart, or null. An expired cart is deleted and reported null. */
  async getCart(owner: CartOwner): Promise<Cart | null> {
    assertValidOwner(owner);
    const cart = await this.store.getByOwner(owner);
    if (!cart) return null;
    if (isExpired(cart, this.clock())) {
      await this.store.deleteByOwner(owner);
      return null;
    }
    return cart;
  }

  async getOrCreateCart(owner: CartOwner): Promise<Cart> {
    const existing = await this.getCart(owner);
    if (existing) return existing;
    const cart = createCart(randomUUID(), owner, this.opts, this.clock());
    await this.store.save(cart);
    return cart;
  }

  async addItem(
    owner: CartOwner,
    input: AddItemInput,
  ): Promise<{ cart: Cart; capped: boolean }> {
    const cart = await this.getOrCreateCart(owner);
    const result = addItem(cart, input, this.opts, this.clock());
    await this.store.save(result.cart);
    return result;
  }

  async updateItemQuantity(
    owner: CartOwner,
    productId: string,
    variantId: string | null,
    quantity: number,
  ): Promise<Cart> {
    const cart = await this.getOrCreateCart(owner);
    const next = updateItemQuantity(cart, productId, variantId, quantity, this.opts, this.clock());
    await this.store.save(next);
    return next;
  }

  async removeItem(
    owner: CartOwner,
    productId: string,
    variantId: string | null,
  ): Promise<Cart> {
    const cart = await this.getOrCreateCart(owner);
    const next = removeItem(cart, productId, variantId, this.opts, this.clock());
    await this.store.save(next);
    return next;
  }

  async clearCart(owner: CartOwner): Promise<Cart> {
    const cart = await this.getOrCreateCart(owner);
    const next = clearCart(cart, this.opts, this.clock());
    await this.store.save(next);
    return next;
  }

  /**
   * Guest -> login merge: fold the guest cart into the customer's cart
   * (quantities summed, capped per item), then delete the guest cart.
   * A missing/expired guest cart merges as a no-op. Emits `cart.merged`
   * via the outbox in Postgres mode.
   */
  async mergeGuestCart(
    guestToken: string,
    customerId: string,
  ): Promise<{ cart: Cart; cappedItems: CappedItem[] }> {
    const customerOwner: CartOwner = { kind: "customer", customerId };
    const guestOwner: CartOwner = { kind: "guest", guestToken };
    const target = await this.getOrCreateCart(customerOwner);
    const source = await this.getCart(guestOwner);
    if (!source || source.items.length === 0) {
      if (source) await this.store.deleteByOwner(guestOwner);
      return { cart: target, cappedItems: [] };
    }
    const { cart, cappedItems } = mergeCarts(target, source, this.opts, this.clock());
    await this.store.save(cart, {
      type: "cart.merged",
      aggregateId: cart.id,
      payload: {
        cartId: cart.id,
        customerId,
        mergedItemCount: source.items.length,
        cappedItems,
      },
    });
    await this.store.deleteByOwner(guestOwner);
    return { cart, cappedItems };
  }

  /** Multi-store grouped view for display/checkout. Empty cart if none. */
  async getCartView(owner: CartOwner): Promise<CartView> {
    const cart = await this.getOrCreateCart(owner);
    const stores = groupItemsByStore(cart);
    return {
      cartId: cart.id,
      owner: cart.owner,
      stores,
      itemCount: cart.items.length,
      totalQuantity: cart.items.reduce((sum, i) => sum + i.quantity, 0),
      expiresAt: cart.expiresAt,
    };
  }

  /** Periodic cleanup of expired carts (Redis mode expires natively). */
  async pruneExpiredCarts(): Promise<number> {
    return this.store.pruneExpired(this.clock());
  }
}
