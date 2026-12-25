import path from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  CartError,
  groupItemsByStore,
  type Cart,
  type CartItem,
  type CartOwner,
} from "../domain/cart.js";
import { assertCartAccess, ForbiddenError, type CartActor } from "../rbac/permissions.js";
import type { CartService } from "../service/cart-service.js";

// Real gRPC server for platform.v1.CartService (contracts/cart.proto,
// vendored from master). Caller identity arrives as gRPC metadata set by
// the gateway / calling service:
//   x-user-id      signed-in customer id (absent for guests)
//   x-permissions  comma-separated permission names
//   x-store-ids    comma-separated store ids the caller belongs to
//   x-roles        comma-separated role names
//   x-store-id     (AddItem only) store that owns the product, resolved
//                  server-side by the gateway from product-service; the
//                  proto deliberately carries no store/price from clients.
// Ownership is re-checked here (defense in depth): a customer cart is only
// accessible when x-user-id matches the cart owner; a guest cart is bound
// to possession of its guest token.

const PROTO_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../contracts/cart.proto",
);

export function loadCartProto(): grpc.GrpcObject {
  const definition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  return grpc.loadPackageDefinition(definition);
}

export interface CallerContext {
  userId: string | null;
  permissions: ReadonlySet<string>;
  storeIds: readonly string[];
  roles: ReadonlySet<string>;
  metadata: grpc.Metadata;
}

function metadataList(metadata: grpc.Metadata, key: string): string[] {
  const values = metadata.get(key);
  const first = values[0];
  if (typeof first !== "string") return [];
  return first
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

export function parseCaller(metadata: grpc.Metadata): CallerContext {
  const userIds = metadataList(metadata, "x-user-id");
  return {
    userId: userIds[0] ?? null,
    permissions: new Set(metadataList(metadata, "x-permissions")),
    storeIds: metadataList(metadata, "x-store-ids"),
    roles: new Set(metadataList(metadata, "x-roles")),
    metadata,
  };
}

/** Error carrying a gRPC status code, thrown by handlers. */
export class GrpcStatusError extends Error {
  constructor(
    readonly code: grpc.status,
    message: string,
  ) {
    super(message);
    this.name = "GrpcStatusError";
  }
}

export function invalidArgument(message: string): GrpcStatusError {
  return new GrpcStatusError(grpc.status.INVALID_ARGUMENT, message);
}

/** Map domain errors to gRPC status codes; unknown errors stay opaque. */
export function mapError(err: unknown): GrpcStatusError {
  if (err instanceof GrpcStatusError) return err;
  if (err instanceof ForbiddenError) {
    return new GrpcStatusError(grpc.status.PERMISSION_DENIED, err.message);
  }
  if (err instanceof CartError) {
    switch (err.code) {
      case "ITEM_NOT_FOUND":
        return new GrpcStatusError(grpc.status.NOT_FOUND, err.message);
      case "INVALID_QUANTITY":
      case "INVALID_OWNER":
      case "STORE_MISMATCH":
        return new GrpcStatusError(grpc.status.INVALID_ARGUMENT, err.message);
    }
  }
  console.error("cart-service gRPC handler failed", err);
  return new GrpcStatusError(grpc.status.INTERNAL, "Internal error");
}

type Handler<Req, Res> = (request: Req, caller: CallerContext) => Promise<Res>;

function wrap<Req, Res>(handler: Handler<Req, Res>): grpc.handleUnaryCall<Req, Res> {
  return (call, callback) => {
    handler(call.request, parseCaller(call.metadata)).then(
      (response) => callback(null, response),
      (err: unknown) => {
        const mapped = mapError(err);
        callback({ code: mapped.code, message: mapped.message });
      },
    );
  };
}

// --- Proto <-> domain mapping ---

interface ProtoCartOwner {
  userId?: string;
  guestToken?: string;
  owner?: string; // oneof discriminator from proto-loader (oneofs: true)
}

function ownerFromProto(owner: ProtoCartOwner | undefined): CartOwner {
  const userId = owner?.userId?.trim();
  const guestToken = owner?.guestToken?.trim();
  if (userId && guestToken) {
    throw invalidArgument("owner must set exactly one of user_id / guest_token");
  }
  if (userId) return { kind: "customer", customerId: userId };
  if (guestToken) return { kind: "guest", guestToken };
  throw invalidArgument("owner must set exactly one of user_id / guest_token");
}

/**
 * Cart items have no surrogate id in the domain (a line is identified by
 * product+variant), so item_id is an opaque encoding of that pair.
 */
export function encodeItemId(productId: string, variantId: string | null): string {
  return Buffer.from(JSON.stringify([productId, variantId]), "utf8").toString("base64url");
}

export function decodeItemId(itemId: string): { productId: string; variantId: string | null } {
  try {
    const parsed = JSON.parse(Buffer.from(itemId, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      (parsed[1] === null || typeof parsed[1] === "string")
    ) {
      return { productId: parsed[0], variantId: parsed[1] };
    }
  } catch {
    // fall through to validation error
  }
  throw invalidArgument("item_id is not a valid cart item id");
}

const unixSeconds = (date: Date): string => String(Math.floor(date.getTime() / 1000));

function itemToProto(item: CartItem): Record<string, unknown> {
  return {
    itemId: encodeItemId(item.productId, item.variantId),
    productId: item.productId,
    variantId: item.variantId ?? "",
    storeId: item.storeId,
    quantity: item.quantity,
    addedAt: unixSeconds(item.addedAt),
    updatedAt: unixSeconds(item.updatedAt),
  };
}

function cartToProto(cart: Cart): Record<string, unknown> {
  return {
    cartId: cart.id,
    userId: cart.owner.kind === "customer" ? cart.owner.customerId : "",
    isGuest: cart.owner.kind === "guest",
    groups: groupItemsByStore(cart).map((group) => ({
      storeId: group.storeId,
      items: group.items.map(itemToProto),
    })),
    itemCount: cart.items.reduce((sum, i) => sum + i.quantity, 0),
    expiresAt: unixSeconds(cart.expiresAt),
    createdAt: unixSeconds(cart.createdAt),
    updatedAt: unixSeconds(cart.updatedAt),
  };
}

// --- Authorization ---

const READ_PERMISSIONS = ["cart:read"];
const WRITE_PERMISSIONS = ["cart:update", "cart:write"];
const MERGE_PERMISSIONS = ["cart:merge", "cart:update", "cart:write"];

function assertPermission(caller: CallerContext, allowed: readonly string[]): void {
  // When the gateway sends a permission set it must contain a cart
  // permission for the operation. Guests carry no permission set; their
  // guest token is the credential (checked as ownership below).
  if (caller.permissions.size === 0) return;
  if (!allowed.some((p) => caller.permissions.has(p))) {
    throw new ForbiddenError(`Missing permission: one of ${allowed.join(", ")}`);
  }
}

function authorizeOwner(
  caller: CallerContext,
  owner: CartOwner,
  permission: "cart:read" | "cart:update",
): void {
  assertPermission(caller, permission === "cart:read" ? READ_PERMISSIONS : WRITE_PERMISSIONS);
  const actor: CartActor =
    owner.kind === "guest"
      ? { kind: "guest", guestToken: owner.guestToken }
      : { kind: "customer", customerId: caller.userId ?? "" };
  // For customers this fails unless x-user-id IS the owner; for guests the
  // token in the request is the credential, so actor == owner by design.
  assertCartAccess(actor, owner, permission);
}

export interface CartGrpcOptions {
  /**
   * Resolve the store that owns a product (product-service lookup). When
   * not provided, AddItem falls back to the x-store-id metadata set by the
   * gateway, then to the store of an existing cart line for the product.
   */
  resolveStoreId?: (productId: string, variantId: string | null) => Promise<string | null>;
}

export function createCartGrpcServer(
  service: CartService,
  options: CartGrpcOptions = {},
): grpc.Server {
  const proto = loadCartProto() as unknown as {
    platform: { v1: { CartService: grpc.ServiceClientConstructor } };
  };
  const server = new grpc.Server();

  const resolveStoreId = async (
    caller: CallerContext,
    owner: CartOwner,
    productId: string,
    variantId: string | null,
  ): Promise<string> => {
    if (options.resolveStoreId) {
      const resolved = await options.resolveStoreId(productId, variantId);
      if (resolved) return resolved;
    }
    const fromMetadata = metadataList(caller.metadata, "x-store-id")[0];
    if (fromMetadata) return fromMetadata;
    const existing = await service.getCart(owner);
    const line = existing?.items.find(
      (i) => i.productId === productId && i.variantId === variantId,
    );
    if (line) return line.storeId;
    throw invalidArgument(
      "Could not resolve the store for this product; gateway must send x-store-id metadata",
    );
  };

  const implementation: grpc.UntypedServiceImplementation = {
    getCart: wrap(async (req: { owner?: ProtoCartOwner }, caller) => {
      const owner = ownerFromProto(req.owner);
      authorizeOwner(caller, owner, "cart:read");
      return cartToProto(await service.getOrCreateCart(owner));
    }),

    addItem: wrap(
      async (
        req: { owner?: ProtoCartOwner; productId?: string; variantId?: string; quantity?: number },
        caller,
      ) => {
        const owner = ownerFromProto(req.owner);
        authorizeOwner(caller, owner, "cart:update");
        const productId = req.productId?.trim();
        if (!productId) throw invalidArgument("product_id is required");
        const variantId = req.variantId?.trim() ? req.variantId.trim() : null;
        const storeId = await resolveStoreId(caller, owner, productId, variantId);
        const { cart } = await service.addItem(owner, {
          productId,
          variantId,
          storeId,
          quantity: req.quantity ?? 0,
        });
        return cartToProto(cart);
      },
    ),

    updateItemQuantity: wrap(
      async (
        req: { owner?: ProtoCartOwner; itemId?: string; quantity?: number },
        caller,
      ) => {
        const owner = ownerFromProto(req.owner);
        authorizeOwner(caller, owner, "cart:update");
        const { productId, variantId } = decodeItemId(req.itemId ?? "");
        const quantity = req.quantity ?? 0;
        // Proto contract: quantity 0 removes the item.
        const cart =
          quantity === 0
            ? await service.removeItem(owner, productId, variantId)
            : await service.updateItemQuantity(owner, productId, variantId, quantity);
        return cartToProto(cart);
      },
    ),

    removeItem: wrap(async (req: { owner?: ProtoCartOwner; itemId?: string }, caller) => {
      const owner = ownerFromProto(req.owner);
      authorizeOwner(caller, owner, "cart:update");
      const { productId, variantId } = decodeItemId(req.itemId ?? "");
      return cartToProto(await service.removeItem(owner, productId, variantId));
    }),

    clearCart: wrap(async (req: { owner?: ProtoCartOwner }, caller) => {
      const owner = ownerFromProto(req.owner);
      authorizeOwner(caller, owner, "cart:update");
      return cartToProto(await service.clearCart(owner));
    }),

    mergeGuestCart: wrap(
      async (req: { userId?: string; guestToken?: string }, caller) => {
        const userId = req.userId?.trim();
        const guestToken = req.guestToken?.trim();
        if (!userId) throw invalidArgument("user_id is required");
        if (!guestToken) throw invalidArgument("guest_token is required");
        assertPermission(caller, MERGE_PERMISSIONS);
        // Merging writes into the customer's cart: the caller must BE that
        // customer (x-user-id from the verified JWT), never just name one.
        assertCartAccess(
          { kind: "customer", customerId: caller.userId ?? "" },
          { kind: "customer", customerId: userId },
          "cart:merge",
        );
        const { cart } = await service.mergeGuestCart(guestToken, userId);
        return cartToProto(cart);
      },
    ),
  };

  server.addService(proto.platform.v1.CartService.service, implementation);
  return server;
}

export interface RunningGrpcServer {
  server: grpc.Server;
  /** Actual bound port (useful when started with port 0 in tests). */
  port: number;
  close(): Promise<void>;
}

export function startCartGrpcServer(
  service: CartService,
  port: number,
  options: CartGrpcOptions = {},
): Promise<RunningGrpcServer> {
  const server = createCartGrpcServer(service, options);
  return new Promise((resolve, reject) => {
    server.bindAsync(
      `0.0.0.0:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({
          server,
          port: boundPort,
          close: () =>
            new Promise<void>((done) => {
              server.tryShutdown(() => done());
            }),
        });
      },
    );
  });
}

/** Client constructor for tests / smoke checks against a running server. */
export function createCartClient(address: string): grpc.Client & Record<string, Function> {
  const proto = loadCartProto() as unknown as {
    platform: { v1: { CartService: grpc.ServiceClientConstructor } };
  };
  return new proto.platform.v1.CartService(
    address,
    grpc.credentials.createInsecure(),
  ) as grpc.Client & Record<string, Function>;
}
