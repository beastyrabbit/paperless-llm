import type { Entity } from "../paperless/client.js";

/** Compares names without accents, punctuation and, unless they matter, legal forms. */
export function normalize(value: string, keepLegalForm = false): string {
  const plain = value
    .toLowerCase()
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "");
  return (keepLegalForm ? plain : plain.replace(/\b(gmbh|ag|ug|e\.?\s?v\.?|kg|mbh|co)\b/g, " "))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}
function trigrams(value: string): Set<string> {
  const text = `  ${value}  `;
  return new Set(
    Array.from({ length: Math.max(0, text.length - 2) }, (_, i) => text.slice(i, i + 3)),
  );
}
function similarity(a: string, b: string) {
  const x = trigrams(a);
  const y = trigrams(b);
  const common = [...x].filter((value) => y.has(value)).length;
  return (2 * common) / Math.max(1, x.size + y.size);
}
/** How well a name fits a search, from 0 to 1. Typing errors and missing words are fine. */
function score(query: string, name: string) {
  const words = name.split(" ");
  const best = query
    .split(" ")
    .map((word) => Math.max(...words.map((other) => similarity(word, other))));
  const covered = best.reduce((sum, value) => sum + value, 0) / Math.max(1, best.length);
  // Every word of the search in the name counts almost as much as the same name.
  return Math.max(similarity(query, name), covered * 0.95);
}
/** Fuzzy search. The best matches come first. */
export function searchNames(query: string, entities: Entity[], limit = 15): Entity[] {
  const wanted = normalize(query);
  if (!wanted) return [];
  return entities
    .map((entity) => ({ entity, score: score(wanted, normalize(entity.name)) }))
    .filter((entry) => entry.score >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entity }) => entity);
}
