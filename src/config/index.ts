import { readFileSync } from "node:fs";
import { parse, YAMLParseError } from "yaml";
import { sha256 } from "../util.js";
import { configSchema } from "./schema.js";

export type { Config, Route } from "./schema.js";
export interface Secrets {
  paperlessToken?: string;
  decisionApiKey?: string;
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
  // Dropping "document" silently would start writing fields that used to wait for a person.
  if (raw?.stagingMode === "document")
    throw new Error("stagingMode: document is no longer supported; remove the key to continue");
  if (raw?.documentTypes && Object.keys(raw.documentTypes).length)
    throw new Error("documentTypes is no longer supported; move the field rules to fields");
  drop(raw, "documentTypes", "documentTypes");
  drop(raw, "stagingMode", "stagingMode");
  drop(raw, "ocr", "ocr");
  // Documents must not go to another provider only because of an upgrade.
  if (raw?.jev && !raw.decision)
    throw new Error("jev is no longer supported; configure decision with its url and model");
  drop(raw, "jev", "jev");
  drop(raw?.polling, "maxAttempts", "polling.maxAttempts");
  return { raw, retired };
}
export function parseConfig(value: unknown) {
  const { raw, retired } = dropRetiredKeys(value);
  const config = configSchema.parse(raw);
  return { config, configHash: sha256(canonical(config)), retired };
}
/** The message of the parser quotes the line, which may hold a password. */
function readYaml(text: string): unknown {
  try {
    // Warnings would quote it as well.
    return parse(text, { logLevel: "error" });
  } catch (error) {
    const line = error instanceof YAMLParseError ? error.linePos?.[0].line : undefined;
    const place = line ? `, see line ${line}` : "";
    throw new Error(`the configuration is not valid YAML${place}`);
  }
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const { retired, ...loaded } = parseConfig(
    readYaml(readFileSync(env.PAPERLESS_LLM_CONFIG ?? "./config.yaml", "utf8")),
  );
  if (retired.length)
    console.warn(
      `Ignoring retired configuration keys: ${retired.join(", ")}. Remove them; the next release rejects them.`,
    );
  const secrets: Secrets = {
    paperlessToken: env.PAPERLESS_TOKEN,
    decisionApiKey: env.DECISION_API_KEY,
    llmApiKey: env.LLM_API_KEY,
    localLlmApiKey: env.LOCAL_LLM_API_KEY,
  };
  if (!secrets.paperlessToken) throw new Error("PAPERLESS_TOKEN is required");
  if (loaded.config.polling.enabled && !secrets.decisionApiKey)
    throw new Error("DECISION_API_KEY is required when polling is enabled");
  return { ...loaded, secrets };
}
