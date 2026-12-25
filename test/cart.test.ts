import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CartError,
  addItem,
  createCart,
  groupItemsByStore,
  isExpired,
  mergeCarts,
  type CartOptions,
  type CartOwner,
} from "../src/domain/cart.js";
import { ForbiddenError, assertCartAccess } from "../src/rbac/permissions.js";
import { InMemoryCartStore } from "../src/repository/cart-store.js";
import { CartService } from "../src/service/cart-service.js";

const OPTS: CartOptions = { maxQuantityPerItem: 99, ttlMs: 60_000 };
const GUEST: CartOwner = { kind: "guest", guestToken: "guest-token-1" };
const CUSTOMER: CartOwner = { kind: "customer", customerId: "customer-1" };
const T0 = new Date("2026-12-25T10:00:00Z");

function makeService(clock: () => Date = () => T0, opts: CartOptions = OPTS) {
  return new CartService(new InMemoryCartStore(), opts, clock);
}

describe("cart domain", () => {
  test("addItem sums into the same product+variant line", () => {
    let cart = createCart("c1", GUEST, OPTS, T0);
    cart = addItem(cart, { productId: "p1", variantId: "v1", storeId: "s1", quantity: 2 }, OPTS, T0).cart;
    const result = addItem(cart, { productId: "p1", variantId: "v1", storeId: "s1", quantity: 3 }, OPTS, T0);
    assert.equal(result.cart.items.length, 1);
    assert.equal(result.cart.items[0]!.quantity, 5);
    assert.equal(result.capped, false);
  });

  test("addItem caps cumulative quantity at the per-item max", () => {
    const opts = { maxQuantityPerItem: 5, ttlMs: 60_000 };
    let cart = createCart("c1", GUEST, opts, T0);
    cart = addItem(cart, { productId: "p1", storeId: "s1", quantity: 4 }, opts, T0).cart;
    const result = addItem(cart, { productId: "p1", storeId: "s1", quantity: 4 }, opts, T0);
    assert.equal(result.cart.items[0]!.quantity, 5);
    assert.equal(result.capped, true);
  });

  test("different variants are separate lines; null variant is its own line", () => {
    let cart = createCart("c1", GUEST, OPTS, T0);
    cart = addItem(cart, { productId: "p1", variantId: "v1", storeId: "s1", quantity: 1 }, OPTS, T0).cart;
    cart = addItem(cart, { productId: "p1", variantId: "v2", storeId: "s1", quantity: 1 }, OPTS, T0).cart;
    cart = addItem(cart, { productId: "p1", storeId: "s1", quantity: 1 }, OPTS, T0).cart;
    assert.equal(cart.items.length, 3);
  });

  test("cart items never carry a price field", () => {
    let cart = createCart("c1", GUEST, OPTS, T0);
    cart = addItem(cart, { productId: "p1", storeId: "s1", quantity: 1 }, OPTS, T0).cart;
    assert.deepEqual(Object.keys(cart.items[0]!).sort(), [
      "addedAt", "productId", "quantity", "storeId", "updatedAt", "variantId",
    ]);
  });

  test("quantity validation rejects 0, negatives, floats and over-max", () => {
    const cart = createCart("c1", GUEST, OPTS, T0);
    for (const quantity of [0, -1, 1.5, 100, Number.NaN]) {
      assert.throws(
        () => addItem(cart, { productId: "p1", storeId: "s1", quantity }, OPTS, T0),
        (err: unknown) => err instanceof CartError && err.code === "INVALID_QUANTITY",
      );
    }
  });

  test("same product from a different store is refused", () => {
    let cart = createCart("c1", GUEST, OPTS, T0);
    cart = addItem(cart, { productId: "p1", storeId: "s1", quantity: 1 }, OPTS, T0).cart;
    assert.throws(
      () => addItem(cart, { productId: "p1", storeId: "s2", quantity: 1 }, OPTS, T0),
      (err: unknown) => err instanceof CartError && err.code === "STORE_MISMATCH",
    );
  });

  test("mergeCarts sums quantities and caps at the per-item max", () => {
    const opts = { maxQuantityPerItem: 10, ttlMs: 60_000 };
    let target = createCart("c-customer", CUSTOMER, opts, T0);
    target = addItem(target, { productId: "p1", storeId: "s1", quantity: 8 }, opts, T0).cart;
    let source = createCart("c-guest", GUEST, opts, T0);
    source = addItem(source, { productId: "p1", storeId: "s1", quantity: 5 }, opts, T0).cart;
    source = addItem(source, { productId: "p2", storeId: "s2", quantity: 3 }, opts, T0).cart;

    const { cart, cappedItems } = mergeCarts(target, source, opts, T0);
    assert.equal(cart.items.length, 2);
    assert.equal(cart.items.find((i) => i.productId === "p1")!.quantity, 10);
    assert.equal(cart.items.find((i) => i.productId === "p2")!.quantity, 3);
    assert.deepEqual(cappedItems, [
      { productId: "p1", variantId: null, requestedQuantity: 13, appliedQuantity: 10 },
    ]);
  });

  test("groupItemsByStore groups multi-store carts with per-store totals", () => {
    let cart = createCart("c1", CUSTOMER, OPTS, T0);
    cart = addItem(cart, { productId: "p1", storeId: "store-b", quantity: 2 }, OPTS, T0).cart;
    cart = addItem(cart, { productId: "p2", storeId: "store-a", quantity: 1 }, OPTS, T0).cart;
    cart = addItem(cart, { productId: "p3", storeId: "store-b", quantity: 3 }, OPTS, T0).cart;

    const groups = groupItemsByStore(cart);
    assert.equal(groups.length, 2);
    assert.equal(groups[0]!.storeId, "store-a");
    assert.equal(groups[1]!.storeId, "store-b");
    assert.equal(groups[1]!.itemCount, 2);
    assert.equal(groups[1]!.totalQuantity, 5);
  });

  test("isExpired flips exactly at the expiry instant", () => {
    const cart = createCart("c1", GUEST, OPTS, T0);
    assert.equal(isExpired(cart, new Date(T0.getTime() + 59_999)), false);
    assert.equal(isExpired(cart, new Date(T0.getTime() + 60_000)), true);
  });
});

describe("cart service (in-memory store)", () => {
  test("add / update / remove / clear round-trip", async () => {
    const service = makeService();
    await service.addItem(GUEST, { productId: "p1", variantId: "v1", storeId: "s1", quantity: 2 });
    await service.addItem(GUEST, { productId: "p2", storeId: "s1", quantity: 1 });

    let cart = await service.updateItemQuantity(GUEST, "p1", "v1", 7);
    assert.equal(cart.items.find((i) => i.productId === "p1")!.quantity, 7);

    cart = await service.removeItem(GUEST, "p2", null);
    assert.equal(cart.items.length, 1);

    cart = await service.clearCart(GUEST);
    assert.equal(cart.items.length, 0);
  });

  test("update/remove of a missing item throws ITEM_NOT_FOUND", async () => {
    const service = makeService();
    await assert.rejects(
      service.updateItemQuantity(GUEST, "nope", null, 1),
      (err: unknown) => err instanceof CartError && err.code === "ITEM_NOT_FOUND",
    );
    await assert.rejects(
      service.removeItem(GUEST, "nope", null),
      (err: unknown) => err instanceof CartError && err.code === "ITEM_NOT_FOUND",
    );
  });

  test("guest and customer carts are separate", async () => {
    const service = makeService();
    await service.addItem(GUEST, { productId: "p1", storeId: "s1", quantity: 1 });
    const customerCart = await service.getCart(CUSTOMER);
    assert.equal(customerCart, null);
  });

  test("mergeGuestCart folds guest into customer and deletes the guest cart", async () => {
    const service = makeService(() => T0, { maxQuantityPerItem: 10, ttlMs: 60_000 });
    await service.addItem(CUSTOMER, { productId: "p1", storeId: "s1", quantity: 8 });
    await service.addItem(GUEST, { productId: "p1", storeId: "s1", quantity: 5 });
    await service.addItem(GUEST, { productId: "p2", storeId: "s2", quantity: 2 });

    const { cart, cappedItems } = await service.mergeGuestCart("guest-token-1", "customer-1");
    assert.equal(cart.owner.kind, "customer");
    assert.equal(cart.items.find((i) => i.productId === "p1")!.quantity, 10);
    assert.equal(cart.items.find((i) => i.productId === "p2")!.quantity, 2);
    assert.equal(cappedItems.length, 1);
    assert.equal(await service.getCart(GUEST), null);
  });

  test("merging a missing guest cart is a no-op", async () => {
    const service = makeService();
    await service.addItem(CUSTOMER, { productId: "p1", storeId: "s1", quantity: 1 });
    const { cart, cappedItems } = await service.mergeGuestCart("no-such-guest", "customer-1");
    assert.equal(cart.items.length, 1);
    assert.deepEqual(cappedItems, []);
  });

  test("expired carts are ignored on read and pruned", async () => {
    let now = T0;
    const service = makeService(() => now);
    await service.addItem(GUEST, { productId: "p1", storeId: "s1", quantity: 1 });
    await service.addItem(CUSTOMER, { productId: "p1", storeId: "s1", quantity: 1 });

    now = new Date(T0.getTime() + 61_000); // past the 60s TTL
    assert.equal(await service.getCart(GUEST), null);
    // Customer cart still stored until pruned; prune removes exactly it.
    assert.equal(await service.pruneExpiredCarts(), 1);
    assert.equal(await service.getCart(CUSTOMER), null);
  });

  test("mutation refreshes the expiry (sliding TTL)", async () => {
    let now = T0;
    const service = makeService(() => now);
    await service.addItem(GUEST, { productId: "p1", storeId: "s1", quantity: 1 });
    now = new Date(T0.getTime() + 50_000);
    await service.addItem(GUEST, { productId: "p2", storeId: "s1", quantity: 1 });
    now = new Date(T0.getTime() + 100_000); // >60s after creation, <60s after mutation
    const cart = await service.getCart(GUEST);
    assert.equal(cart?.items.length, 2);
  });

  test("getCartView groups by store and carries no prices", async () => {
    const service = makeService();
    await service.addItem(CUSTOMER, { productId: "p1", storeId: "s1", quantity: 2 });
    await service.addItem(CUSTOMER, { productId: "p2", storeId: "s2", quantity: 1 });
    const view = await service.getCartView(CUSTOMER);
    assert.equal(view.stores.length, 2);
    assert.equal(view.itemCount, 2);
    assert.equal(view.totalQuantity, 3);
    assert.equal(JSON.stringify(view).includes("price"), false);
  });
});

describe("cart ownership (RBAC)", () => {
  test("owner can read/update own cart; others are forbidden", () => {
    assertCartAccess({ kind: "customer", customerId: "customer-1" }, CUSTOMER, "cart:update");
    assertCartAccess({ kind: "guest", guestToken: "guest-token-1" }, GUEST, "cart:read");
    assert.throws(
      () => assertCartAccess({ kind: "customer", customerId: "someone-else" }, CUSTOMER, "cart:read"),
      ForbiddenError,
    );
    assert.throws(
      () => assertCartAccess({ kind: "guest", guestToken: "other-token" }, GUEST, "cart:update"),
      ForbiddenError,
    );
    // A guest actor can never touch a customer cart, and vice versa.
    assert.throws(
      () => assertCartAccess({ kind: "guest", guestToken: "guest-token-1" }, CUSTOMER, "cart:read"),
      ForbiddenError,
    );
  });

  test("only a customer actor may merge", () => {
    assertCartAccess({ kind: "customer", customerId: "customer-1" }, CUSTOMER, "cart:merge");
    assert.throws(
      () => assertCartAccess({ kind: "guest", guestToken: "guest-token-1" }, GUEST, "cart:merge"),
      ForbiddenError,
    );
  });
});
