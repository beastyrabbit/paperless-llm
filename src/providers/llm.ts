import { z } from "zod";
import type { Config, Route, Secrets } from "../config/index.js";
import { endpoint, fetchJson } from "../util.js";

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      total_tokens: z.number().optional(),
    })
    .optional(),
});
type Message = { role: "system" | "user" | "assistant"; content: string };
const TIMEOUT_MS = 180_000;

export class LlmClient {
  constructor(
    readonly config: Config["llm"],
    private readonly secrets: Secrets,
    private readonly request: typeof fetch = fetch,
    private readonly account: (usage: unknown) => void = () => {},
  ) {}
  withAccounting(account: (usage: unknown) => void) {
    return new LlmClient(this.config, this.secrets, this.request, account);
  }
  /**
   * Requests an answer in a strict JSON schema. The provider guarantees the shape at best, so the
   * answer is validated here again. Nothing about the shape says that a value is correct.
   */
  async structured<T>(
    name: string,
    schema: z.ZodType<T>,
    system: string,
    user: string,
    route: Route = this.config.defaultProvider,
  ): Promise<T> {
    const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema);
    const messages: Message[] = [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
    for (let attempt = 0; ; attempt++) {
      const content = await this.complete(route, messages, name, jsonSchema);
      const parsed = schema.safeParse(parseJsonText(content));
      if (parsed.success) return parsed.data;
      if (attempt === this.config.maxJsonRepairRetries)
        throw new Error("The language model did not return the requested structure");
      messages.push(
        { role: "assistant", content },
        {
          role: "user",
          content:
            "Repair the previous JSON to match the schema exactly. Do not add facts or new values.",
        },
      );
    }
  }
  private async complete(route: Route, messages: Message[], name: string, schema: unknown) {
    const target = this.config[route];
    const key = route === "local" ? this.secrets.localLlmApiKey : this.secrets.llmApiKey;
    if (route === "cloud" && !key) throw new Error("LLM_API_KEY is required for the cloud route");
    const response = completionSchema.parse(
      await fetchJson(
        this.request,
        endpoint(target.baseUrl, "/chat/completions"),
        {
          method: "POST",
          headers: {
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: target.model,
            messages,
            response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
          }),
        },
        "LLM",
        TIMEOUT_MS,
      ),
    );
    this.account(response.usage ?? {});
    const choice = response.choices[0];
    if (choice?.message.refusal) throw new Error("The language model refused the document");
    if (choice?.finish_reason === "length")
      throw new Error("The answer of the language model was cut off");
    return choice?.message.content ?? "";
  }
}
function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
