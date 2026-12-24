import type { Context as HttpContext, Next } from "hono";
import type { Config } from "../config/index.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Protects against DNS rebinding: only known host names may address the service. */
function hostAllowed(host: string, config: Config["server"]) {
  let hostname: string;
  try {
    const parsed = new URL(`http://${host}`);
    if (parsed.host.toLowerCase() !== host.toLowerCase()) return false;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  const allowed = config.allowedHosts.map((entry) => entry.toLowerCase());
  if (!allowed.length) return LOOPBACK.has(hostname);
  return allowed.includes(host.toLowerCase()) || allowed.includes(hostname);
}
function originOf(c: HttpContext): string | undefined {
  const origin = c.req.header("origin");
  if (origin) return origin;
  const referer = c.req.header("referer") ?? "";
  return URL.canParse(referer) ? new URL(referer).origin : undefined;
}
function sameOrigin(c: HttpContext, host: string) {
  const target = new URL(c.req.url);
  target.host = host;
  const protocol = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  if (protocol === "https" || protocol === "http") target.protocol = `${protocol}:`;
  return originOf(c) === target.origin && c.req.header("sec-fetch-site") !== "cross-site";
}
export const guard = (config: Config["server"]) => async (c: HttpContext, next: Next) => {
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("Cache-Control", "no-store");
  const host = c.req.header("host") ?? new URL(c.req.url).host;
  const probe = c.req.method === "GET" && c.req.path === "/health";
  if (!probe && !hostAllowed(host, config)) return c.text("Host is not allowed.", 403);
  if (!["GET", "HEAD"].includes(c.req.method) && !sameOrigin(c, host))
    return c.text("Same-origin request required.", 403);
  await next();
};
