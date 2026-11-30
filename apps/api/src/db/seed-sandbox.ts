import "dotenv/config";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";
import { merchants, paymentEvents, payments } from "./schema.js";

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "test"]).default("development"),
  DATABASE_URL: z.string().url(),
  SANDBOX_MERCHANT_ID: z.string().uuid(),
});

const config = configSchema.parse(process.env);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const database = drizzle(pool);

const day = 24 * 60 * 60 * 1_000;
const now = new Date();
const fixtures = [
  {
    reference: "pay_demo_card_success_001",
    amountMinor: 125_000n,
    feeMinor: 3_925n,
    status: "succeeded" as const,
    paymentMethod: "card" as const,
    customerName: "Avery Stone",
    customerEmail: "avery.stone@demo.example",
    age: 1,
  },
  {
    reference: "pay_demo_bank_success_002",
    amountMinor: 480_000n,
    feeMinor: 2_400n,
    status: "succeeded" as const,
    paymentMethod: "bank_transfer" as const,
    customerName: "Morgan Reed",
    customerEmail: "morgan.reed@demo.example",
    age: 4,
  },
  {
    reference: "pay_demo_crypto_processing_003",
    amountMinor: 86_500n,
    feeMinor: 865n,
    status: "processing" as const,
    paymentMethod: "crypto" as const,
    customerName: "Jordan Lee",
    customerEmail: "jordan.lee@demo.example",
    age: 0,
  },
  {
    reference: "pay_demo_card_failed_004",
    amountMinor: 42_500n,
    feeMinor: 0n,
    status: "failed" as const,
    paymentMethod: "card" as const,
    customerName: "Taylor Quinn",
    customerEmail: "taylor.quinn@demo.example",
    age: 7,
  },
  {
    reference: "pay_demo_bank_pending_005",
    amountMinor: 210_000n,
    feeMinor: 1_050n,
    status: "pending" as const,
    paymentMethod: "bank_transfer" as const,
    customerName: null,
    customerEmail: null,
    age: 2,
  },
  {
    reference: "pay_demo_card_expired_006",
    amountMinor: 18_900n,
    feeMinor: 0n,
    status: "expired" as const,
    paymentMethod: "card" as const,
    customerName: "Casey Park",
    customerEmail: "casey.park@demo.example",
    age: 35,
  },
];

try {
  const [merchant] = await database
    .select({ id: merchants.id, status: merchants.status })
    .from(merchants)
    .where(eq(merchants.id, config.SANDBOX_MERCHANT_ID))
    .limit(1);
  if (!merchant || merchant.status !== "active") {
    throw new Error("SANDBOX_MERCHANT_ID must identify an active merchant");
  }

  const inserted = await database.transaction(async (transaction) => {
    let count = 0;
    const referenceNamespace = merchant.id.replaceAll("-", "").slice(0, 8);
    for (const fixture of fixtures) {
      const createdAt = new Date(now.getTime() - fixture.age * day);
      const transitionedAt = new Date(createdAt.getTime() + 60_000);
      const [payment] = await transaction
        .insert(payments)
        .values({
          merchantId: merchant.id,
          reference: fixture.reference.replace("pay_demo_", `pay_demo_${referenceNamespace}_`),
          amountMinor: fixture.amountMinor,
          feeMinor: fixture.feeMinor,
          currency: "USD",
          status: fixture.status,
          paymentMethod: fixture.paymentMethod,
          provider: "sandbox",
          customerName: fixture.customerName,
          customerEmail: fixture.customerEmail,
          createdAt,
          updatedAt: fixture.status === "pending" ? createdAt : transitionedAt,
          succeededAt: fixture.status === "succeeded" ? transitionedAt : null,
        })
        .onConflictDoNothing({ target: payments.reference })
        .returning();
      if (!payment) continue;

      await transaction.insert(paymentEvents).values({
        paymentId: payment.id,
        previousStatus: null,
        newStatus: "pending",
        eventType: "created",
        createdAt,
      });
      if (fixture.status !== "pending") {
        await transaction.insert(paymentEvents).values({
          paymentId: payment.id,
          previousStatus: "pending",
          newStatus: fixture.status,
          eventType: "status_changed",
          createdAt: transitionedAt,
        });
      }
      count += 1;
    }
    return count;
  });
  console.log(`Inserted ${inserted} sandbox payments; existing references were preserved.`);
} finally {
  await pool.end();
}
