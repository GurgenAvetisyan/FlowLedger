import "dotenv/config";
import { z } from "zod";
import { parseEnv } from "./config.js";
import { createDatabase } from "./db/client.js";
import { ProviderReconciliationService } from "./modules/payment-providers/reconciliation-service.js";
import { ProviderWebhookService } from "./modules/payment-providers/webhook-service.js";
import { createProviderRegistry } from "./startup.js";

async function main(): Promise<void> {
  const checkoutSessionId = z.string().uuid().parse(process.argv[2]);
  const config = parseEnv(process.env);
  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  try {
    const { registry, stripe } = createProviderRegistry(config, database.db);
    if (!stripe) {
      throw new Error("Stripe test credentials are not configured");
    }
    const webhooks = new ProviderWebhookService(database.db, registry);
    const reconciliation = new ProviderReconciliationService(database.db, registry, webhooks);
    const result = await reconciliation.reconcileDetailed(checkoutSessionId);
    process.stdout.write(
      `Stripe checkout reconciliation status: ${result.status} (outcome=${result.outcome})\n`,
    );
  } finally {
    await database.close();
  }
}

void main().catch(() => {
  process.stderr.write("Stripe checkout reconciliation failed\n");
  process.exitCode = 1;
});
