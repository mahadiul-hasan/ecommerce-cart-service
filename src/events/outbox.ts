import type pg from "pg";

// Transactional outbox: domain events are written in the SAME database
// transaction as the state change, then a relay (Phase 1: polling worker,
// later Kafka/RabbitMQ publisher) forwards unpublished rows to the broker.
// This guarantees "state changed" and "event emitted" can never diverge.
// Only the Postgres repository can write the outbox; in Redis/in-memory
// mode events are not persisted (cart events are informational, and the
// Postgres mode is the production default when DATABASE_URL is set).
export interface DomainEvent<TPayload = Record<string, unknown>> {
  /** e.g. "cart.merged" */
  type: string;
  aggregateId: string;
  payload: TPayload;
  occurredAt?: Date;
}

export async function publishEvent(
  client: pg.PoolClient,
  event: DomainEvent,
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events (event_type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [
      event.type,
      event.aggregateId,
      JSON.stringify(event.payload),
      event.occurredAt ?? new Date(),
    ],
  );
}

/** Fetch the next batch for the relay; marks nothing - relay acks by id. */
export async function fetchUnpublished(
  pool: pg.Pool,
  limit = 100,
): Promise<Array<{ id: string; eventType: string; aggregateId: string; payload: unknown; occurredAt: Date }>> {
  const { rows } = await pool.query(
    `SELECT id, event_type, aggregate_id, payload, occurred_at
       FROM outbox_events
      WHERE published_at IS NULL
      ORDER BY occurred_at ASC
      LIMIT $1`,
    [Math.min(limit, 500)],
  );
  return rows.map((r) => ({
    id: r.id as string,
    eventType: r.event_type as string,
    aggregateId: r.aggregate_id as string,
    payload: r.payload,
    occurredAt: r.occurred_at as Date,
  }));
}

export async function markPublished(pool: pg.Pool, id: string): Promise<void> {
  await pool.query(
    `UPDATE outbox_events SET published_at = now() WHERE id = $1`,
    [id],
  );
}
