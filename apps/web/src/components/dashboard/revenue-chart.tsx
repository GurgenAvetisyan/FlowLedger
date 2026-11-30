import { revenueByDay } from "@/lib/dashboard-data";
import { CurrencyDisplay } from "@/components/shared";

const width = 700;
const height = 220;
const padding = 24;
const maximum = Math.max(...revenueByDay.map((point) => point.amountMinor));
const points = revenueByDay
  .map((point, index) => {
    const x = padding + (index * (width - padding * 2)) / (revenueByDay.length - 1);
    const y = height - padding - (point.amountMinor / maximum) * (height - padding * 2);
    return `${x},${y}`;
  })
  .join(" ");

export function RevenueChart() {
  return (
    <figure>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-auto w-full overflow-visible"
        role="img"
        aria-labelledby="revenue-chart-title revenue-chart-description"
      >
        <title id="revenue-chart-title">Sample sandbox revenue over the last seven days</title>
        <desc id="revenue-chart-description">
          Sample daily amounts rise from 1,840 dollars on Monday to 3,780 dollars on Sunday.
        </desc>
        {[0, 1, 2, 3].map((line) => {
          const y = padding + (line * (height - padding * 2)) / 3;
          return (
            <line
              key={line}
              x1={padding}
              x2={width - padding}
              y1={y}
              y2={y}
              className="stroke-border"
              strokeDasharray="4 6"
            />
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
        {revenueByDay.map((point, index) => {
          const [x = "0", y = "0"] = points.split(" ")[index]?.split(",") ?? [];
          return (
            <circle
              key={point.day}
              cx={x}
              cy={y}
              r="5"
              className="fill-background stroke-primary"
              strokeWidth="3"
            />
          );
        })}
      </svg>
      <div className="mt-2 grid grid-cols-7 text-center text-xs text-muted-foreground">
        {revenueByDay.map((point) => (
          <span key={point.day}>{point.day}</span>
        ))}
      </div>
      <figcaption className="sr-only">
        {revenueByDay.map((point) => (
          <span key={point.day}>
            {point.day}: <CurrencyDisplay amountMinor={point.amountMinor} />.{" "}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
