# Database

The schema persists identity, merchant membership, sandbox payments, payment status history,
payment links, checkout sessions, payment-provider operations, webhook processing records,
validated financial insight snapshots, and platform-operator AI Operations Agent tables
(`platform_operators`, `operations_investigations`, `operations_investigation_events`). It does not
contain a general ledger, vector embeddings, unbounded chat transcripts, or provider secrets.
Optional local crypto demonstration tables store chain deployment metadata and transfer evidence
only (never signing keys).

## Schema

```mermaid
erDiagram
  USERS ||--o{ MERCHANT_MEMBERS : has
  MERCHANTS ||--o{ MERCHANT_MEMBERS : includes
  MERCHANTS ||--o{ PAYMENTS : owns
  MERCHANTS ||--o{ PAYMENT_LINKS : owns
  PAYMENTS ||--o{ PAYMENT_EVENTS : records
  PAYMENT_LINKS ||--o{ CHECKOUT_SESSIONS : initiates
  PAYMENTS ||--o| CHECKOUT_SESSIONS : freezes
  CHECKOUT_SESSIONS ||--o| PAYMENT_PROVIDER_SESSIONS : coordinates
  PAYMENTS ||--o| PAYMENT_PROVIDER_SESSIONS : correlates
  CHECKOUT_SESSIONS ||--o| SIMULATOR_CHECKOUT_STATES : simulates
  USERS {
    uuid id PK
    text email UK
    text first_name
    text last_name
    text password_hash
    user_status status
    timestamptz created_at
    timestamptz updated_at
  }
  MERCHANTS {
    uuid id PK
    text name
    text slug UK
    text default_currency
    merchant_status status
    timestamptz created_at
    timestamptz updated_at
  }
  MERCHANT_MEMBERS {
    uuid id PK
    uuid merchant_id FK
    uuid user_id FK
    membership_role role
    timestamptz created_at
    timestamptz updated_at
  }
  PAYMENTS {
    uuid id PK
    uuid merchant_id FK
    text reference UK
    bigint amount_minor
    bigint fee_minor
    payment_fee_status fee_status
    text currency
    payment_status status
    payment_method payment_method
    text provider
    timestamptz created_at
    timestamptz succeeded_at
  }
  PAYMENT_PROVIDER_SESSIONS {
    uuid id PK
    uuid checkout_session_id FK
    uuid payment_id FK
    uuid merchant_id FK
    text provider
    text provider_idempotency_key
    provider_operation_status status
    text provider_session_id
    text provider_payment_intent_id
  }
  SIMULATOR_CHECKOUT_STATES {
    text provider_session_id PK
    uuid checkout_session_id FK
    uuid payment_id
    uuid merchant_id
    bigint amount_minor
    text checkout_state
    text payment_state
    bigint fee_minor
    boolean fee_known
  }
  WEBHOOK_EVENTS {
    uuid id PK
    text provider
    text provider_event_id
    text event_type
    webhook_processing_outcome outcome
    bigint attempt_count
    timestamptz received_at
    timestamptz processed_at
  }
  PAYMENT_EVENTS {
    uuid id PK
    uuid payment_id FK
    payment_status previous_status
    payment_status new_status
    payment_event_type event_type
    timestamptz created_at
  }
  PAYMENT_LINKS {
    uuid id PK
    uuid merchant_id FK
    text reference UK
    text public_token UK
    text title
    bigint amount_minor
    text currency
    payment_link_status status
    timestamptz expires_at
    uuid created_by_user_id FK
    timestamptz deactivated_at
  }
  CHECKOUT_SESSIONS {
    uuid id PK
    uuid payment_link_id FK
    uuid merchant_id FK
    uuid payment_id FK
    text public_token UK
    text idempotency_key
    text request_fingerprint
    bigint amount_minor
    text currency
    checkout_session_status status
    timestamptz expires_at
  }
```

All IDs are generated UUIDs. All timestamps are PostgreSQL `timestamp with time zone`, stored as
instants and serialized by the API as offset-aware ISO 8601 strings. Application presentation,
not the database session timezone, is responsible for local-time display.

`users` enforces unique normalized email, email length 3–254, trimmed first and last names of
1–100 characters, a nonblank password hash, and `active | suspended | disabled` status.
`merchants` enforces unique slug, trimmed name length 1–120, a three-uppercase-letter default
currency, and `active | suspended` status. `merchant_members` permits `owner | admin | viewer`,
has cascading foreign keys to both parent tables, and uniquely constrains `(merchant_id, user_id)`.
Its indexes are `(user_id, merchant_id)` for user-scoped reads and `(merchant_id, role)` for
merchant role lookup. Foreign-key indexes are explicit where current query patterns require them.

All three roles may read merchant payment and payment-link data. Owners and admins may create and
deactivate links; viewers cannot mutate them. Repository operations derive merchant access from
the authenticated user's membership; deleting that membership removes access immediately.

`payments` stores positive `bigint` minor-unit amounts and nonnegative fees that cannot exceed the
amount. Currency, public reference, provider identifier, customer fields, and succeeded timestamp
consistency are database constrained. `payment_events` requires a null previous status for creation
events and a distinct non-null previous status for transitions. Status updates lock the payment row
and insert history in the same transaction. See [payments.md](payments.md) for the transition model.

Indexes follow current access patterns: merchant plus creation time and ID for stable pagination,
merchant plus status and creation time for filters, merchant/currency/succeeded time for revenue,
merchant/amount/ID for amount sorting, and payment/time/ID for history.

`payment_links` stores fixed USD sandbox checkout terms. Database checks enforce 100–100,000,000
minor units, bounded text, opaque token and reference formats, and deactivation timestamp
consistency. Merchant/status/expiration and merchant/creation indexes support effective-status
filters and stable lists.

`checkout_sessions` freezes payment-link, merchant, payment, amount, and currency relationships
with composite foreign keys. A unique payment association prevents one payment from backing
multiple sessions, while `(payment_link_id, idempotency_key)` provides operation-scoped
idempotency. Independent opaque checkout tokens protect status access. Link deactivation and
checkout creation lock the same payment-link row, so their order is unambiguous. See
[payment-links.md](payment-links.md).

## Migrations

The Drizzle schema is `apps/api/src/db/schema.ts`; committed SQL and metadata live under
`apps/api/drizzle`. Review both generated SQL and metadata before committing:

```sh
pnpm --filter @flowledger/api db:generate
pnpm --filter @flowledger/api db:migrate
```

Indexes on `checkout_sessions(status, expires_at)` and
`payments(status, fee_status, updated_at)` support bounded background discovery for expiration and
pending-fee synchronization. Recoverable provider operations continue to use
`payment_provider_sessions(status, updated_at)` and `webhook_events(outcome, last_attempt_at)`.

Optional local crypto persistence (migration `0006_local_crypto_payments`) adds:

- `crypto_chain_deployments` — on-chain deployment identity (`flchain_*`) and trusted mUSDC address
- `crypto_payment_intents` — unique receiving address and exact token atomic amount per checkout
- `crypto_transfer_evidence` — unique `(chain_instance_id, tx_hash, log_index)` transfer evidence
- `crypto_submission_intents` — durable demo-funding submission idempotency

These tables never store development signing keys. See [crypto-payments.md](crypto-payments.md).

Financial insights snapshot persistence (migration `0007_financial_insight_snapshots`) adds:

- `financial_insight_snapshots` — merchant-scoped validated deterministic contexts, grounded
  narratives, context fingerprints (`context_schema_version`, `prompt_template_version`),
  `provider_mode`, `model`, `source_data_at`, `generated_at`, `expires_at`, and generation status
  (`pending | ready | failed`), keyed uniquely by `(merchant_id, cache_key)` with cascade delete
  on `merchants`. No raw prompts, conversation histories, or transaction rows are duplicated in
  this table. See [financial-insights.md](financial-insights.md).

Generation is a development action. Migration is an explicit release/development action and is
never part of API or worker startup. Inside Docker, apply committed migrations with:

```sh
docker compose --profile tools run --rm migrate
```

The one-off migration target runs as the non-root `node` user against the Compose-internal
PostgreSQL service. Back up shared data, inspect SQL, and coordinate deployment before migration;
the portfolio project does not provide production rollback automation.

## Integration isolation

Real-infrastructure tests destructively reset the target database's `public` schema. Safety checks
require a database name ending in `_test` and a Redis URL with a positive, non-default DB index:

```sh
TEST_DATABASE_URL=postgresql://flowledger:flowledger_dev@127.0.0.1:5432/flowledger_test \
TEST_REDIS_URL=redis://127.0.0.1:6379/1 \
CRYPTO_RPC_URL=http://127.0.0.1:8545 \
SESSION_SECRET=test-only-session-secret-at-least-32-characters \
pnpm test:integration
```

Crypto integration coverage requires a reachable local Anvil endpoint and a built MockUSDC
artifact (`packages/contracts/out`).

Never reuse development, staging, or production targets for this command.
