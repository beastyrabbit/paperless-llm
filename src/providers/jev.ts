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
const answerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("noul"), noul: probability }),
  z.object({ type: z.literal("choice"), choice: z.string(), confidence: probability }),
]);
const responseSchema = z.object({
  model: z.string(),
  answers: z.record(z.string(), answerSchema),
  usage: usageSchema,
});
export type Usage = z.infer<typeof usageSchema>;
export type JevQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string };
/** A yes/no answer has the value "yes" or "no". */
export interface Decision {
  value: string;
  confidence: number;
}
/** The API accepts at most this many options for one choice. */
export const MAX_OPTIONS = 255;

function decision(
  name: string,
  question: JevQuestion,
  answers: z.infer<typeof responseSchema>["answers"],
): Decision {
  const answer = answers[name];
  if (answer?.type === "noul" && question.type === "noul")
    return {
      value: answer.noul >= 0.5 ? "yes" : "no",
      confidence: Math.max(answer.noul, 1 - answer.noul),
    };
  if (answer?.type === "choice" && question.type === "choice") {
    if (!(answer.choice in question.criteria)) throw new Error("Jev returned an unknown choice");
    return { value: answer.choice, confidence: answer.confidence };
  }
  throw new Error("Jev answer does not match question");
}

export class JevClient {
  constructor(
    readonly config: Config["jev"],
    private readonly key: string,
    private readonly request: typeof fetch = fetch,
    private readonly account: (usage: Usage) => void = () => {},
  ) {}
  withAccounting(account: (usage: Usage) => void) {
    return new JevClient(this.config, this.key, this.request, account);
  }
  /** Asks everything about one text in a single request. The questions do not see each other. */
  async decide(
    state: string,
    questions: Record<string, JevQuestion>,
  ): Promise<Record<string, Decision>> {
    for (const question of Object.values(questions)) {
      const options = question.type === "choice" ? Object.keys(question.criteria).length : 1;
      if (options < 1 || options > MAX_OPTIONS)
        throw new Error(`Jev choice requires 1..${MAX_OPTIONS} options`);
    }
    const response = responseSchema.parse(
      await fetchJson(
        this.request,
        this.config.apiBaseUrl,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: this.config.model, state, questions }),
        },
        "Jev",
      ),
    );
    this.account(response.usage);
    return Object.fromEntries(
      Object.entries(questions).map(([name, question]) => [
        name,
        decision(name, question, response.answers),
      ]),
    );
  }
}
