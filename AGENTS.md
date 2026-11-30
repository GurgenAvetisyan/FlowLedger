# FlowLedger Agent Guide

## Scope

Work only within the currently approved phase. Phase 1 is foundation-only: do not introduce
business domains, authentication, payment processing, or AI features. Propose architecture changes
before implementing them and keep the modular-monolith boundary.

## Engineering expectations

- Keep TypeScript strict; do not bypass types with `any`, unchecked casts, or disabled checks.
- Write code comments, documentation, tests, and operational guidance in English.
- Keep browser API calls relative and keep environment access in configuration modules.
- Share transport contracts through `@flowledger/shared` and validate untrusted input at runtime.
- Verify AI-generated changes with relevant static checks, tests, builds, and security audits.
- Report a command as passing only when its successful result was actually observed.
- Never log credentials, connection strings, financial details, or raw dependency errors.

## Financial and tenancy invariants

Future monetary values must use exact decimal or integer-minor-unit representations—never binary
floating point. Every future merchant-owned record and query must enforce merchant isolation at the
data-access boundary, with tests proving cross-merchant access is denied.
