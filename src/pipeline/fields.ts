import { z } from "zod";
import type { Config } from "../config/index.js";
import type { Catalog, Entity } from "../paperless/client.js";

export const openKinds = [
  "string",
  "longtext",
  "url",
  "date",
  "monetary",
  "integer",
  "float",
] as const;
export type OpenKind = (typeof openKinds)[number];
/** A value that has to be read from the text. */
export interface OpenField {
  field: string;
  kind: OpenKind;
  description: string;
  customFieldId?: number;
}
/** Custom fields that apply to the document type, straight from the Paperless catalog. */
export function customFields(config: Config, catalog: Catalog, typeName?: string): Entity[] {
  return catalog.custom_fields.filter(({ name }) => {
    const rule = config.fields[name];
    if (rule?.ignore) return false;
    return !rule?.documentTypes || (typeName && rule.documentTypes.includes(typeName));
  });
}
export const describe = (config: Config, name: string) =>
  config.fields[name]?.description ?? `Custom field "${name}"`;

export function openFields(config: Config, catalog: Catalog, typeName?: string): OpenField[] {
  return customFields(config, catalog, typeName).flatMap((entity) => {
    const kind = openKinds.find((entry) => entry === entity.data_type);
    if (!kind) return [];
    return [
      {
        field: `custom:${entity.name}`,
        kind,
        description: describe(config, entity.name),
        customFieldId: entity.id,
      },
    ];
  });
}
/** Schema of one answer. Every key is required and may be null, as strict mode demands. */
export function answerSchema({ kind, description }: OpenField) {
  const numeric = kind === "integer" ? z.int() : z.number();
  const value = kind === "integer" || kind === "float" ? numeric : z.string();
  return z
    .strictObject({ value: value.nullable(), quote: z.string().nullable() })
    .describe(description);
}
