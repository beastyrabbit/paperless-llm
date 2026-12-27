import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

export const now = () => new Date().toISOString();
export const id = () => randomUUID();
export const sha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const json = (value: unknown) => JSON.stringify(value);
export const parseJson = <T>(value: string | null, fallback: T): T =>
  value === null ? fallback : (JSON.parse(value) as T);
export const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const empty = (value: unknown) =>
  value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

/** The message to keep. Schema errors name keys of the answer, which can hold document text. */
export function safeMessage(error: unknown, fallback: string) {
  if (error instanceof z.ZodError) return "A service gave an answer of another form than expected";
  return error instanceof Error ? error.message.slice(0, 300) : fallback;
}
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly service: string,
  ) {
    super(`${service}: HTTP ${status}`);
  }
  get transient() {
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }
  /** The account or key of a provider is the problem, not the request. */
  get account() {
    return this.service !== "Paperless" && [401, 402, 403].includes(this.status);
  }
}

export class NetworkError extends Error {
  constructor(service: string) {
    super(`${service}: request failed or timed out`);
  }
}

/** Whether each service answered last time, and since when that has been the case. */
export const health = new Map<string, { ok: boolean; since: string }>();
function noteHealth(service: string, ok: boolean) {
  if (health.get(service)?.ok !== ok) health.set(service, { ok, since: now() });
}
export async function fetchJson(
  request: typeof fetch,
  url: string | URL,
  init: RequestInit,
  service: string,
  timeoutMs = 60_000,
): Promise<unknown> {
  let response: Response;
  try {
    response = await request(url, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch {
    noteHealth(service, false);
    throw new NetworkError(service);
  }
  // A rejected request still proves that the service is there. A rejected key does not help.
  noteHealth(service, response.status < 500 && ![401, 402, 403].includes(response.status));
  if (!response.ok) {
    await response.body?.cancel();
    // Provider bodies can contain document text or credentials. Never persist them in errors.
    throw new HttpError(response.status, service);
  }
  if (response.status === 204) return null;
  let body: string;
  try {
    body = await response.text();
  } catch {
    noteHealth(service, false);
    throw new NetworkError(service);
  }
  try {
    return JSON.parse(body);
  } catch {
    // The message of the parser quotes the answer.
    throw new Error(`${service}: the answer is not JSON`);
  }
}

export function endpoint(base: string, path: string): string {
  return `${base.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}
