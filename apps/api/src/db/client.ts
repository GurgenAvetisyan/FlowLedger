import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export interface DatabaseTimeouts {
  connectionTimeoutMs: number;
  queryTimeoutMs: number;
  statementTimeoutMs: number;
}

export function createDatabase(databaseUrl: string, timeouts: DatabaseTimeouts) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: timeouts.connectionTimeoutMs,
    query_timeout: timeouts.queryTimeoutMs,
    statement_timeout: timeouts.statementTimeoutMs,
  });
  const db = drizzle(pool, { schema });

  return {
    db,
    pool,
    check: async () => {
      await pool.query("select 1");
    },
    close: async () => {
      await pool.end();
    },
  };
}

export type Database = ReturnType<typeof createDatabase>;
