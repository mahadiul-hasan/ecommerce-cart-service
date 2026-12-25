import type { CartOwner } from "../domain/cart.js";

// Cart authorization. Permissions are "resource:action" strings.
// A cart is private to its owner: a customer may only touch their own
// cart, a guest only the cart bound to their guest token/session id.
// The gateway verifies the JWT / guest token and passes the actor here;
// this service re-checks ownership locally (defense in depth). Sellers
// and platform admins have NO cart permissions - carts are never a
// seller-visible resource.

export type CartPermission = "cart:read" | "cart:update" | "cart:merge";

/** Who is calling, as verified by the gateway. */
export type CartActor =
  | { kind: "guest"; guestToken: string }
  | { kind: "customer"; customerId: string };

export class ForbiddenError extends Error {
  readonly code = "FORBIDDEN";
  constructor(message = "Forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/**
 * Ownership check for every cart operation: the actor must BE the cart
 * owner. `cart:merge` additionally requires a customer actor (a guest
 * cart is merged INTO the customer's cart at login, never the reverse).
 */
export function assertCartAccess(
  actor: CartActor,
  owner: CartOwner,
  permission: CartPermission,
): void {
  if (permission === "cart:merge" && actor.kind !== "customer") {
    throw new ForbiddenError("Only a logged-in customer can merge a guest cart");
  }
  const sameOwner =
    (actor.kind === "guest" &&
      owner.kind === "guest" &&
      actor.guestToken === owner.guestToken) ||
    (actor.kind === "customer" &&
      owner.kind === "customer" &&
      actor.customerId === owner.customerId);
  if (!sameOwner) {
    throw new ForbiddenError("Actor does not own this cart");
  }
}
