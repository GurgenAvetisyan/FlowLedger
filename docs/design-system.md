# FlowLedger design system

The Phase 2 frontend foundation uses semantic HSL tokens in `apps/web/src/index.css`. Tailwind maps
those tokens to purpose-based utilities, so components should use names such as `background`,
`foreground`, `muted`, `accent`, `destructive`, `success`, and `warning` rather than fixed colors.
Light and dark values must preserve the same semantic meaning.

Core tokens include background, surface, foreground, muted foreground, border, primary, success,
warning, error, and focus. Five chart tokens provide a restrained categorical palette. Radius tokens
cover small controls through cards, while card and overlay shadows separate elevation from color.

## Typography and spacing

Inter weights 400, 500, and 600 are bundled by `@fontsource/inter`; no remote font request is made.
The system sans-serif stack is retained as a fallback. Page titles use one `h1`; cards and sections
use ordered `h2`/`h3` headings. Controls maintain an approximately 44px touch target by default.
Financial values use tabular numerals.

## Themes

The theme selector supports light, dark, and system modes. The explicit preference is stored under
`flowledger-theme` in local storage. System mode follows `prefers-color-scheme`, including changes
made while the application is open.

## Components

- `components/ui` contains low-level controls and Radix-backed overlays.
- `components/layout` contains the responsive application shell.
- `components/dashboard` contains dashboard-only visualizations.
- `components/shared.tsx` contains product-level display primitives such as `PageHeader`,
  `MetricCard`, `PaymentStatusBadge`, and `CurrencyDisplay`.

Use the shared `Button`, `Input`, `Card`, `Badge`, `Avatar`, dropdown menu, `Dialog`, `Sheet`,
`Tooltip`, `Skeleton`, `Separator`, table, tabs, and feedback states before introducing another
primitive. Dialog, sheet, menu, tabs, avatar, separator, and tooltip behavior is delegated to Radix
for keyboard and focus handling.

## Responsive layout

The interface is designed mobile-first. The supported verification widths are 375px for mobile,
768px for tablet, 1024px for desktop, and 1440px for large desktop. The persistent sidebar begins
at 1024px; smaller layouts use a focus-managed navigation sheet. Metric cards move from one to two
and then four columns. Wide transaction data remains in a labelled, horizontally scrollable table
without forcing page-level overflow.

## Accessibility

Visible focus rings use the semantic ring token. Icon-only controls require accessible names.
Animations honor `prefers-reduced-motion`. Charts require a title, description, and equivalent
text data. Tables must include captions and proper headers. Status changes use `role="status"` or
`role="alert"` without relying on color alone.

## Financial display

Mock and future monetary values are represented as integer minor units. `CurrencyDisplay` is the
single formatting boundary for those values. Demo content is deterministic and must remain clearly
identified as sandbox data; it does not imply implemented payment behavior.

All dashboard values live in `apps/web/src/lib/dashboard-data.ts`. They are fictional, static,
network-independent, and must never be treated as records returned by a business API.
