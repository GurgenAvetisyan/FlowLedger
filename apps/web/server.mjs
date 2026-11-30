import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { extname, resolve, sep } from "node:path";

const root = resolve("/app/dist");
const port = Number(process.env.WEB_PORT ?? 4173);
const apiTarget = new URL(process.env.API_TARGET ?? "http://api:3001");

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("WEB_PORT must be a valid TCP port");
}
if (apiTarget.protocol !== "http:" && apiTarget.protocol !== "https:") {
  throw new Error("API_TARGET must use http: or https:");
}

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
]);

function setSecurityHeaders(response) {
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  );
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
}

async function selectFile(requestUrl) {
  const url = new URL(requestUrl, "http://localhost");
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  const candidate = resolve(root, `.${pathname}`);

  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    return undefined;
  }

  try {
    if ((await stat(candidate)).isFile()) return candidate;
  } catch {
    // Client-side routes fall back to the application entry point.
  }

  return resolve(root, "index.html");
}

function proxyApi(request, response) {
  const target = new URL(request.url ?? "/api", apiTarget);
  const requestUpstream = target.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = { ...request.headers };
  delete headers.connection;
  delete headers.host;
  const upstreamRequest = requestUpstream(
    target,
    {
      method: request.method,
      headers: { ...headers, host: target.host },
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    },
  );

  upstreamRequest.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstreamRequest);
}

const server = createServer(async (request, response) => {
  const requestUrl = new URL(request.url ?? "/", "http://localhost");
  if (requestUrl.pathname === "/api" || requestUrl.pathname.startsWith("/api/")) {
    proxyApi(request, response);
    return;
  }

  setSecurityHeaders(response);

  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end();
    return;
  }

  try {
    const file = await selectFile(request.url ?? "/");
    if (!file) {
      response.writeHead(400);
      response.end();
      return;
    }

    const metadata = await stat(file);
    response.writeHead(200, {
      "Cache-Control":
        extname(file) === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
      "Content-Length": metadata.size,
      "Content-Type": contentTypes.get(extname(file)) ?? "application/octet-stream",
    });

    if (request.method === "HEAD") {
      response.end();
      return;
    }

    const stream = createReadStream(file);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  } catch {
    response.writeHead(500);
    response.end();
  }
});

server.listen(port, "0.0.0.0");

function shutdown() {
  server.close(() => {
    process.exitCode = 0;
  });
  setTimeout(() => server.closeAllConnections(), 5_000).unref();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
