import { eq } from "drizzle-orm";
import { parseEnv } from "./config.js";
import { createDatabase } from "./db/client.js";
import { users } from "./db/schema.js";
import { DrizzleOperationsRepository } from "./modules/operations-agent/repository.js";

function parseArgs(argv: string[]) {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  const [command, ...rest] = normalized;
  let email: string | undefined;
  let note: string | undefined;
  let actor = "cli_bootstrap";

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--email" && rest[i + 1]) {
      email = rest[i + 1]?.trim().toLowerCase();
      i += 1;
    } else if (arg === "--note" && rest[i + 1]) {
      note = rest[i + 1]?.trim();
      i += 1;
    } else if (arg === "--actor" && rest[i + 1]) {
      actor = rest[i + 1]?.trim() || "cli_bootstrap";
      i += 1;
    } else if (arg === "--role" && rest[i + 1]) {
      const requestedRole = rest[i + 1]?.trim().toLowerCase();
      if (requestedRole !== "operator") {
        throw new Error(`Unsupported operator role: ${requestedRole}`);
      }
      i += 1;
    }
  }
  return { command, email, note, actor };
}

async function main(): Promise<void> {
  const { command, email, note, actor } = parseArgs(process.argv.slice(2));
  if (!command || !["grant", "revoke", "list"].includes(command)) {
    process.stderr.write(
      "Usage: pnpm --filter @flowledger/api ops:operator -- <grant|revoke|list> [--email user@example.com] [--note reason]\n",
    );
    process.exitCode = 1;
    return;
  }

  const config = parseEnv(process.env);
  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });

  try {
    const repo = new DrizzleOperationsRepository(database.db);

    if (command === "list") {
      const operators = await repo.listOperators();
      process.stdout.write(`${JSON.stringify({ operators }, null, 2)}\n`);
      return;
    }

    if (!email) {
      process.stderr.write("--email is required for grant/revoke\n");
      process.exitCode = 1;
      return;
    }

    const [user] = await database.db
      .select({ id: users.id, email: users.email, status: users.status })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    if (!user) {
      process.stderr.write(`User not found for email: ${email}\n`);
      process.exitCode = 1;
      return;
    }

    if (command === "grant") {
      if (user.status !== "active") {
        process.stderr.write(`Cannot grant platform operator role to ${user.status} user\n`);
        process.exitCode = 1;
        return;
      }
      await repo.grantOperator(user.id, actor, note ?? "Provisioned via local operator CLI");
      process.stdout.write(
        `${JSON.stringify({ action: "granted", userId: user.id, email: user.email, role: "operator" })}\n`,
      );
      return;
    }

    if (command === "revoke") {
      const revoked = await repo.revokeOperator(
        user.id,
        actor,
        note ?? "Revoked via local operator CLI",
      );
      process.stdout.write(
        `${JSON.stringify({ action: revoked ? "revoked" : "already_inactive", userId: user.id, email: user.email })}\n`,
      );
    }
  } finally {
    await database.close();
  }
}

void main();
