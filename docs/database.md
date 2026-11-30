# Database

The current schema persists identity and merchant membership data. It does not contain payment,
ledger, transaction, cryptocurrency, or AI tables.

## Schema

```mermaid
erDiagram
  USERS ||--o{ MERCHANT_MEMBERS : has
  MERCHANTS ||--o{ MERCHANT_MEMBERS : includes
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

All three roles currently have identical read permission. No role grants payment or write
capabilities. Repository reads derive merchant access from the authenticated user's membership;
deleting that membership removes read access immediately.

## Migrations

The Drizzle schema is `apps/api/src/db/schema.ts`; committed SQL and metadata live under
`apps/api/drizzle`. Review both generated SQL and metadata before committing:

```sh
pnpm --filter @flowledger/api db:generate
pnpm --filter @flowledger/api db:migrate
```

Generation is a development action. Migration is an explicit release/development action and is
never part of API startup. Inside Docker, apply committed migrations with:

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
SESSION_SECRET=test-only-session-secret-at-least-32-characters \
pnpm test:integration
```

Never reuse development, staging, or production targets for this command.
