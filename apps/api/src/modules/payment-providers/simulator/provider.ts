import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "../../../db/client.js";
import { simulatorCheckoutStates } from "../../../db/schema.js";
import type {
  CheckoutProvider,
  ProviderCheckoutRequest,
  ProviderCheckoutSession,
  VerifiedProviderEvent,
} from "../types.js";
import { AmbiguousProviderError, DefiniteProviderError } from "../types.js";
import type { SimulatorCoordinationStore } from "./coordination.js";

type Db = Database["db"];

export type SimulatorScenario =
  | "succeed"
  | "fail"
  | "pending"
  | "expire"
  | "duplicate_last_event"
  | "out_of_order_expire_then_pay"
  | "provider_failure";

export interface SimulatorProviderOptions {
  publicAppUrl: string;
  webhookSecret: string;
  webhookToleranceSeconds?: number;
  coordination?: SimulatorCoordinationStore;
}

interface StoredSimulatorState {
  providerSessionId: string;
  checkoutSessionId: string;
  paymentId: string;
  merchantId: string;
  amountMinor: bigint;
  currency: "USD";
  checkoutState: "open" | "complete" | "expired";
  paymentState: "unpaid" | "paid" | "no_payment_required";
  paymentIntentId: string | null;
  feeMinor: bigint;
  feeKnown: boolean;
  confirmedAt: Date | null;
  expiresAt: Date;
}

const SCENARIO_SET = new Set<SimulatorScenario>([
  "succeed",
  "fail",
  "pending",
  "expire",
  "duplicate_last_event",
  "out_of_order_expire_then_pay",
  "provider_failure",
]);

/** Deterministic fictional fee: 30¢ + 2.9%, capped to the charge amount. */
export function simulatedFeeMinor(amountMinor: bigint): bigint {
  const percent = (amountMinor * 29n) / 1_000n;
  const fee = 30n + percent;
  return fee > amountMinor ? amountMinor : fee;
}

export function isSimulatorScenario(value: string): value is SimulatorScenario {
  return SCENARIO_SET.has(value as SimulatorScenario);
}

function sessionId(): string {
  return `cs_sim_${randomBytes(18).toString("base64url")}`;
}

function paymentIntentId(): string {
  return `pi_sim_${randomBytes(18).toString("base64url")}`;
}

function eventId(): string {
  return `evt_sim_${randomBytes(18).toString("base64url")}`;
}

function toProviderSession(
  state: StoredSimulatorState,
  checkoutUrl: string,
): ProviderCheckoutSession {
  return {
    sessionId: state.providerSessionId,
    paymentIntentId: state.paymentIntentId,
    url: checkoutUrl,
    expiresAt: state.expiresAt,
    state: state.checkoutState,
    paymentState: state.paymentState,
    confirmedAt: state.confirmedAt,
    amountMinor: state.amountMinor,
    currency: "USD",
    checkoutSessionId: state.checkoutSessionId,
    paymentId: state.paymentId,
    merchantId: state.merchantId,
    fee: state.feeKnown
      ? { status: "known", amountMinor: state.feeMinor, currency: "USD" }
      : { status: "pending" },
  };
}

function checkoutUrlFor(publicAppUrl: string, providerSessionId: string): string {
  return new URL(`/simulator/checkout/${providerSessionId}`, publicAppUrl).toString();
}

export class LocalPaymentSimulator implements CheckoutProvider {
  readonly id = "local_simulator" as const;

  constructor(
    private readonly database: Db,
    private readonly options: SimulatorProviderOptions,
  ) {
    if (options.webhookSecret.length < 32) {
      throw new Error("Simulator webhook secret must be at least 32 characters");
    }
  }

  async createCheckout(
    request: ProviderCheckoutRequest,
    idempotencyKey: string,
  ): Promise<ProviderCheckoutSession> {
    void idempotencyKey;
    if (
      this.options.coordination &&
      (await this.options.coordination.consumeForceCreateFailure(request.merchantId))
    ) {
      throw new AmbiguousProviderError("Simulated provider failure");
    }
    if (request.currency !== "USD" || request.amountMinor <= 0n) {
      throw new DefiniteProviderError("Simulator checkout amount is invalid");
    }
    const existing = await this.database
      .select()
      .from(simulatorCheckoutStates)
      .where(eq(simulatorCheckoutStates.checkoutSessionId, request.checkoutSessionId))
      .limit(1);
    if (existing[0]) {
      return this.normalizeRow(existing[0]);
    }

    const providerSessionId = sessionId();
    const now = new Date();
    const [row] = await this.database
      .insert(simulatorCheckoutStates)
      .values({
        providerSessionId,
        checkoutSessionId: request.checkoutSessionId,
        paymentId: request.paymentId,
        merchantId: request.merchantId,
        amountMinor: request.amountMinor,
        currency: "USD",
        checkoutState: "open",
        paymentState: "unpaid",
        paymentIntentId: null,
        feeMinor: 0n,
        feeKnown: false,
        confirmedAt: null,
        expiresAt: request.expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new AmbiguousProviderError("Simulator state could not be persisted");
    return this.normalizeRow(row);
  }

  async retrieveCheckout(
    sessionIdValue: string,
    now = new Date(),
  ): Promise<ProviderCheckoutSession> {
    if (!sessionIdValue.startsWith("cs_sim_")) {
      throw new DefiniteProviderError(
        "Unexpected simulator Checkout Session ID",
        "invalid_session_id",
      );
    }
    const [row] = await this.database
      .select()
      .from(simulatorCheckoutStates)
      .where(eq(simulatorCheckoutStates.providerSessionId, sessionIdValue))
      .limit(1);
    if (!row) {
      throw new DefiniteProviderError(
        "Simulator checkout session was not found",
        "session_not_found",
      );
    }
    return this.normalizeRow(row, now);
  }

  verifyWebhook(payload: Buffer, signature: string): VerifiedProviderEvent {
    const tolerance = this.options.webhookToleranceSeconds ?? 300;
    const parts = Object.fromEntries(
      signature.split(",").map((part) => {
        const [key, ...rest] = part.split("=");
        return [key ?? "", rest.join("=")];
      }),
    );
    const timestamp = Number(parts.t);
    const provided = parts.v1;
    if (!Number.isInteger(timestamp) || !provided) {
      throw new Error("Invalid simulator webhook signature");
    }
    const ageSeconds = Math.abs(Math.floor(Date.now() / 1_000) - timestamp);
    if (ageSeconds > tolerance) {
      throw new Error("Simulator webhook signature timestamp is outside the allowed tolerance");
    }
    const expected = createHmac("sha256", this.options.webhookSecret)
      .update(`${timestamp}.${payload.toString("utf8")}`)
      .digest("hex");
    const expectedBuffer = Buffer.from(expected, "utf8");
    const providedBuffer = Buffer.from(provided, "utf8");
    if (
      expectedBuffer.length !== providedBuffer.length ||
      !timingSafeEqual(expectedBuffer, providedBuffer)
    ) {
      throw new Error("Invalid simulator webhook signature");
    }
    const parsed = JSON.parse(payload.toString("utf8")) as {
      id?: unknown;
      type?: unknown;
      livemode?: unknown;
      data?: { object?: { id?: unknown } };
    };
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.type !== "string" ||
      parsed.livemode !== false ||
      typeof parsed.data?.object?.id !== "string"
    ) {
      throw new Error("Simulator webhook payload is malformed");
    }
    if (!parsed.id.startsWith("evt_sim_")) {
      throw new Error("Unexpected simulator event identifier");
    }
    return {
      id: parsed.id,
      type: parsed.type,
      livemode: false,
      accountId: null,
      objectId: parsed.data.object.id,
    };
  }

  signEvent(payload: Buffer, timestamp = Math.floor(Date.now() / 1_000)): string {
    const digest = createHmac("sha256", this.options.webhookSecret)
      .update(`${timestamp}.${payload.toString("utf8")}`)
      .digest("hex");
    return `t=${timestamp},v1=${digest}`;
  }

  async getPublicSession(providerSessionId: string): Promise<{
    session: ProviderCheckoutSession;
    titleAmount: { amountMinor: bigint; currency: "USD" };
  } | null> {
    const [row] = await this.database
      .select()
      .from(simulatorCheckoutStates)
      .where(eq(simulatorCheckoutStates.providerSessionId, providerSessionId))
      .limit(1);
    if (!row) return null;
    const session = this.normalizeRow(row);
    return {
      session,
      titleAmount: { amountMinor: session.amountMinor, currency: "USD" },
    };
  }

  async applyScenario(
    providerSessionId: string,
    scenario: SimulatorScenario,
    now = new Date(),
  ): Promise<{
    events: VerifiedProviderEvent[];
    signedDeliveries: Array<{ payload: Buffer; signature: string }>;
  }> {
    const [row] = await this.database
      .select()
      .from(simulatorCheckoutStates)
      .where(eq(simulatorCheckoutStates.providerSessionId, providerSessionId))
      .limit(1);
    if (!row) throw new DefiniteProviderError("Simulator checkout session was not found");

    if (scenario === "provider_failure") {
      if (!this.options.coordination) {
        throw new DefiniteProviderError("Simulator coordination store is unavailable");
      }
      await this.options.coordination.setForceCreateFailure(row.merchantId);
      return { events: [], signedDeliveries: [] };
    }

    if (row.checkoutState === "expired" && scenario !== "duplicate_last_event") {
      throw new DefiniteProviderError("Simulator checkout session already expired");
    }

    if (scenario === "duplicate_last_event") {
      if (!this.options.coordination) {
        throw new DefiniteProviderError("Simulator coordination store is unavailable");
      }
      const previous = await this.options.coordination.getLastSignedEvent(providerSessionId);
      if (!previous) {
        throw new DefiniteProviderError("No previous simulator event is available to duplicate");
      }
      const payload = Buffer.from(previous.payloadBase64, "base64");
      const event = this.verifyWebhook(payload, previous.signature);
      if (event.objectId !== providerSessionId) {
        throw new DefiniteProviderError("Duplicate event is not bound to this simulator session");
      }
      return {
        events: [event],
        signedDeliveries: [{ payload, signature: previous.signature }],
      };
    }

    const transitions: Array<{
      checkoutState: StoredSimulatorState["checkoutState"];
      paymentState: StoredSimulatorState["paymentState"];
      eventType: string;
      feeKnown: boolean;
      paymentIntentId: string | null;
      confirmedAt: Date | null;
    }> =
      scenario === "succeed"
        ? [
            {
              checkoutState: "complete",
              paymentState: "paid",
              eventType: "checkout.session.completed",
              feeKnown: true,
              paymentIntentId: row.paymentIntentId ?? paymentIntentId(),
              confirmedAt: now,
            },
          ]
        : scenario === "fail"
          ? [
              {
                checkoutState: "complete",
                paymentState: "unpaid",
                eventType: "checkout.session.async_payment_failed",
                feeKnown: false,
                paymentIntentId: row.paymentIntentId ?? paymentIntentId(),
                confirmedAt: null,
              },
            ]
          : scenario === "pending"
            ? [
                {
                  checkoutState: "complete",
                  paymentState: "unpaid",
                  eventType: "checkout.session.completed",
                  feeKnown: false,
                  paymentIntentId: row.paymentIntentId ?? paymentIntentId(),
                  confirmedAt: null,
                },
              ]
            : scenario === "expire"
              ? [
                  {
                    checkoutState: "expired",
                    paymentState: "unpaid",
                    eventType: "checkout.session.expired",
                    feeKnown: false,
                    paymentIntentId: row.paymentIntentId,
                    confirmedAt: null,
                  },
                ]
              : [
                  {
                    checkoutState: "expired",
                    paymentState: "unpaid",
                    eventType: "checkout.session.expired",
                    feeKnown: false,
                    paymentIntentId: row.paymentIntentId,
                    confirmedAt: null,
                  },
                  {
                    checkoutState: "complete",
                    paymentState: "paid",
                    eventType: "checkout.session.completed",
                    feeKnown: true,
                    paymentIntentId: row.paymentIntentId ?? paymentIntentId(),
                    confirmedAt: now,
                  },
                ];

    const events: VerifiedProviderEvent[] = [];
    const signedDeliveries: Array<{ payload: Buffer; signature: string }> = [];

    for (const transition of transitions) {
      const feeMinor = transition.feeKnown ? simulatedFeeMinor(row.amountMinor) : 0n;
      await this.database.transaction(async (transaction) => {
        const [locked] = await transaction
          .select()
          .from(simulatorCheckoutStates)
          .where(eq(simulatorCheckoutStates.providerSessionId, providerSessionId))
          .for("update")
          .limit(1);
        if (!locked) throw new DefiniteProviderError("Simulator checkout session was not found");
        await transaction
          .update(simulatorCheckoutStates)
          .set({
            checkoutState: transition.checkoutState,
            paymentState: transition.paymentState,
            paymentIntentId: transition.paymentIntentId,
            feeMinor,
            feeKnown: transition.feeKnown,
            confirmedAt: transition.confirmedAt,
            updatedAt: now,
          })
          .where(eq(simulatorCheckoutStates.providerSessionId, providerSessionId));
      });

      const payloadObject = {
        id: eventId(),
        type: transition.eventType,
        livemode: false,
        data: { object: { id: providerSessionId } },
      };
      const payload = Buffer.from(JSON.stringify(payloadObject), "utf8");
      const signature = this.signEvent(payload);
      if (this.options.coordination) {
        await this.options.coordination.saveLastSignedEvent(providerSessionId, {
          payloadBase64: payload.toString("base64"),
          signature,
          eventId: payloadObject.id,
        });
      }
      const verified = this.verifyWebhook(payload, signature);
      events.push(verified);
      signedDeliveries.push({ payload, signature });
    }

    return { events, signedDeliveries };
  }

  private normalizeRow(
    row: typeof simulatorCheckoutStates.$inferSelect,
    now = new Date(),
  ): ProviderCheckoutSession {
    if (row.currency !== "USD") throw new Error("Simulator currency must be USD");
    if (
      row.checkoutState !== "open" &&
      row.checkoutState !== "complete" &&
      row.checkoutState !== "expired"
    ) {
      throw new Error("Simulator checkout state is unsupported");
    }
    if (
      row.paymentState !== "unpaid" &&
      row.paymentState !== "paid" &&
      row.paymentState !== "no_payment_required"
    ) {
      throw new Error("Simulator payment state is unsupported");
    }
    // An unpaid open simulator session whose own provider expiration timestamp has
    // elapsed is authoritatively expired. Completed sessions with unpaid async
    // payments stay "complete" (processing) and are never blindly expired.
    const effectiveCheckoutState =
      row.checkoutState === "open" &&
      row.paymentState === "unpaid" &&
      row.expiresAt.getTime() <= now.getTime()
        ? "expired"
        : row.checkoutState;
    return toProviderSession(
      {
        providerSessionId: row.providerSessionId,
        checkoutSessionId: row.checkoutSessionId,
        paymentId: row.paymentId,
        merchantId: row.merchantId,
        amountMinor: row.amountMinor,
        currency: "USD",
        checkoutState: effectiveCheckoutState,
        paymentState: row.paymentState,
        paymentIntentId: row.paymentIntentId,
        feeMinor: row.feeMinor,
        feeKnown: row.feeKnown,
        confirmedAt: row.confirmedAt,
        expiresAt: row.expiresAt,
      },
      checkoutUrlFor(this.options.publicAppUrl, row.providerSessionId),
    );
  }
}
