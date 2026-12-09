/**
 * Collapse request paths into low-cardinality route templates for metrics labels.
 * Never include merchant IDs, tokens, emails, or other high-cardinality identifiers.
 */
export function normalizeHttpRoute(method: string, rawPath: string): string {
  const pathOnly = (rawPath.split("?")[0] ?? "/").replace(/\/{2,}/g, "/");
  const normalizedMethod = method.toUpperCase();

  const replacements: Array<[RegExp, string]> = [
    [/^\/api\/v1\/health$/u, "/api/v1/health"],
    [/^\/api\/v1\/ready$/u, "/api/v1/ready"],
    [/^\/metrics$/u, "/metrics"],
    [/^\/api\/v1\/auth\/[^/]+$/u, "/api/v1/auth/:action"],
    [
      /^\/api\/v1\/merchants\/[^/]+\/payment-links(?:\/[^/]+)?$/u,
      "/api/v1/merchants/:id/payment-links",
    ],
    [/^\/api\/v1\/merchants\/[^/]+\/payments(?:\/[^/]+)?$/u, "/api/v1/merchants/:id/payments"],
    [/^\/api\/v1\/merchants\/[^/]+\/customers(?:\/.*)?$/u, "/api/v1/merchants/:id/customers"],
    [/^\/api\/v1\/merchants\/[^/]+\/crypto(?:\/.*)?$/u, "/api/v1/merchants/:id/crypto"],
    [/^\/api\/v1\/merchants\/[^/]+\/insights(?:\/.*)?$/u, "/api/v1/merchants/:id/insights"],
    [/^\/api\/v1\/merchants\/[^/]+\/settings$/u, "/api/v1/merchants/:id/settings"],
    [/^\/api\/v1\/merchants\/[^/]+$/u, "/api/v1/merchants/:id"],
    [
      /^\/api\/v1\/public\/payment-links\/[^/]+(?:\/checkout)?$/u,
      "/api/v1/public/payment-links/:token",
    ],
    [
      /^\/api\/v1\/public\/checkout\/[^/]+\/(?:status|refresh)$/u,
      "/api/v1/public/checkout/:token/:action",
    ],
    [/^\/api\/v1\/public\/crypto\/checkout\/[^/]+$/u, "/api/v1/public/crypto/checkout/:session"],
    [
      /^\/api\/v1\/simulator\/sessions\/[^/]+\/scenarios$/u,
      "/api/v1/simulator/sessions/:id/scenarios",
    ],
    [/^\/api\/v1\/webhooks\/[^/]+$/u, "/api/v1/webhooks/:provider"],
    [/^\/api\/v1\/operations(?:\/.*)?$/u, "/api/v1/operations"],
  ];

  for (const [pattern, template] of replacements) {
    if (pattern.test(pathOnly)) {
      return `${normalizedMethod} ${template}`;
    }
  }

  if (pathOnly.startsWith("/api/v1/")) {
    return `${normalizedMethod} /api/v1/*`;
  }
  return `${normalizedMethod} /*`;
}

export function statusClass(statusCode: number): "2xx" | "3xx" | "4xx" | "5xx" | "other" {
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}
