import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { sha256 } from "../util.js";
import { type Config, configSchema } from "./schema.js";

export type { Config, Route } from "./schema.js";
export interface Secrets {
  paperlessToken?: string;
  jevApiKey?: string;
  llmApiKey?: string;
  localLlmApiKey?: string;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
// Accepted for one release: v1.0.0 requires `ocr`, so a deployment cannot drop these keys
// before it runs this version.
function dropRetiredKeys(value: unknown) {
  const raw = structuredClone(value) as Record<string, unknown> | null;
  const retired: string[] = [];
  const drop = (parent: unknown, key: string, path: string) => {
    if (!parent || typeof parent !== "object" || !(key in parent)) return;
    delete (parent as Record<string, unknown>)[key];
    retired.push(path);
  };
  // Dropping "document" silently would start writing fields that used to wait for review.
  if (raw?.stagingMode === "document")
    throw new Error("stagingMode: document is no longer supported; remove the key to continue");
  if (raw?.documentTypes && Object.keys(raw.documentTypes).length)
    throw new Error("documentTypes is no longer supported; move the field rules to fields");
  drop(raw, "documentTypes", "documentTypes");
  drop(raw, "stagingMode", "stagingMode");
  drop(raw, "ocr", "ocr");
  const jev = raw?.jev as { thresholds?: unknown } | undefined;
  drop(jev, "shortlistLimit", "jev.shortlistLimit");
  drop(jev?.thresholds, "consolidation", "jev.thresholds.consolidation");
  drop(raw?.polling, "maxAttempts", "polling.maxAttempts");
  return { raw, retired };
}
export function parseConfig(value: unknown) {
  const { raw, retired } = dropRetiredKeys(value);
  const config = configSchema.parse(raw);
  return { config, configHash: sha256(canonical(config)), retired };
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const { retired, ...loaded } = parseConfig(
    parse(readFileSync(env.PAPERLESS_LLM_CONFIG ?? "./config.yaml", "utf8")),
  );
  if (retired.length)
    console.warn(
      `Ignoring retired configuration keys: ${retired.join(", ")}. Remove them; the next release rejects them.`,
    );
  const secrets: Secrets = {
    paperlessToken: env.PAPERLESS_TOKEN,
    jevApiKey: env.JEV_API_KEY,
    llmApiKey: env.LLM_API_KEY,
    localLlmApiKey: env.LOCAL_LLM_API_KEY,
  };
  if (!secrets.paperlessToken) throw new Error("PAPERLESS_TOKEN is required");
  if (loaded.config.polling.enabled && !secrets.jevApiKey)
    throw new Error("JEV_API_KEY is required when polling is enabled");
  return { ...loaded, secrets };
}
export function redactedConfig(config: Config, secrets: Secrets) {
  return {
    ...config,
    credentials: Object.fromEntries(
      Object.entries(secrets).map(([key, value]) => [key, value ? "configured" : "missing"]),
    ),
  };
}
