# FlowLedger Agent Guide

## Product and architecture scope

The implemented server-side domains are identity, server-side sessions, CSRF protection, login
rate limiting, users, merchants, merchant memberships, payment records, merchant analytics,
payment links, public checkout initiation, a default local payment simulator, optional Stripe
test-mode Checkout, optional local Anvil crypto checkout with a fictional mUSDC ERC-20, signed
provider webhook reconciliation, and Redis-backed BullMQ background workers for payment
reconciliation, checkout expiration, fee synchronization, and provider recovery. Stripe Connect,
live-mode payments, refunds/payouts, mainnet or public-testnet crypto, real USDC, custody/sweeping,
and AI analysis require separately approved domain designs. Propose architecture changes before
implementing them and preserve the modular-monolith boundary.

## Engineering expectations

- Keep TypeScript strict; do not bypass types with `any`, unchecked casts, or disabled checks.
- Write code comments, documentation, tests, and operational guidance in English.
- Keep browser API calls relative and keep environment access in configuration modules.
- Share transport contracts through `@flowledger/shared` and validate untrusted input at runtime.
- Verify AI-generated changes with relevant static checks, tests, builds, and security audits.
- Report a command as passing only when its successful result was actually observed.
- Never log credentials, connection strings, financial details, or raw dependency errors.

## Financial and tenancy invariants

Monetary values must use exact decimal or integer-minor-unit representations—never binary floating
point. Every merchant-owned record and query must enforce merchant isolation at the data-access
boundary, with tests proving cross-merchant access is denied.

## Professional Repository Standards

- Keep repository content focused on product capabilities, architecture, and engineering decisions.
- Do not include internal implementation phase numbers, task prompts, conversational instructions, or agent implementation reports in source code, documentation, tests, or user-facing text.
- Use capability-based descriptions for implemented and planned functionality.
- Maintain accurate documentation without overstating implemented features.
- Preserve legitimate technical attribution, licensing notices, and required disclosures.
- Review repository hygiene before every commit.
