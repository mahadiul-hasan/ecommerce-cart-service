// Domain models and pure cart logic for cart-service.
//
// SECURITY RULE: a cart item stores ONLY productId, variantId, storeId and
// quantity. It NEVER stores a price. Prices live in product-service and are
// re-read server-side by the gateway/order-service at display and checkout
// time, so a tampered client can never influence what is charged.
//
// All functions here are pure (no I/O, clock passed in) so the rules are
// unit-testable without a database or Redis.

export type CartOwnerKind = "guest" | "customer";

/** A cart belongs either to a guest session or to a logged-in customer. */
export type CartOwner =
  | { kind: "guest"; guestToken: string }
  | { kind: "customer"; customerId: string };

export interface CartItem {
  productId: string;
  /** Null = product has no variants (or the default variant). */
  variantId: string | null;
  /** Owning store, denormalized for multi-store grouping. */
  storeId: string;
  quantity: number;
  addedAt: Date;
  updatedAt: Date;
}

export interface Cart {
  id: string;
  owner: CartOwner;
  items: CartItem[];
  createdAt: Date;
  updatedAt: Date;
  /** After this instant the cart is expired: ignored on read, then pruned. */
  expiresAt: Date;
}

export interface CartOptions {
  /** Per-item quantity cap, e.g. 99. */
  maxQuantityPerItem: number;
  /** Cart lifetime in milliseconds, refreshed on every mutation. */
  ttlMs: number;
}

export type CartErrorCode =
  | "INVALID_QUANTITY"
  | "ITEM_NOT_FOUND"
  | "STORE_MISMATCH"
  | "INVALID_OWNER";

export class CartError extends Error {
  constructor(
    readonly code: CartErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CartError";
  }
}

/** Stable storage key for an owner, e.g. "guest:<token>" / "customer:<id>". */
export function ownerKey(owner: CartOwner): string {
  return owner.kind === "guest"
    ? `guest:${owner.guestToken}`
    : `customer:${owner.customerId}`;
}

export function assertValidOwner(owner: CartOwner): void {
  const id = owner.kind === "guest" ? owner.guestToken : owner.customerId;
  if (!id || id.trim().length === 0) {
    throw new CartError("INVALID_OWNER", "Cart owner id must not be empty");
  }
}

/**
 * A single requested quantity must be an integer within [1, max].
 * (Cumulative quantities from repeated adds/merges are capped instead of
 * rejected - see addItem/mergeCarts.)
 */
export function assertValidQuantity(quantity: number, maxQuantityPerItem: number): void {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQuantityPerItem) {
    throw new CartError(
      "INVALID_QUANTITY",
      `Quantity must be an integer between 1 and ${maxQuantityPerItem}`,
    );
  }
}

export function createCart(id: string, owner: CartOwner, opts: CartOptions, now: Date): Cart {
  assertValidOwner(owner);
  return {
    id,
    owner,
    items: [],
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + opts.ttlMs),
  };
}

export function isExpired(cart: Cart, now: Date): boolean {
  return cart.expiresAt.getTime() <= now.getTime();
}

function cloneCart(cart: Cart): Cart {
  return {
    ...cart,
    owner: { ...cart.owner },
    items: cart.items.map((i) => ({ ...i })),
  };
}

function touch(cart: Cart, opts: CartOptions, now: Date): Cart {
  cart.updatedAt = now;
  cart.expiresAt = new Date(now.getTime() + opts.ttlMs);
  return cart;
}

function findItemIndex(cart: Cart, productId: string, variantId: string | null): number {
  return cart.items.findIndex(
    (i) => i.productId === productId && i.variantId === variantId,
  );
}

export interface AddItemInput {
  productId: string;
  variantId?: string | null;
  storeId: string;
  quantity: number;
}

export interface AddItemResult {
  cart: Cart;
  /** True when the cumulative quantity hit the per-item cap. */
  capped: boolean;
}

/**
 * Add an item, summing into the existing line for the same
 * product+variant. The cumulative quantity is capped at
 * maxQuantityPerItem (reported via `capped`, never silently overflowing).
 */
export function addItem(
  cart: Cart,
  input: AddItemInput,
  opts: CartOptions,
  now: Date,
): AddItemResult {
  assertValidQuantity(input.quantity, opts.maxQuantityPerItem);
  const variantId = input.variantId ?? null;
  const next = cloneCart(cart);
  const idx = findItemIndex(next, input.productId, variantId);
  let capped = false;
  if (idx >= 0) {
    const existing = next.items[idx]!;
    if (existing.storeId !== input.storeId) {
      // A product belongs to exactly one store; a mismatch means the
      // caller sent inconsistent data - refuse rather than guess.
      throw new CartError(
        "STORE_MISMATCH",
        "Item already in cart belongs to a different store",
      );
    }
    const summed = existing.quantity + input.quantity;
    capped = summed > opts.maxQuantityPerItem;
    existing.quantity = Math.min(summed, opts.maxQuantityPerItem);
    existing.updatedAt = now;
  } else {
    next.items.push({
      productId: input.productId,
      variantId,
      storeId: input.storeId,
      quantity: input.quantity,
      addedAt: now,
      updatedAt: now,
    });
  }
  return { cart: touch(next, opts, now), capped };
}

/** Set an item's quantity exactly. Quantity 0 is invalid - use removeItem. */
export function updateItemQuantity(
  cart: Cart,
  productId: string,
  variantId: string | null,
  quantity: number,
  opts: CartOptions,
  now: Date,
): Cart {
  assertValidQuantity(quantity, opts.maxQuantityPerItem);
  const next = cloneCart(cart);
  const idx = findItemIndex(next, productId, variantId);
  if (idx < 0) throw new CartError("ITEM_NOT_FOUND", "Item is not in the cart");
  next.items[idx]!.quantity = quantity;
  next.items[idx]!.updatedAt = now;
  return touch(next, opts, now);
}

export function removeItem(
  cart: Cart,
  productId: string,
  variantId: string | null,
  opts: CartOptions,
  now: Date,
): Cart {
  const next = cloneCart(cart);
  const idx = findItemIndex(next, productId, variantId);
  if (idx < 0) throw new CartError("ITEM_NOT_FOUND", "Item is not in the cart");
  next.items.splice(idx, 1);
  return touch(next, opts, now);
}

export function clearCart(cart: Cart, opts: CartOptions, now: Date): Cart {
  const next = cloneCart(cart);
  next.items = [];
  return touch(next, opts, now);
}

export interface CappedItem {
  productId: string;
  variantId: string | null;
  requestedQuantity: number;
  appliedQuantity: number;
}

export interface MergeResult {
  cart: Cart;
  cappedItems: CappedItem[];
}

/**
 * Merge `source` (guest cart) into `target` (customer cart) at login.
 * Quantities for the same product+variant are summed and capped at
 * maxQuantityPerItem; every capped line is reported so the UI can tell
 * the customer. The source cart is deleted by the caller afterwards.
 */
export function mergeCarts(
  target: Cart,
  source: Cart,
  opts: CartOptions,
  now: Date,
): MergeResult {
  const next = cloneCart(target);
  const cappedItems: CappedItem[] = [];
  for (const item of source.items) {
    const idx = findItemIndex(next, item.productId, item.variantId);
    if (idx >= 0) {
      const existing = next.items[idx]!;
      const summed = existing.quantity + item.quantity;
      const applied = Math.min(summed, opts.maxQuantityPerItem);
      if (applied < summed) {
        cappedItems.push({
          productId: item.productId,
          variantId: item.variantId,
          requestedQuantity: summed,
          appliedQuantity: applied,
        });
      }
      existing.quantity = applied;
      existing.updatedAt = now;
    } else {
      const applied = Math.min(item.quantity, opts.maxQuantityPerItem);
      if (applied < item.quantity) {
        cappedItems.push({
          productId: item.productId,
          variantId: item.variantId,
          requestedQuantity: item.quantity,
          appliedQuantity: applied,
        });
      }
      next.items.push({ ...item, quantity: applied, updatedAt: now });
    }
  }
  return { cart: touch(next, opts, now), cappedItems };
}

export interface StoreCartGroup {
  storeId: string;
  items: CartItem[];
  /** Distinct lines in this store's group. */
  itemCount: number;
  /** Sum of quantities in this store's group. */
  totalQuantity: number;
}

/**
 * Multi-store cart view: one group per store (checkout later splits into
 * one order per store). Groups are sorted by storeId for a stable view.
 * Prices are joined by the gateway from product-service - never here.
 */
export function groupItemsByStore(cart: Cart): StoreCartGroup[] {
  const byStore = new Map<string, CartItem[]>();
  for (const item of cart.items) {
    const list = byStore.get(item.storeId) ?? [];
    list.push({ ...item });
    byStore.set(item.storeId, list);
  }
  return [...byStore.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([storeId, items]) => ({
      storeId,
      items,
      itemCount: items.length,
      totalQuantity: items.reduce((sum, i) => sum + i.quantity, 0),
    }));
}
