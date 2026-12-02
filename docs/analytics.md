# Merchant analytics

`GET /api/v1/merchants/:merchantId/dashboard` returns USD analytics for an authorized active
merchant. It accepts `7d`, `30d`, and `90d` presets or explicit `start` and `end` dates up to 90
days. Intervals use UTC and are half-open: the start is included and the end is excluded.

## Metric definitions

- **Gross revenue:** successful payment amounts whose `succeeded_at` falls in the interval.
- **Net revenue:** gross revenue minus fees on those successful payments.
- **Processing fees:** fees on successful payments counted as revenue.
- **Total payments:** payments whose `created_at` falls in the interval.
- **Status counts:** current status for the cohort created in the interval. Pending includes
  `pending` and `processing`.
- **Success rate:** succeeded divided by succeeded plus failed for the created-at cohort. Pending,
  processing, and expired payments are excluded. The value is `null` when the denominator is zero.
- **Previous period:** the immediately preceding interval of equal duration. Percentage change is
  `null` when the previous value is zero, avoiding an infinite or misleading percentage.
- **Daily revenue:** successful amount grouped by UTC completion day; missing dates are returned as
  exact zero values.
- **Payment-method distribution:** successful payments grouped by method and completion interval
  (`card`, `crypto`, and other recorded methods).

Created-at transaction metrics and succeeded-at revenue metrics intentionally answer different
questions. A payment created before the selected interval but completed inside it contributes to
revenue, not to the interval's created-at cohort. Pending crypto payments and mismatched on-chain
transfers do not increase gross revenue. Confirmed local crypto payments contribute exactly once
after required confirmations. Crypto `fee_status=not_applicable` means native gas is excluded from
USD fee and net-revenue fee deductions. Post-confirmation chain invalidation marks investigation
metadata without automatically reversing historical succeeded totals; see
[crypto-payments.md](crypto-payments.md).

## Correctness and query design

PostgreSQL performs sums, filtered counts, date grouping, and method grouping. Monetary aggregates
remain `bigint` and are serialized as decimal strings. All aggregate queries apply the same
merchant, membership, active-merchant, currency, and interval constraints. Dashboard reads run in
a read-only repeatable-read transaction so summary, series, distribution, and recent rows share a
coherent snapshot.

The revenue index begins with merchant and currency and includes completion time. Creation-time,
status, and stable-pagination indexes support cohort counts and recent records. The API fills the
bounded date series after PostgreSQL aggregation; it does not load all payments into application
memory and performs no per-payment follow-up query.

Redis caching is intentionally absent on the synchronous `/dashboard` path so direct PostgreSQL
reads preserve straightforward authorization and consistency. The Financial Insights surface
(`GET /api/v1/merchants/:merchantId/insights`) reuses these exact metric definitions and interval
semantics while adding tenant-scoped Redis snapshot caching, rolling 28-day Median/MAD daily
anomaly baselines, and explainable rules/optional LLM narration; see
[financial-insights.md](financial-insights.md).

## Known limitations

Analytics currently support USD only, use current payment status rather than historical
as-of-status reconstruction, and do not account for refunds, disputes, settlement timing, tax, or
foreign exchange. Sandbox seed records are fictional. Stripe test-mode successes count only after
authoritative provider confirmation, and net revenue stays incomplete while fee data remains
pending.
