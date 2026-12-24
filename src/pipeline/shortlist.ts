import type { Entity } from "../paperless/client.js";
import { MAX_OPTIONS } from "../providers/decisions.js";

/** Compares names without accents, punctuation and, unless they matter, legal forms. */
export function normalize(value: string, keepLegalForm = false): string {
  const plain = value
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "");
  return (keepLegalForm ? plain : plain.replace(/\b(gmbh|ag|ug|e\.?\s?v\.?|kg|mbh|co)\b/g, " "))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}
/** Muster GmbH and Muster AG are two senders, so a decision about one says nothing about the other. */
export const proposalKey = (kind: string, name: string) => `new:${kind}:${normalize(name, true)}`;
export function trigrams(value: string): Set<string> {
  const text = `  ${normalize(value)}  `;
  return new Set(
    Array.from({ length: Math.max(0, text.length - 2) }, (_, i) => text.slice(i, i + 3)),
  );
}
export function similarity(a: string, b: string) {
  const x = trigrams(a),
    y = trigrams(b);
  const intersection = [...x].filter((value) => y.has(value)).length;
  return (2 * intersection) / Math.max(1, x.size + y.size);
}
const containsWords = (text: string, words: string) =>
  Boolean(words) && ` ${text} `.includes(` ${words} `);

/** Names that sound alike, most similar first. */
export function nearest(name: string, entities: Entity[], limit = 5): Entity[] {
  return entities
    .map((entity) => ({ entity, score: similarity(name, entity.name) }))
    .filter(({ score }) => score >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entity }) => entity);
}
/** All entities as long as they fit into one question, otherwise those the text points to. */
export function options(text: string, entities: Entity[], limit = MAX_OPTIONS - 2): Entity[] {
  if (entities.length <= limit) return entities;
  const normalized = normalize(text);
  const tokens = new Set(normalized.split(" "));
  return entities
    .map((entity) => {
      const name = normalize(entity.name);
      const words = name.split(" ");
      const overlap = words.filter((word) => tokens.has(word)).length / Math.max(words.length, 1);
      return { entity, score: containsWords(normalized, name) ? 2 : overlap };
    })
    .sort((a, b) => b.score - a.score || a.entity.id - b.entity.id)
    .slice(0, limit)
    .map(({ entity }) => entity);
}
