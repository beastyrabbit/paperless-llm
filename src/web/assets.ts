import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Hono } from "hono";

const file = (path: string) => new URL(`./public/${path}`, import.meta.url);
const htmx = existsSync(file("htmx.min.js"))
  ? file("htmx.min.js")
  : createRequire(import.meta.url).resolve("htmx.org/dist/htmx.min.js");

function serve(app: Hono, path: string, source: URL | string, type: string, cache: string) {
  app.get(path, (c) => {
    c.header("Content-Type", type);
    c.header("Cache-Control", cache);
    return c.body(new Uint8Array(readFileSync(source)));
  });
}
export function serveAssets(app: Hono) {
  const revalidate = "public, max-age=0, must-revalidate";
  serve(app, "/assets/styles.css", file("styles.css"), "text/css; charset=utf-8", revalidate);
  serve(app, "/assets/htmx.min.js", htmx, "text/javascript; charset=utf-8", revalidate);
  for (const name of readdirSync(file("fonts/")).filter((entry) => entry.endsWith(".woff2")))
    serve(
      app,
      `/assets/fonts/${name}`,
      file(`fonts/${name}`),
      "font/woff2",
      "public, max-age=86400",
    );
}
