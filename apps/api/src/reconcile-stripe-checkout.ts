import "dotenv/config";
import { z } from "zod";
import { parseEnv } from "./config.js";
import { createDatabase } from "./db/client.js";
import { ProviderReconciliationService } from "./modules/payment-providers/reconciliation-service.js";
import { StripeCheckoutProvider } from "./modules/payment-providers/stripe/provider.js";
import { ProviderWebhookService } from "./modules/payment-providers/webhook-service.js";

async function main(): Promise<void> {
  const checkoutSessionId = z.string().uuid().parse(process.argv[2]);
  const config = parseEnv(process.env);
  if (config.PAYMENT_PROVIDER !== "stripe")
    throw new Error("Stripe is not the active payment provider");
  const database = createDatabase(config.DATABASE_URL, {
    connectionTimeoutMs: config.DB_CONNECTION_TIMEOUT_MS,
    queryTimeoutMs: config.DB_QUERY_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  try {
    const provider = new StripeCheckoutProvider({
      secretKey: config.STRIPE_SECRET_KEY!,
      webhookSecret: config.STRIPE_WEBHOOK_SECRET!,
      publicAppUrl: config.PUBLIC_APP_URL!,
      timeoutMs: config.STRIPE_REQUEST_TIMEOUT_MS,
      maxNetworkRetries: config.STRIPE_NETWORK_RETRIES,
      webhookToleranceSeconds: config.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
      accountId: config.STRIPE_ACCOUNT_ID,
    });
    const webhooks = new ProviderWebhookService(database.db, provider);
    const reconciliation = new ProviderReconciliationService(database.db, provider, webhooks);
    const status = await reconciliation.reconcile(checkoutSessionId);
    process.stdout.write(`Stripe checkout reconciliation status: ${status}\n`);
  } finally {
    await database.close();
  }
}

void main().catch(() => {
  process.stderr.write("Stripe checkout reconciliation failed\n");
  process.exitCode = 1;
});
