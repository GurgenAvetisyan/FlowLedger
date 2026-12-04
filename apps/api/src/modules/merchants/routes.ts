import {
  membershipSchema,
  merchantSettingsResponseSchema,
  settingsPaymentConfigSchema,
  updateMerchantProfileRequestSchema,
  type SettingsPaymentConfig,
} from "@flowledger/shared";
import type { csrfSync } from "csrf-sync";
import type { RequestHandler, Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import { toMembership } from "../auth/dto.js";
import {
  LOCAL_CRYPTO_CHAIN_ID,
  LOCAL_CRYPTO_NETWORK_NAME,
  LOCAL_CRYPTO_TOKEN_DECIMALS,
  LOCAL_CRYPTO_TOKEN_NAME,
  LOCAL_CRYPTO_TOKEN_SYMBOL,
} from "../payment-providers/crypto/constants.js";
import type { ProviderRegistry } from "../payment-providers/registry.js";
import type { PaymentProviderId } from "../payment-providers/types.js";
import type {
  MerchantAccessResult,
  MerchantMemberRecord,
  MerchantRepository,
} from "./repository.js";

const merchantIdSchema = z.string().uuid();

type CsrfUtilities = ReturnType<typeof csrfSync>;

export interface MerchantPaymentVisibilityConfig {
  readonly providerRegistry: Pick<ProviderRegistry, "defaultProviderId" | "listAvailability">;
  readonly cryptoRequiredConfirmations: number;
  readonly cryptoDemoFundingEnabled: boolean;
}

export interface MerchantRouteOptions {
  readonly csrf?: CsrfUtilities;
  readonly allowedOrigins?: ReadonlySet<string>;
  readonly paymentConfig?: MerchantPaymentVisibilityConfig;
}

const PROVIDER_LABELS: Readonly<Record<PaymentProviderId, string>> = {
  local_simulator: "Local payment simulator",
  stripe_test: "Stripe (test mode)",
  local_crypto: "Local Anvil crypto (mUSDC)",
};

const CRYPTO_DISCLOSURE =
  "FlowLedger Test USD (mUSDC) is a fictional local ERC-20 with no monetary value and no affiliation with Circle or official USDC.";

function requireJsonAndTrustedOrigin(allowedOrigins: ReadonlySet<string>): RequestHandler {
  return (request, _response, next) => {
    const origin = request.get("origin");
    if (!origin || !allowedOrigins.has(origin)) {
      next(new HttpError(403, "Origin not allowed"));
      return;
    }
    if (!request.is("application/json")) {
      next(new HttpError(415, "JSON required"));
      return;
    }
    next();
  };
}

function requireAuthorized<T>(result: MerchantAccessResult<T>): T {
  if (result.access === "not_found") throw new HttpError(404, "Merchant not found");
  if (result.access === "suspended") throw new HttpError(403, "Merchant unavailable");
  if (result.access === "forbidden") throw new HttpError(403, "Insufficient permission");
  return result.value;
}

function formatMinimizedName(member: MerchantMemberRecord): string {
  const initial = member.lastName.trim().slice(0, 1);
  return initial ? `${member.firstName} ${initial}.` : member.firstName;
}

function buildSafePaymentConfiguration(
  paymentConfig?: MerchantPaymentVisibilityConfig,
): SettingsPaymentConfig {
  const availability = paymentConfig?.providerRegistry.listAvailability() ?? [
    {
      providerId: "local_simulator" as const,
      configured: true,
      availableForCheckout: true,
      availableForReconciliation: true,
      capabilities: {
        supportsCheckoutCreation: true,
        supportsReconciliation: true,
        supportsWebhooks: true,
        supportsFeeSync: true,
        supportsLateSettlementAfterCheckoutExpiry: true,
      },
      unavailableReason: null,
      accountScope: null,
    },
    {
      providerId: "stripe_test" as const,
      configured: false,
      availableForCheckout: false,
      availableForReconciliation: false,
      capabilities: {
        supportsCheckoutCreation: true,
        supportsReconciliation: true,
        supportsWebhooks: true,
        supportsFeeSync: true,
        supportsLateSettlementAfterCheckoutExpiry: true,
      },
      unavailableReason: "stripe_credentials_unconfigured",
      accountScope: null,
    },
    {
      providerId: "local_crypto" as const,
      configured: false,
      availableForCheckout: false,
      availableForReconciliation: false,
      capabilities: {
        supportsCheckoutCreation: true,
        supportsReconciliation: true,
        supportsWebhooks: false,
        supportsFeeSync: false,
        supportsLateSettlementAfterCheckoutExpiry: true,
      },
      unavailableReason: "crypto_rpc_unconfigured",
      accountScope: null,
    },
  ];
  const cryptoEntry = availability.find((entry) => entry.providerId === "local_crypto");
  return settingsPaymentConfigSchema.parse({
    sandboxMode: true,
    activeCheckoutProvider: paymentConfig?.providerRegistry.defaultProviderId ?? "local_simulator",
    providers: availability.map((entry) => ({
      providerId: entry.providerId,
      label: PROVIDER_LABELS[entry.providerId],
      configured: entry.configured,
      availableForCheckout: entry.availableForCheckout,
      availableForReconciliation: entry.availableForReconciliation,
      supportsWebhooks: entry.capabilities.supportsWebhooks,
      supportsFeeSync: entry.capabilities.supportsFeeSync,
    })),
    crypto: {
      networkName: LOCAL_CRYPTO_NETWORK_NAME,
      chainId: LOCAL_CRYPTO_CHAIN_ID.toString(),
      tokenSymbol: LOCAL_CRYPTO_TOKEN_SYMBOL,
      tokenName: LOCAL_CRYPTO_TOKEN_NAME,
      tokenDecimals: LOCAL_CRYPTO_TOKEN_DECIMALS,
      configured: Boolean(cryptoEntry?.configured),
      requiredConfirmations: paymentConfig?.cryptoRequiredConfirmations ?? 3,
      demoFundingEnabled: Boolean(paymentConfig?.cryptoDemoFundingEnabled),
      disclosure: CRYPTO_DISCLOSURE,
    },
  });
}

export function configureMerchantRoutes(
  router: Router,
  repository: MerchantRepository,
  options: MerchantRouteOptions = {},
): void {
  router.get(
    "/api/v1/merchants",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      const memberships = await repository.listForUser(userId);
      response
        .set("Cache-Control", "private, no-store")
        .json(z.array(membershipSchema).parse(memberships.map(toMembership)));
    }),
  );

  router.get(
    "/api/v1/merchants/:id",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      const merchantId = merchantIdSchema.parse(request.params.id);
      const membership = await repository.findForUser(userId, merchantId);
      if (!membership) throw new HttpError(404, "Merchant not found");
      if (membership.merchant.status === "suspended") {
        throw new HttpError(403, "Merchant unavailable");
      }
      response
        .set("Cache-Control", "private, no-store")
        .json(membershipSchema.parse(toMembership(membership)));
    }),
  );

  router.get(
    "/api/v1/merchants/:id/settings",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      if (!repository.settings) throw new HttpError(503, "Merchant settings unavailable");
      const merchantId = merchantIdSchema.parse(request.params.id);
      const data = requireAuthorized(await repository.settings(userId, merchantId));
      const canEdit = data.membership.role === "owner" || data.membership.role === "admin";
      const membershipDto = toMembership(data.membership);
      const teamMembers = data.members.map((member) => {
        const isCurrentUser = member.userId === userId;
        return {
          userId: member.userId,
          displayName:
            canEdit || isCurrentUser
              ? `${member.firstName} ${member.lastName}`
              : formatMinimizedName(member),
          email: canEdit || isCurrentUser ? member.email : null,
          role: member.role,
          joinedAt: member.joinedAt.toISOString(),
          isCurrentUser,
        };
      });

      response.set("Cache-Control", "private, no-store").json(
        merchantSettingsResponseSchema.parse({
          merchant: membershipDto.merchant,
          currentRole: data.membership.role,
          canEditMerchantProfile: canEdit,
          platformOperator: data.platformOperator,
          memberVisibility: canEdit ? "full" : "minimized",
          teamMembers,
          paymentConfiguration: buildSafePaymentConfiguration(options.paymentConfig),
        }),
      );
    }),
  );

  if (options.csrf && options.allowedOrigins) {
    const mutationGuard = [
      requireJsonAndTrustedOrigin(options.allowedOrigins),
      options.csrf.csrfSynchronisedProtection,
      requireAuthentication,
    ];

    router.patch(
      "/api/v1/merchants/:id",
      ...mutationGuard,
      asyncRoute(async (request, response) => {
        const userId = request.session.userId;
        if (!userId) throw new HttpError(401, "Authentication required");
        if (!repository.updateProfile)
          throw new HttpError(503, "Merchant profile updates unavailable");
        const merchantId = merchantIdSchema.parse(request.params.id);
        const input = updateMerchantProfileRequestSchema.parse(request.body);
        const updated = requireAuthorized(
          await repository.updateProfile(userId, merchantId, input),
        );
        response
          .set("Cache-Control", "private, no-store")
          .json(membershipSchema.parse(toMembership(updated)));
      }),
    );
  }
}
