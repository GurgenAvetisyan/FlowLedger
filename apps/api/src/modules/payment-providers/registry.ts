import {
  KNOWN_PAYMENT_PROVIDER_IDS,
  ProviderUnavailableError,
  isKnownPaymentProviderId,
  type CheckoutProvider,
  type PaymentProviderId,
  type ProviderAvailability,
  type ProviderCapabilities,
} from "./types.js";

const DEFAULT_CAPABILITIES: Readonly<Record<PaymentProviderId, ProviderCapabilities>> = {
  local_simulator: {
    supportsCheckoutCreation: true,
    supportsReconciliation: true,
    supportsWebhooks: true,
    supportsFeeSync: true,
    supportsLateSettlementAfterCheckoutExpiry: true,
  },
  local_crypto: {
    supportsCheckoutCreation: true,
    supportsReconciliation: true,
    supportsWebhooks: false,
    supportsFeeSync: false,
    supportsLateSettlementAfterCheckoutExpiry: true,
  },
  stripe_test: {
    supportsCheckoutCreation: true,
    supportsReconciliation: true,
    supportsWebhooks: true,
    supportsFeeSync: true,
    supportsLateSettlementAfterCheckoutExpiry: true,
  },
};

export interface RegisteredProviderEntry {
  readonly provider: CheckoutProvider;
  readonly accountScope?: string | null;
  readonly capabilities?: Partial<ProviderCapabilities>;
}

export interface ProviderRegistryOptions {
  readonly defaultProviderId: PaymentProviderId;
  readonly providers: readonly RegisteredProviderEntry[];
  readonly unavailableReasons?: Readonly<Partial<Record<PaymentProviderId, string>>>;
}

/**
 * Validated registry of payment provider adapters.
 *
 * `defaultProviderId` controls which adapter initiates NEW checkouts.
 * Historical provider sessions always resolve their adapter by their persisted
 * `payment_provider_sessions.provider` identity independently of the default.
 */
export class ProviderRegistry {
  readonly defaultProviderId: PaymentProviderId;
  private readonly adapters = new Map<PaymentProviderId, CheckoutProvider>();
  private readonly availability = new Map<PaymentProviderId, ProviderAvailability>();

  constructor(options: ProviderRegistryOptions) {
    this.defaultProviderId = options.defaultProviderId;

    const seen = new Set<PaymentProviderId>();
    for (const entry of options.providers) {
      const id = entry.provider.id;
      if (!isKnownPaymentProviderId(id)) {
        throw new Error(`Unsupported payment provider registered: ${String(id)}`);
      }
      if (seen.has(id)) {
        throw new Error(`Duplicate payment provider registration for ${id}`);
      }
      seen.add(id);
      this.adapters.set(id, entry.provider);

      const baseCaps = DEFAULT_CAPABILITIES[id];
      const capabilities: ProviderCapabilities = {
        ...baseCaps,
        ...entry.capabilities,
      };
      this.availability.set(id, {
        providerId: id,
        configured: true,
        availableForCheckout:
          id === options.defaultProviderId && capabilities.supportsCheckoutCreation,
        availableForReconciliation: capabilities.supportsReconciliation,
        capabilities,
        unavailableReason: null,
        accountScope: entry.accountScope ?? null,
      });
    }

    if (!this.adapters.has(options.defaultProviderId)) {
      throw new Error(
        `Default payment provider ${options.defaultProviderId} must be registered in ProviderRegistry`,
      );
    }

    for (const providerId of KNOWN_PAYMENT_PROVIDER_IDS) {
      if (this.availability.has(providerId)) continue;
      this.availability.set(providerId, {
        providerId,
        configured: false,
        availableForCheckout: false,
        availableForReconciliation: false,
        capabilities: DEFAULT_CAPABILITIES[providerId],
        unavailableReason: options.unavailableReasons?.[providerId] ?? "provider_unconfigured",
        accountScope: null,
      });
    }
  }

  static fromSingleProvider(
    provider: CheckoutProvider,
    accountScope?: string | null,
  ): ProviderRegistry {
    return new ProviderRegistry({
      defaultProviderId: provider.id,
      providers: [{ provider, accountScope }],
    });
  }

  getDefaultCheckoutProvider(): CheckoutProvider {
    const adapter = this.adapters.get(this.defaultProviderId);
    if (!adapter) {
      throw new ProviderUnavailableError(
        this.defaultProviderId,
        "provider_unconfigured",
        `Default checkout provider ${this.defaultProviderId} is not configured`,
      );
    }
    return adapter;
  }

  get(providerId: string): CheckoutProvider | undefined {
    if (!isKnownPaymentProviderId(providerId)) return undefined;
    return this.adapters.get(providerId);
  }

  require(providerId: string): CheckoutProvider {
    if (!isKnownPaymentProviderId(providerId)) {
      throw new ProviderUnavailableError(
        providerId,
        "unknown_provider",
        `Unknown payment provider: ${providerId}`,
      );
    }
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      const info = this.availability.get(providerId);
      throw new ProviderUnavailableError(
        providerId,
        "provider_unconfigured",
        `Payment provider ${providerId} is not configured (${info?.unavailableReason ?? "provider_unconfigured"})`,
      );
    }
    return adapter;
  }

  has(providerId: string): boolean {
    return this.get(providerId) !== undefined;
  }

  getAvailability(providerId: string): ProviderAvailability | undefined {
    if (!isKnownPaymentProviderId(providerId)) return undefined;
    return this.availability.get(providerId);
  }

  listAvailability(): ProviderAvailability[] {
    return KNOWN_PAYMENT_PROVIDER_IDS.map((id) => this.availability.get(id)!);
  }

  reconcilableProviderIds(): PaymentProviderId[] {
    return KNOWN_PAYMENT_PROVIDER_IDS.filter(
      (id) => this.availability.get(id)?.availableForReconciliation === true,
    );
  }

  allKnownProviderIds(): readonly PaymentProviderId[] {
    return KNOWN_PAYMENT_PROVIDER_IDS;
  }
}

export function asProviderRegistry(
  providerOrRegistry: CheckoutProvider | ProviderRegistry,
): ProviderRegistry {
  return providerOrRegistry instanceof ProviderRegistry
    ? providerOrRegistry
    : ProviderRegistry.fromSingleProvider(providerOrRegistry);
}
