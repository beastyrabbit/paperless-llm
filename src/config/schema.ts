import { z } from "zod";

const url = z.url().refine((value) => {
  const parsed = new URL(value);
  return (
    ["http:", "https:"].includes(parsed.protocol) &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash
  );
}, "Use an HTTP(S) URL without credentials, query, or fragment");
const probability = z.number().min(0).max(1);
const thresholds = z
  .object({
    documentType: probability.default(0.9),
    storagePath: probability.default(0.9),
    tag: probability.default(0.9),
    customField: probability.default(0.9),
    semanticCheck: probability.default(0.9),
  })
  .strict();
const route = z.enum(["cloud", "local"]);
const model = z
  .object({
    baseUrl: url,
    /** Reads the documents and searches the sender. A small model is enough. */
    model: z.string().min(1),
    /** Decides about new types and senders, corrections and doubtful values. */
    checkModel: z.string().min(1).optional(),
  })
  .strict();
const fieldRule = z
  .object({
    /** Tells the model what belongs in the field. The field name is used without it. */
    description: z.string().min(1).optional(),
    /** Limits the field to these document types. */
    documentTypes: z.array(z.string().min(1)).min(1).optional(),
    ignore: z.boolean().default(false),
  })
  .strict();

export const configSchema = z
  .object({
    paperless: z
      .object({
        url,
        externalUrl: url.optional(),
        requestTimeoutMs: z.number().int().positive().default(30_000),
      })
      .strict(),
    /** The model that chooses among existing values. It reads the documents, so nothing is assumed. */
    decision: z
      .object({
        url,
        model: z.string().min(1),
        /** How sure the model must be. Starting values: `calibrate` shows how often it is right. */
        thresholds: thresholds.prefault({}),
      })
      .strict(),
    llm: z
      .object({
        defaultProvider: route.default("cloud"),
        cloud: model,
        local: model,
        maxJsonRepairRetries: z.number().int().min(0).max(1).default(1),
      })
      .strict(),
    tags: z
      .object({
        requested: z.string().default("ai:requested"),
        /** Set by version 1.0.0. It is only removed. */
        review: z.string().default("ai:review"),
        failed: z.string().default("ai:failed"),
        curated: z.record(z.string(), z.string()).default({}),
        /** Tags the service never sets. */
        ignore: z.array(z.string()).default([]),
      })
      .strict()
      .default({
        requested: "ai:requested",
        review: "ai:review",
        failed: "ai:failed",
        curated: {},
        ignore: [],
      }),
    /** Names of the archive owner. They are never the sender of a document. */
    owner: z
      .object({ names: z.array(z.string().min(1)).default([]) })
      .strict()
      .default({ names: [] }),
    /** Rules for Paperless custom fields, by field name. Fields without a rule are filled too. */
    fields: z.record(z.string(), fieldRule).default({}),
    documentLinks: z
      .object({
        enabled: z.boolean().default(false),
        intervalDays: z.number().int().min(1).max(365).default(7),
        /** Document-link field name to the fields whose numbers connect documents. */
        fields: z
          .record(
            z.string(),
            z
              .object({
                matchFields: z.array(z.string().min(1)).min(1),
                minLength: z.number().int().min(4).default(6),
                maxGroupSize: z.number().int().min(2).max(100).default(10),
              })
              .strict(),
          )
          .default({}),
      })
      .strict()
      .default({ enabled: false, intervalDays: 7, fields: {} }),
    polling: z
      .object({
        enabled: z.boolean().default(false),
        intervalMs: z.number().int().positive().default(30_000),
        leaseDurationMs: z.number().int().min(1000).default(300_000),
        batchSize: z.number().int().positive().default(20),
      })
      .strict()
      .default({
        enabled: false,
        intervalMs: 30_000,
        leaseDurationMs: 300_000,
        batchSize: 20,
      }),
    server: z
      .object({
        port: z.number().int().min(1).max(65535).default(3765),
        host: z.string().default("0.0.0.0"),
        allowedHosts: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .default({ port: 3765, host: "0.0.0.0", allowedHosts: [] }),
  })
  .strict()
  .superRefine((config, context) => {
    const services = [config.tags.requested, config.tags.review, config.tags.failed];
    if (new Set(services).size !== 3 || services.some((name) => name in config.tags.curated)) {
      context.addIssue({
        code: "custom",
        message: "Service tags must be distinct and cannot be curated",
      });
    }
  });

export type Config = z.infer<typeof configSchema>;
export type Route = z.infer<typeof route>;
