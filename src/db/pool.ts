import pg from "pg";

// One pool per service process. This service owns its database exclusively:
// no other service may query these tables directly (database-per-service).
// All queries MUST use parameterized placeholders ($1, $2, ...) - string
// interpolation of values into SQL is forbidden (SQL injection prevention).
export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 10 });
}

export type Db = Pick<pg.Pool, "query">;
