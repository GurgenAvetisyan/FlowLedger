import Stripe from "stripe";
import type {
  CheckoutProvider,
  ProviderCheckoutRequest,
  ProviderCheckoutSession,
  VerifiedProviderEvent,
} from "../types.js";
import { AmbiguousProviderError, DefiniteProviderError } from "../types.js";

export const STRIPE_API_VERSION = "2026-11-18.endive" as const;
const STRIPE_MAX_AMOUNT_MINOR = 99_999_999;

interface StripeClient {
  checkout: {
    sessions: Pick<Stripe["checkout"]["sessions"], "create" | "retrieve">;
  };
  webhooks: Pick<Stripe["webhooks"], "constructEvent">;
}

export interface StripeProviderOptions {
  secretKey: string;
  webhookSecret: string;
  publicAppUrl: string;
  timeoutMs: number;
  maxNetworkRetries: number;
  webhookToleranceSeconds: number;
  accountId?: string;
  client?: StripeClient;
}

function requiredId(value: string | Stripe.PaymentIntent | null): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

function metadataValue(metadata: Stripe.Metadata | null, key: string): string | null {
  const value = metadata?.[key];
  return value && value.length > 0 ? value : null;
}

function checkoutState(status: Stripe.Checkout.Session.Status | null) {
  if (status === "open") return "open" as const;
  if (status === "complete") return "complete" as const;
  if (status === "expired") return "expired" as const;
  throw new Error("Stripe Checkout Session returned an unsupported state");
}

function paymentState(status: Stripe.Checkout.Session.PaymentStatus) {
  if (status === "unpaid") return "unpaid" as const;
  if (status === "paid") return "paid" as const;
  if (status === "no_payment_required") return "no_payment_required" as const;
  throw new Error("Stripe Checkout Session returned an unsupported payment state");
}

function normalizeSession(session: Stripe.Checkout.Session): ProviderCheckoutSession {
  if (session.livemode) throw new Error("Live-mode Stripe Checkout sessions are not accepted");
  if (!session.id.startsWith("cs_test_")) throw new Error("Unexpected Stripe Checkout Session ID");
  if (!session.url) throw new Error("Stripe Checkout Session did not include a redirect URL");
  const redirectUrl = new URL(session.url);
  if (redirectUrl.protocol !== "https:" || redirectUrl.hostname !== "checkout.stripe.com") {
    throw new Error("Stripe Checkout Session returned an unexpected redirect URL");
  }
  if (session.currency !== "usd" || session.amount_total === null) {
    throw new Error("Stripe Checkout Session did not preserve the expected currency and amount");
  }
  const paymentIntent =
    session.payment_intent && typeof session.payment_intent !== "string"
      ? session.payment_intent
      : null;
  const latestCharge =
    paymentIntent?.latest_charge && typeof paymentIntent.latest_charge !== "string"
      ? paymentIntent.latest_charge
      : null;
  const balanceTransaction =
    latestCharge?.balance_transaction && typeof latestCharge.balance_transaction !== "string"
      ? latestCharge.balance_transaction
      : null;
  const fee =
    balanceTransaction?.currency === "usd"
      ? {
          status: "known" as const,
          amountMinor: BigInt(balanceTransaction.fee),
          currency: "USD" as const,
        }
      : { status: "pending" as const };
  return {
    sessionId: session.id,
    paymentIntentId: requiredId(session.payment_intent),
    url: session.url,
    expiresAt: new Date(session.expires_at * 1_000),
    state: checkoutState(session.status),
    paymentState: paymentState(session.payment_status),
    confirmedAt: latestCharge ? new Date(latestCharge.created * 1_000) : null,
    amountMinor: BigInt(session.amount_total),
    currency: "USD",
    checkoutSessionId: metadataValue(session.metadata, "checkout_session_id"),
    paymentId: metadataValue(session.metadata, "payment_id"),
    merchantId: metadataValue(session.metadata, "merchant_id"),
    fee,
  };
}

export class StripeCheckoutProvider implements CheckoutProvider {
  readonly id = "stripe_test" as const;
  private readonly stripe: StripeClient;

  constructor(private readonly options: StripeProviderOptions) {
    if (!options.secretKey.startsWith("sk_test_")) {
      throw new Error("Only Stripe test-mode secret keys are accepted");
    }
    this.stripe =
      options.client ??
      new Stripe(options.secretKey, {
        apiVersion: STRIPE_API_VERSION,
        timeout: options.timeoutMs,
        maxNetworkRetries: options.maxNetworkRetries,
        telemetry: false,
      });
  }

  async createCheckout(
    request: ProviderCheckoutRequest,
    idempotencyKey: string,
  ): Promise<ProviderCheckoutSession> {
    if (
      request.currency !== "USD" ||
      request.amountMinor < 50n ||
      request.amountMinor > BigInt(STRIPE_MAX_AMOUNT_MINOR) ||
      request.amountMinor > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error("Checkout amount is outside Stripe's supported USD range");
    }
    const statusUrl = new URL(
      `/checkout/${request.checkoutToken}/status`,
      this.options.publicAppUrl,
    );
    let session: Stripe.Checkout.Session;
    try {
      session = await this.stripe.checkout.sessions.create(
        {
          mode: "payment",
          allowed_payment_method_types: ["card"],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "usd",
                unit_amount: Number(request.amountMinor),
                product_data: { name: request.title },
              },
            },
          ],
          client_reference_id: request.checkoutSessionId,
          customer_email: request.customerEmail ?? undefined,
          metadata: {
            checkout_session_id: request.checkoutSessionId,
            payment_id: request.paymentId,
            merchant_id: request.merchantId,
          },
          allow_promotion_codes: false,
          adaptive_pricing: { enabled: false },
          automatic_tax: { enabled: false },
          billing_address_collection: "auto",
          expires_at: Math.floor(request.expiresAt.getTime() / 1_000),
          success_url: statusUrl.toString(),
          cancel_url: statusUrl.toString(),
        },
        { idempotencyKey },
      );
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeConnectionError ||
        error instanceof Stripe.errors.StripeAPIError
      ) {
        throw new AmbiguousProviderError();
      }
      throw new DefiniteProviderError();
    }
    try {
      return normalizeSession(session);
    } catch {
      // The provider accepted the request; local validation failure must not invent a terminal decline.
      throw new AmbiguousProviderError("Stripe Checkout Session could not be validated safely");
    }
  }

  async retrieveCheckout(sessionId: string): Promise<ProviderCheckoutSession> {
    const session = await this.stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["payment_intent.latest_charge.balance_transaction"],
    });
    return normalizeSession(session);
  }

  verifyWebhook(payload: Buffer, signature: string): VerifiedProviderEvent {
    const event = this.stripe.webhooks.constructEvent(
      payload,
      signature,
      this.options.webhookSecret,
      this.options.webhookToleranceSeconds,
    );
    if (event.livemode) throw new Error("Live-mode Stripe events are not accepted");
    if (this.options.accountId && event.account && event.account !== this.options.accountId) {
      throw new Error("Stripe event account does not match the configured account");
    }
    const object = event.data.object;
    return {
      id: event.id,
      type: event.type,
      livemode: event.livemode,
      accountId: event.account ?? null,
      objectId: "id" in object && typeof object.id === "string" ? object.id : null,
    };
  }
}
