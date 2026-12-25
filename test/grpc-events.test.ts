import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as grpc from "@grpc/grpc-js";
import { InMemoryCartStore } from "../src/repository/cart-store.js";
import { CartService } from "../src/service/cart-service.js";
import {
  createCartClient,
  startCartGrpcServer,
  type RunningGrpcServer,
} from "../src/grpc/server.js";
import {
  EVENTS_EXCHANGE,
  FakeEventTransport,
  NoopEventPublisher,
  OutboxRelay,
  createEventPublisher,
} from "../src/events/publisher.js";

// In-process gRPC server on an ephemeral port + real client.

type Client = ReturnType<typeof createCartClient>;

function call(
  client: Client,
  method: string,
  request: Record<string, unknown>,
  metadata: Record<string, string> = {},
): Promise<any> {
  const md = new grpc.Metadata();
  for (const [key, value] of Object.entries(metadata)) md.set(key, value);
  return new Promise((resolve, reject) => {
    client[method]!(request, md, (err: grpc.ServiceError | null, res: unknown) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

async function expectGrpcError(
  promise: Promise<unknown>,
  code: grpc.status,
): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.equal((err as grpc.ServiceError).code, code);
    return true;
  });
}

describe("cart gRPC server", () => {
  let running: RunningGrpcServer;
  let client: Client;
  const transport = new FakeEventTransport();

  before(async () => {
    const publisher = createEventPublisher({ producer: "cart-service", rabbitmqUrl: null, transport });
    const store = new InMemoryCartStore((event) => {
      void publisher.publishDomainEvent(event);
    });
    const service = new CartService(store, { maxQuantityPerItem: 99, ttlMs: 60_000 });
    running = await startCartGrpcServer(service, 0);
    client = createCartClient(`127.0.0.1:${running.port}`);
  });

  after(async () => {
    client.close();
    await running.close();
  });

  test("guest cart: add / get / update / remove / clear round-trip", async () => {
    const owner = { guestToken: "guest-1" };
    const added = await call(
      client,
      "addItem",
      { owner, productId: "prod-1", variantId: "", quantity: 2 },
      { "x-store-id": "store-1" },
    );
    assert.equal(added.isGuest, true);
    assert.equal(added.itemCount, 2);
    assert.equal(added.groups.length, 1);
    assert.equal(added.groups[0].storeId, "store-1");
    const itemId = added.groups[0].items[0].itemId;
    assert.ok(itemId.length > 0);
    // No price anywhere in the response.
    assert.equal(JSON.stringify(added).includes("price"), false);

    const updated = await call(client, "updateItemQuantity", { owner, itemId, quantity: 5 });
    assert.equal(updated.itemCount, 5);

    // Quantity 0 removes the item (proto contract).
    const removed = await call(client, "updateItemQuantity", { owner, itemId, quantity: 0 });
    assert.equal(removed.itemCount, 0);

    await call(
      client,
      "addItem",
      { owner, productId: "prod-2", variantId: "var-1", quantity: 1 },
      { "x-store-id": "store-2" },
    );
    const cleared = await call(client, "clearCart", { owner });
    assert.equal(cleared.itemCount, 0);

    const fetched = await call(client, "getCart", { owner });
    assert.equal(fetched.cartId, cleared.cartId);
  });

  test("customer cart requires matching x-user-id; others are denied", async () => {
    const owner = { userId: "user-1" };
    const ok = await call(
      client,
      "addItem",
      { owner, productId: "prod-1", quantity: 1 },
      { "x-user-id": "user-1", "x-permissions": "cart:read,cart:update", "x-store-id": "store-1" },
    );
    assert.equal(ok.userId, "user-1");

    await expectGrpcError(
      call(client, "getCart", { owner }, { "x-user-id": "user-2" }),
      grpc.status.PERMISSION_DENIED,
    );
    await expectGrpcError(call(client, "getCart", { owner }), grpc.status.PERMISSION_DENIED);
    // Permission set without a cart permission is denied too.
    await expectGrpcError(
      call(
        client,
        "getCart",
        { owner },
        { "x-user-id": "user-1", "x-permissions": "product:read" },
      ),
      grpc.status.PERMISSION_DENIED,
    );
  });

  test("mergeGuestCart folds guest into customer and publishes cart.merged", async () => {
    await call(
      client,
      "addItem",
      { owner: { guestToken: "guest-merge" }, productId: "prod-9", quantity: 3 },
      { "x-store-id": "store-1" },
    );
    const merged = await call(
      client,
      "mergeGuestCart",
      { userId: "user-9", guestToken: "guest-merge" },
      { "x-user-id": "user-9", "x-permissions": "cart:merge" },
    );
    assert.equal(merged.itemCount, 3);
    assert.equal(merged.isGuest, false);

    // Idempotent: merging the same (now deleted) guest token is a no-op.
    const again = await call(
      client,
      "mergeGuestCart",
      { userId: "user-9", guestToken: "guest-merge" },
      { "x-user-id": "user-9" },
    );
    assert.equal(again.itemCount, 3);

    // Merging into someone else's cart is denied.
    await expectGrpcError(
      call(
        client,
        "mergeGuestCart",
        { userId: "user-9", guestToken: "guest-merge" },
        { "x-user-id": "attacker" },
      ),
      grpc.status.PERMISSION_DENIED,
    );

    const mergedEvents = transport.published.filter((m) => m.routingKey === "cart.merged");
    assert.equal(mergedEvents.length, 1);
    assert.equal(mergedEvents[0]!.exchange, EVENTS_EXCHANGE);
    assert.equal(mergedEvents[0]!.envelope.producer, "cart-service");
    assert.equal(mergedEvents[0]!.envelope.version, 1);
    assert.equal(mergedEvents[0]!.options.persistent, true);
  });

  test("validation and not-found error mapping", async () => {
    const owner = { guestToken: "guest-err" };
    // No x-store-id and product not in cart: store cannot be resolved.
    await expectGrpcError(
      call(client, "addItem", { owner, productId: "prod-x", quantity: 1 }),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcError(
      call(
        client,
        "addItem",
        { owner, productId: "prod-x", quantity: 0 },
        { "x-store-id": "store-1" },
      ),
      grpc.status.INVALID_ARGUMENT,
    );
    await expectGrpcError(call(client, "getCart", { owner: {} }), grpc.status.INVALID_ARGUMENT);
    const added = await call(
      client,
      "addItem",
      { owner, productId: "prod-x", quantity: 1 },
      { "x-store-id": "store-1" },
    );
    const itemId = added.groups[0].items[0].itemId;
    await call(client, "removeItem", { owner, itemId });
    await expectGrpcError(
      call(client, "removeItem", { owner, itemId }),
      grpc.status.NOT_FOUND,
    );
  });
});

describe("cart event publisher", () => {
  test("fake transport receives schema-shaped envelope on platform.events", async () => {
    const transport = new FakeEventTransport();
    const publisher = createEventPublisher({
      producer: "cart-service",
      rabbitmqUrl: null,
      transport,
    });
    const envelope = await publisher.publish("cart.merged", {
      cartId: "c1",
      customerId: "u1",
      mergedItemCount: 2,
      cappedItems: [],
    });
    assert.equal(transport.published.length, 1);
    const msg = transport.published[0]!;
    assert.equal(msg.exchange, "platform.events");
    assert.equal(msg.routingKey, "cart.merged");
    assert.equal(msg.options.persistent, true);
    assert.equal(msg.options.messageId, envelope.eventId);
    assert.match(envelope.eventId, /^[0-9a-f-]{36}$/);
    assert.ok(!Number.isNaN(Date.parse(envelope.occurredAt)));
  });

  test("no RABBITMQ_URL -> no-op logger publisher that never throws", async () => {
    const lines: string[] = [];
    const publisher = createEventPublisher({
      producer: "cart-service",
      rabbitmqUrl: null,
      logger: { log: (msg: string) => lines.push(msg) },
    });
    assert.ok(publisher instanceof NoopEventPublisher);
    await publisher.publish("cart.merged", { cartId: "c1" });
    assert.equal(lines.length, 1);
    await publisher.close();
  });

  test("outbox relay publishes rows with stable eventId and marks them", async () => {
    const transport = new FakeEventTransport();
    const publisher = createEventPublisher({
      producer: "cart-service",
      rabbitmqUrl: null,
      transport,
    });
    const marked: string[] = [];
    const occurredAt = new Date("2026-12-25T00:00:00.000Z");
    const fakePool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("SELECT")) {
          return {
            rows: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                event_type: "cart.merged",
                aggregate_id: "c1",
                payload: { cartId: "c1", customerId: "u1" },
                occurred_at: occurredAt,
              },
            ],
          };
        }
        marked.push(String(params?.[0]));
        return { rows: [] };
      },
    };
    const relay = new OutboxRelay(fakePool as never, publisher, 2000);
    assert.equal(await relay.pollOnce(), 1);
    assert.equal(transport.published[0]!.envelope.eventId, "11111111-1111-4111-8111-111111111111");
    assert.equal(transport.published[0]!.envelope.occurredAt, occurredAt.toISOString());
    assert.deepEqual(marked, ["11111111-1111-4111-8111-111111111111"]);
  });
});
