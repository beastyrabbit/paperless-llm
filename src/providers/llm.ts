import { z } from "zod";
import type { Config, Secrets } from "../config/index.js";
import { endpoint, fetchJson } from "../util.js";

const toolCall = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({ name: z.string(), arguments: z.string() }),
});
const answerMessage = z.object({
  content: z.string().nullish(),
  refusal: z.string().nullish(),
  tool_calls: z.array(toolCall).nullish(),
});
const completionSchema = z.object({
  choices: z
    .array(z.object({ finish_reason: z.string().nullish(), message: answerMessage }))
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      total_tokens: z.number().optional(),
    })
    .optional(),
});
type ToolCall = z.infer<typeof toolCall>;
type Message =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: string | null; tool_calls: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
/** `normal` does the work, `check` decides where that is not enough. */
export type Role = "normal" | "check";
export interface Tool {
  name: string;
  description: string;
  parameters: z.ZodType;
}
const TIMEOUT_MS = 300_000;
const jsonSchema = (schema: z.ZodType) => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema);
  return rest;
};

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
    role: Role = "normal",
  ): Promise<T> {
    const response_format = {
      type: "json_schema",
      json_schema: { name, strict: true, schema: jsonSchema(schema) },
    };
    const messages: Message[] = [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
    for (let attempt = 0; ; attempt++) {
      const { content } = await this.complete(role, { messages, response_format });
      const parsed = schema.safeParse(parseJsonText(content ?? ""));
      if (parsed.success) return parsed.data;
      if (attempt === this.config.maxJsonRepairRetries)
        throw new Error("The language model did not return the requested structure");
      messages.push(
        { role: "assistant", content: content ?? "" },
        {
          role: "user",
          content:
            "Repair the previous JSON to match the schema exactly. Do not add facts or new values.",
        },
      );
    }
  }
  /**
   * Lets the model use tools until `handle` accepts its answer. `handle` returns the result of a
   * tool as text, or the final value. The last round only offers the tool that ends the loop.
   */
  async withTools<T>(
    tools: Tool[],
    final: string,
    system: string,
    user: string,
    handle: (tool: string, input: unknown) => { reply: string } | { done: T },
    { role = "normal", rounds = 8 }: { role?: Role; rounds?: number } = {},
  ): Promise<T> {
    const messages: Message[] = [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
    const functions = tools.map(({ name, description, parameters }) => ({
      type: "function",
      function: { name, description, strict: true, parameters: jsonSchema(parameters) },
    }));
    for (let round = 1; round <= rounds; round++) {
      const last = { type: "function", function: { name: final } };
      const answer = await this.complete(role, {
        messages,
        tools: functions,
        tool_choice: round === rounds ? last : "required",
        parallel_tool_calls: false,
      });
      const calls = answer.tool_calls ?? [];
      if (!calls.length) {
        messages.push(
          { role: "assistant", content: answer.content ?? "" },
          { role: "user", content: `Use a tool. End with ${final}.` },
        );
        continue;
      }
      messages.push({ role: "assistant", content: answer.content ?? null, tool_calls: calls });
      for (const call of calls) {
        const result = runTool(tools, call, handle);
        if ("done" in result) return result.done;
        messages.push({ role: "tool", tool_call_id: call.id, content: result.reply });
      }
    }
    throw new Error("The language model did not return the requested structure");
  }
  private async complete(role: Role, body: Record<string, unknown>) {
    const route = this.config.defaultProvider;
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
            model: (role === "check" && target.checkModel) || target.model,
            ...body,
          }),
        },
        "LLM",
        TIMEOUT_MS,
      ),
    );
    this.account({ role, ...response.usage });
    const [choice] = response.choices;
    if (!choice || choice.message.refusal)
      throw new Error("The language model refused the document");
    if (choice.finish_reason === "length")
      throw new Error("The answer of the language model was cut off");
    return choice.message;
  }
}
function runTool<T>(
  tools: Tool[],
  call: ToolCall,
  handle: (tool: string, input: unknown) => { reply: string } | { done: T },
) {
  const { name, arguments: input } = call.function;
  const parsed = tools
    .find((tool) => tool.name === name)
    ?.parameters.safeParse(parseJsonText(input));
  if (!parsed) return { reply: `Error: there is no tool ${name}` };
  if (!parsed.success) return { reply: "Error: the arguments do not match the schema" };
  return handle(name, parsed.data);
}
function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
