import { z } from "zod";
import type { Config } from "../config/index.js";
import { fetchJson } from "../util.js";

const probability = z.number().min(0).max(1);
export const usageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative().optional().default(0),
    cost: z.number().nonnegative().optional(),
  })
  .passthrough();
const answerSchema = z.union([
  z.object({ type: z.literal("noul"), noul: probability }),
  z.object({
    type: z.literal("choice"),
    choice: z.string(),
    confidence: probability.nullish(),
    probabilities: z.record(z.string(), probability).nullish(),
  }),
  // The model declined this question. The others are still answered.
  z.object({ type: z.literal("refusal") }),
]);
const responseSchema = z.object({
  model: z.string(),
  answers: z.record(z.string(), answerSchema),
  usage: usageSchema,
});
export type Usage = z.infer<typeof usageSchema>;
export type DecisionQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string };
/** A yes/no answer has the value "yes" or "no". */
export interface Decision {
  value: string;
  confidence: number;
}
/** Gemini Decision accepts 2 to 255 options for one choice. */
export const MAX_OPTIONS = 255;

/** Undefined for a question the model did not answer. */
function decision(
  question: DecisionQuestion,
  answer?: z.infer<typeof answerSchema>,
): Decision | undefined {
  if (!answer || answer.type === "refusal") return;
  if (answer.type === "noul" && question.type === "noul")
    return {
      value: answer.noul >= 0.5 ? "yes" : "no",
      confidence: Math.max(answer.noul, 1 - answer.noul),
    };
  if (answer.type === "choice" && question.type === "choice") {
    const { choice, confidence, probabilities } = answer;
    if (!(choice in question.criteria))
      throw new Error("The decision model returned an unknown choice");
    return { value: choice, confidence: confidence ?? probabilities?.[choice] ?? 0 };
  }
  throw new Error("The answer of the decision model does not match the question");
}

export class DecisionClient {
  constructor(
    readonly config: Config["decision"],
    private readonly key: string,
    private readonly request: typeof fetch = fetch,
    private readonly account: (usage: Usage) => void = () => {},
  ) {}
  withAccounting(account: (usage: Usage) => void) {
    return new DecisionClient(this.config, this.key, this.request, account);
  }
  /** Asks everything about one text in a single request. The questions do not see each other. */
  async decide(
    state: string,
    questions: Record<string, DecisionQuestion>,
  ): Promise<Record<string, Decision | undefined>> {
    for (const question of Object.values(questions)) {
      if (question.type !== "choice") continue;
      const options = Object.keys(question.criteria).length;
      if (options < 2 || options > MAX_OPTIONS)
        throw new Error(`A choice requires 2 to ${MAX_OPTIONS} options`);
    }
    const response = responseSchema.parse(
      await fetchJson(
        this.request,
        this.config.url,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: this.config.model, state, questions }),
        },
        "Decision",
      ),
    );
    this.account(response.usage);
    return Object.fromEntries(
      Object.entries(questions).map(([name, question]) => [
        name,
        decision(question, response.answers[name]),
      ]),
    );
  }
}
