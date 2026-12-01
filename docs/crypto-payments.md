# Local crypto payments

FlowLedger can run an optional local Ethereum payment provider against Anvil and a fictional
ERC-20 token named **FlowLedger Test USD** (`mUSDC`, 6 decimals). This path is for portfolio
demonstration only. It does **not** use real USDC, real cryptocurrency, browser wallets, MetaMask,
public testnets, mainnet, custody, sweeping, or refunds.

## Provider selection

Set `PAYMENT_PROVIDER=crypto` explicitly. The default remains `simulator`. Historical payment rows
keep the provider id recorded at creation time (`local_crypto`, `local_simulator`, or
`stripe_test`) and are never reinterpreted when configuration changes.

Stripe credentials are not required for crypto mode. External blockchain RPC credentials are not
required when using the Compose Anvil service.

## Exact monetary conversion

USD checkout amounts are stored as integer minor units (cents). Token amounts use exact integer
atomic units:

```text
tokenAtomicUnits = usdMinorUnits * 10000
```

With 6 token decimals this maps one USD cent to `10_000` atomic units (fictional 1:1 USD↔mUSDC).
All conversion uses `bigint` arithmetic. Binary floating point is never used for financial values.
Native chain gas is not converted into USD processing fees; crypto payments use
`fee_status=not_applicable`.

## Architecture

- Unique receiving address per checkout (correlation key).
- Trusted token contract and chain-instance id (`flchain_*` derived from the token’s immutable
  on-chain `deploymentIdentity`).
- Public checkout capability tokens and provider session ids (`cs_crypto_…`) from secure random
  bytes.
- Authoritative confirmation via ethers.js receipt + ERC-20 `Transfer` log validation.
- Revenue recognition only after `CRYPTO_REQUIRED_CONFIRMATIONS` (default 3).
- BullMQ reconciliation reuses the existing payment/provider session domain; crypto does not forge
  Stripe webhooks.

## Transaction verification rules

A transfer qualifies only when all of the following hold:

- Chain ID is the allowlisted local Anvil id `31337`.
- Intent `chain_instance_id` matches the configured on-chain deployment identity.
- Token contract matches the registered trusted mUSDC deployment.
- Recipient matches the intent receiving address.
- Amount equals the exact expected atomic quantity (no underpay, overpay, or partial aggregation).
- Transaction receipt status is success (reverts are rejected).
- Containing block hash is still canonical at observation time.
- Observed confirmations meet the intent threshold before payment state becomes `paid`.

Mismatched transfers are retained as `mismatched` evidence with diagnostic codes such as
`underpayment`, `overpayment`, `wrong_token`, or `wrong_recipient`. They do not increase revenue.

## Confirmation policy and reorganization limits

Confirmations are counted from the receipt block to the current chain tip. Until the threshold is
met, payments remain unpaid even when an exact transfer is observed.

Pre-confirmation reorganizations that remove transfer evidence prevent confirmation.

Post-confirmation evidence invalidation marks evidence `investigation_required` with diagnostic
`post_confirmation_reorg`. Succeeded payment rows are **not** automatically reversed; historical
revenue remains identifiable and requires manual investigation. Local confirmation thresholds are
not mainnet finality, and FlowLedger does not claim production reorganization safety.

## Chain identity and reset safety

Each controlled Mock USDC deployment embeds a cryptographically random immutable
`deploymentIdentity`. Application `flchain_*` ids are derived from that on-chain value, not from
genesis hashes, RPC URLs, process ids, or wall-clock timestamps. Independently initialized Anvil
instances therefore receive distinct identities even when chain id and genesis configuration are
identical (as commonly happens in CI).

Ordinary Anvil or API/worker restarts that preserve blockchain state keep the same on-chain
identity and may reuse the registered deployment after verifying the live contract. Missing or
incompatible identity evidence fails closed. Incompatible instance or token configuration cannot
confirm historical intents from another chain instance.

Destructive local resets must use an isolated Anvil instance (Compose service `anvil-isolated` or
CI port `18545`). Resetting a chain removes the contract and therefore its identity evidence, so
historical intents for that instance cannot be confirmed against the reset state. Do not reset the
durable development Anvil volume casually; redeploy and update `CRYPTO_CHAIN_INSTANCE_ID` /
`CRYPTO_TOKEN_ADDRESS` after an intentional destructive reset.

Exact cloned blockchain state cannot necessarily be distinguished from its original using on-chain
evidence alone. Identity uniqueness assumes controlled deployments rather than verbatim state
copies.

### Historical compatibility

Rows created under the previous genesis-hash identity scheme remain stored with their original
`chain_instance_id` values for investigation and reporting. FlowLedger does not fabricate on-chain
identity evidence for those historical deployments. After upgrading contracts, run
`pnpm --filter @flowledger/api crypto:deploy`, export the new identity and token address, and treat
pre-upgrade crypto intents as historically identifiable but not re-confirmable against a new
deployment.

## Demo signer restrictions

`Send test tokens` is available only when:

- `CRYPTO_DEMO_FUNDING_ENABLED=true`
- RPC host is on the local allowlist (`anvil`, `localhost`, `127.0.0.1`, or `*.internal`)
- `CRYPTO_DEMO_PRIVATE_KEY` is exactly the well-known Anvil account #0 key

There is no general-purpose signing endpoint. Request bodies cannot override amount, recipient,
signer, token, calldata, or RPC URL; those values come from trusted persisted intents. Submission
uses durable `crypto_submission_intents` with ownership claiming, explicit nonce coordination, and
`ambiguous` marking when broadcast outcome is unknown (no blind rebroadcast).

## Reproducible contract dependencies

Solidity dependencies are pinned in `packages/contracts/deps.lock.json` (Foundry `v1.3.6`,
`forge-std` and OpenZeppelin commits). Install with:

```sh
pnpm --filter @flowledger/contracts deps
pnpm --filter @flowledger/contracts build
pnpm --filter @flowledger/contracts test:forge
```

`scripts/install-deps.mjs` clones each dependency at the locked commit (not floating branches).
Contract libraries under `packages/contracts/lib/` are generated locally and must not be committed
as Git submodules or nested repositories. Docker Compose and GitHub Actions use the same Foundry
image digest and lockfile, then run `pnpm deps` before `forge build` / `forge test`. API images
expect prebuilt `packages/contracts/out` artifacts (Compose mounts them read-only for development).

## Credential-free startup

```sh
# Default stack still uses the simulator
docker compose up --build -d
docker compose --profile tools run --rm migrate

# Optional local chain (+ ephemeral isolated chain for destructive verification)
docker compose --profile crypto up -d anvil anvil-isolated
pnpm --filter @flowledger/contracts build
pnpm --filter @flowledger/api crypto:deploy
# Export CRYPTO_CHAIN_INSTANCE_ID / CRYPTO_TOKEN_ADDRESS from the deploy JSON output,
# set PAYMENT_PROVIDER=crypto and CRYPTO_DEMO_FUNDING_ENABLED=true with the Anvil #0 key,
# then restart api/worker.
```

Initial dependency and image downloads require network access. After images and lockfile packages
are present, the checkout demo itself needs no Stripe credentials, external RPC credentials,
MetaMask, real cryptocurrency, or cloud accounts.

Loopback Anvil port binding (`127.0.0.1:8545`) is for developer tooling only. Administrative Anvil
RPC must not be exposed publicly. The Foundry/Anvil image is a **development-only** trust boundary
and is not part of production API/web image scanning scope.

## Background reconciliation and financial reporting

Workers call provider `retrieveCheckout` for pending crypto sessions. Pending and mismatched crypto
payments do not increase dashboard revenue. Confirmed payments increase revenue exactly once;
repeated reconciliation and duplicate evidence do not append additional success events.

After post-confirmation invalidation, reporting continues to show the historical succeeded payment
while merchant transaction details surface investigation metadata for manual review.

## Merchant transaction metadata

Authorized merchant payment details for `local_crypto` expose provider, local network name, chain
id, token symbol, exact token quantity, transaction hash, confirmation counts, confirmation state,
evidence timestamps, and investigation markers. Private keys and seed phrases are never returned.

## Limitations

- No custody, sweeping, refunds, bridges, swaps, or production wallet management.
- No mainnet or public testnet support.
- Local confirmation thresholds are not mainnet finality.
- Late transfers after checkout access expiry remain reconcilable but are not auto-refunded.
- Under/over-payments and partial transfers do not confirm payment.
