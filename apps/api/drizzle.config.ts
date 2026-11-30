import { defineConfig } from "drizzle-kit";

function requireDatabaseUrl(value: string | undefined): string {
  if (!value) throw new Error("DATABASE_URL is required");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL URL");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres: or postgresql:");
  }
  return value;
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: requireDatabaseUrl(process.env.DATABASE_URL),
  },
});
