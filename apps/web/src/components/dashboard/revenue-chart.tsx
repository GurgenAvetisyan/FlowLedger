import type { DashboardMetrics } from "@flowledger/shared";
import { CurrencyDisplay } from "@/components/shared";

const width = 700;
const height = 220;
const horizontalPadding = 64;
const verticalPadding = 20;

export function RevenueChart({
  data,
  currency,
}: {
  data: DashboardMetrics["revenueByDay"];
  currency: string;
}) {
  const amounts = data.map((point) => BigInt(point.grossRevenueMinor));
  const maximum = amounts.reduce((max, value) => (value > max ? value : max), 0n);
  if (data.length === 0 || maximum === 0n) {
    return (
      <div className="grid min-h-52 place-items-center rounded-lg border border-dashed text-sm text-muted-foreground">
        No successful payment revenue in this period.
      </div>
    );
  }
  const coordinates = data.map((point, index) => {
    const x =
      horizontalPadding + (index * (width - horizontalPadding * 2)) / Math.max(data.length - 1, 1);
    const ratio = Number((BigInt(point.grossRevenueMinor) * 10_000n) / maximum) / 10_000;
    const y = height - verticalPadding - ratio * (height - verticalPadding * 2);
    return { x, y };
  });
  const points = coordinates.map(({ x, y }) => `${x},${y}`).join(" ");
  const shortDate = (date: string) =>
    new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(
      new Date(`${date}T00:00:00Z`),
    );
  const axisValue = (line: number) =>
    new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      notation: "compact",
      maximumFractionDigits: 0,
    }).format((maximum * BigInt(3 - line)) / 3n / 100n);
  return (
    <figure>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-auto w-full overflow-visible"
        role="img"
        aria-label="Daily gross revenue"
        aria-describedby="revenue-chart-description"
      >
        <title id="revenue-chart-title">Daily gross revenue</title>
        <desc id="revenue-chart-description">
          Gross revenue from successful payments for each day in the selected UTC period.
        </desc>
        {[0, 1, 2, 3].map((line) => {
          const y = verticalPadding + (line * (height - verticalPadding * 2)) / 3;
          return (
            <g key={line}>
              <line
                x1={horizontalPadding}
                x2={width - horizontalPadding}
                y1={y}
                y2={y}
                className="stroke-border"
                strokeDasharray="4 6"
              />
              <text x="0" y={y + 4} className="fill-muted-foreground text-[11px]">
                {axisValue(line)}
              </text>
            </g>
          );
        })}
        <polyline
          points={points}
          fill="none"
          className="stroke-primary"
          strokeWidth="4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {data.map((point, index) => {
          const coordinate = coordinates[index]!;
          return (
            <circle
              key={point.date}
              cx={coordinate.x}
              cy={coordinate.y}
              r="5"
              className="fill-background stroke-primary"
              strokeWidth="3"
              tabIndex={0}
            >
              <title>
                {shortDate(point.date)}: {point.grossRevenueMinor} minor units
              </title>
            </circle>
          );
        })}
      </svg>
      <div
        className="mt-2 grid text-center text-xs text-muted-foreground"
        style={{ gridTemplateColumns: `repeat(${data.length}, minmax(0, 1fr))` }}
      >
        {data.map((point, index) => (
          <span key={point.date} className={index % Math.ceil(data.length / 7) ? "sr-only" : ""}>
            {shortDate(point.date)}
          </span>
        ))}
      </div>
      <figcaption className="sr-only">
        {data.map((point) => (
          <span key={point.date}>
            {shortDate(point.date)}:{" "}
            <CurrencyDisplay amountMinor={point.grossRevenueMinor} currency={currency} />.{" "}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
