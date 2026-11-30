import { describe, expect, it } from "vitest";
import { createDatabase } from "./client.js";

describe("database client", () => {
  it("applies bounded connection, query, and statement deadlines", async () => {
    const database = createDatabase("postgresql://user:password@localhost/flowledger", {
      connectionTimeoutMs: 111,
      queryTimeoutMs: 222,
      statementTimeoutMs: 333,
    });

    expect(database.pool.options.connectionTimeoutMillis).toBe(111);
    expect(database.pool.options.query_timeout).toBe(222);
    expect(database.pool.options.statement_timeout).toBe(333);

    await database.close();
  });
});
