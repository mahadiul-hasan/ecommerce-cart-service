import { randomUUID } from "node:crypto";
import amqp from "amqplib";
import type pg from "pg";
import { fetchUnpublished, markPublished, type DomainEvent } from "./outbox.js";

// Event publishing to RabbitMQ (topic exchange "platform.events", routing
// key = event type). Envelope matches master/contracts/events/*.json:
// { eventId, eventType, occurredAt, version, producer, payload }.
//
// Delivery paths:
//  - Postgres mode: domain events are written to the transactional outbox
//    in the same transaction as the state change; OutboxRelay polls the
//    outbox and publishes, using the outbox row id as eventId so retries
//    keep a stable id for consumer-side dedupe.
//  - In-memory/Redis mode: the store invokes an onEvent callback and the
//    service publishes directly through the same EventPublisher interface.
//  - RABBITMQ_URL unset: a no-op logger publisher; the service still boots
//    and serves gRPC/health (events are dropped, loudly logged).

export const EVENTS_EXCHANGE = "platform.events";

export interface EventEnvelope {
  eventId: string;
  eventType: string;
  occurredAt: string; // ISO 8601 date-time
  version: 1;
  producer: string;
  payload: Record<string, unknown>;
}

export interface PublishOptions {
  persistent: boolean;
  contentType: string;
  messageId: string;
  timestamp: number; // unix seconds
}

/** Minimal transport seam so tests can use a fake instead of a broker. */
export interface EventTransport {
  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: PublishOptions,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface PublishedMessage {
  exchange: string;
  routingKey: string;
  envelope: EventEnvelope;
  options: PublishOptions;
}

/** In-memory transport for tests; records every published message. */
export class FakeEventTransport implements EventTransport {
  readonly published: PublishedMessage[] = [];
  closed = false;

  async publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: PublishOptions,
  ): Promise<void> {
    this.published.push({
      exchange,
      routingKey,
      envelope: JSON.parse(content.toString("utf8")) as EventEnvelope,
      options,
    });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * Real RabbitMQ transport. Connects lazily on first publish (so boot never
 * blocks on the broker), asserts the durable topic exchange once, and uses
 * a confirm channel: publish() resolves only after the broker ack.
 */
export class AmqpEventTransport implements EventTransport {
  private connection: Awaited<ReturnType<typeof amqp.connect>> | null = null;
  private channel: amqp.ConfirmChannel | null = null;
  private connecting: Promise<amqp.ConfirmChannel> | null = null;

  constructor(private readonly url: string) {}

  private async ensureChannel(): Promise<amqp.ConfirmChannel> {
    if (this.channel) return this.channel;
    if (!this.connecting) {
      this.connecting = (async () => {
        const connection = await amqp.connect(this.url);
        connection.on("error", () => this.reset());
        connection.on("close", () => this.reset());
        const channel = await connection.createConfirmChannel();
        await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
        this.connection = connection;
        this.channel = channel;
        return channel;
      })().catch((err: unknown) => {
        this.connecting = null;
        throw err;
      });
    }
    return this.connecting;
  }

  private reset(): void {
    this.connection = null;
    this.channel = null;
    this.connecting = null;
  }

  async publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: PublishOptions,
  ): Promise<void> {
    const channel = await this.ensureChannel();
    const accepted = channel.publish(exchange, routingKey, content, {
      persistent: options.persistent,
      contentType: options.contentType,
      messageId: options.messageId,
      timestamp: options.timestamp,
    });
    if (!accepted) {
      // Channel write buffer full: wait for drain before confirming.
      await new Promise<void>((resolve) => channel.once("drain", resolve));
    }
    await channel.waitForConfirms();
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.reset();
    if (connection) await connection.close().catch(() => undefined);
  }
}

const RELEASE_REASONS = new Set(["expired", "order_cancelled", "manual", "payment_failed"]);

/**
 * Shape a domain payload to its master event schema. Schemas use
 * additionalProperties:false, so known event types are projected onto
 * exactly the schema fields (variantId omitted when empty); other types
 * pass through with null/undefined values stripped.
 */
export function normalizeEventPayload(
  eventType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const pick = (...keys: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const value = payload[key];
      if (value !== undefined && value !== null && value !== "") out[key] = value;
    }
    return out;
  };
  switch (eventType) {
    case "stock.reserved":
      return pick("reservationId", "orderId", "storeId", "productId", "variantId", "quantity", "expiresAt");
    case "stock.released": {
      const out = pick("reservationId", "orderId", "storeId", "productId", "variantId", "quantity");
      const reason = String(payload.reason ?? "manual");
      out.reason =
        reason === "reservation_expired"
          ? "expired"
          : RELEASE_REASONS.has(reason)
            ? reason
            : "manual";
      return out;
    }
    default: {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(payload)) {
        if (value !== undefined && value !== null) out[key] = value;
      }
      return out;
    }
  }
}

export function buildEnvelope(
  producer: string,
  eventType: string,
  payload: Record<string, unknown>,
  opts: { eventId?: string; occurredAt?: Date } = {},
): EventEnvelope {
  return {
    eventId: opts.eventId ?? randomUUID(),
    eventType,
    occurredAt: (opts.occurredAt ?? new Date()).toISOString(),
    version: 1,
    producer,
    payload: normalizeEventPayload(eventType, payload),
  };
}

export interface EventPublisher {
  publish(
    eventType: string,
    payload: Record<string, unknown>,
    opts?: { eventId?: string; occurredAt?: Date },
  ): Promise<EventEnvelope>;
  publishDomainEvent(event: DomainEvent): Promise<EventEnvelope>;
  close(): Promise<void>;
}

export class TransportEventPublisher implements EventPublisher {
  constructor(
    private readonly producer: string,
    private readonly transport: EventTransport,
  ) {}

  async publish(
    eventType: string,
    payload: Record<string, unknown>,
    opts: { eventId?: string; occurredAt?: Date } = {},
  ): Promise<EventEnvelope> {
    const envelope = buildEnvelope(this.producer, eventType, payload, opts);
    await this.transport.publish(
      EVENTS_EXCHANGE,
      eventType,
      Buffer.from(JSON.stringify(envelope), "utf8"),
      {
        persistent: true,
        contentType: "application/json",
        messageId: envelope.eventId,
        timestamp: Math.floor(Date.parse(envelope.occurredAt) / 1000),
      },
    );
    return envelope;
  }

  async publishDomainEvent(event: DomainEvent): Promise<EventEnvelope> {
    return this.publish(event.type, event.payload, { occurredAt: event.occurredAt });
  }

  async close(): Promise<void> {
    await this.transport.close();
  }
}

/** Used when RABBITMQ_URL is unset: logs and drops, never throws. */
export class NoopEventPublisher implements EventPublisher {
  constructor(
    private readonly producer: string,
    private readonly logger: Pick<Console, "log"> = console,
  ) {}

  async publish(
    eventType: string,
    payload: Record<string, unknown>,
    opts: { eventId?: string; occurredAt?: Date } = {},
  ): Promise<EventEnvelope> {
    const envelope = buildEnvelope(this.producer, eventType, payload, opts);
    this.logger.log(
      `[events] RABBITMQ_URL unset, dropping ${eventType} (${envelope.eventId})`,
    );
    return envelope;
  }

  async publishDomainEvent(event: DomainEvent): Promise<EventEnvelope> {
    return this.publish(event.type, event.payload, { occurredAt: event.occurredAt });
  }

  async close(): Promise<void> {
    // Nothing to close.
  }
}

export function createEventPublisher(opts: {
  producer: string;
  rabbitmqUrl: string | null;
  /** Test seam: inject a fake transport instead of connecting to a broker. */
  transport?: EventTransport;
  logger?: Pick<Console, "log">;
}): EventPublisher {
  if (opts.transport) return new TransportEventPublisher(opts.producer, opts.transport);
  if (!opts.rabbitmqUrl) return new NoopEventPublisher(opts.producer, opts.logger);
  return new TransportEventPublisher(opts.producer, new AmqpEventTransport(opts.rabbitmqUrl));
}

/**
 * Polls the transactional outbox (Postgres mode) and publishes unpublished
 * rows in occurred_at order, marking each published after broker confirm.
 * A failure stops the batch; the row stays unpublished and is retried on
 * the next poll with the same eventId (the outbox row id).
 */
export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly publisher: EventPublisher,
    private readonly pollMs: number = 2000,
    private readonly logger: Pick<Console, "error"> = console,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.pollOnce().catch((err: unknown) => {
        this.logger.error("outbox relay poll failed", err);
      });
    }, this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Publish one batch; returns how many events were published. */
  async pollOnce(limit = 100): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      const rows = await fetchUnpublished(this.pool, limit);
      let published = 0;
      for (const row of rows) {
        const payload =
          row.payload && typeof row.payload === "object"
            ? (row.payload as Record<string, unknown>)
            : { value: row.payload };
        await this.publisher.publish(row.eventType, payload, {
          eventId: row.id,
          occurredAt: row.occurredAt,
        });
        await markPublished(this.pool, row.id);
        published += 1;
      }
      return published;
    } finally {
      this.polling = false;
    }
  }
}
