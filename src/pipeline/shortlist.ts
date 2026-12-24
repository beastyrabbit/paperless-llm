import type { Entity } from "../paperless/client.js";

export const NONE = "__NONE_APPLIES__";
export const UNRESOLVED = "__UNRESOLVED__";
export function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/\b(gmbh|ag|ug|e\.?\s?v\.?|kg|mbh|co)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}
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
export function shortlist(text: string, entities: Entity[], limit = 50) {
  if (limit < 1 || limit > 253) throw new Error("Shortlist limit must be 1..253");
  const normalized = normalize(text);
  const tokens = new Set(normalized.split(" "));
  const windows = text.split(/[\n.!?]/).filter(Boolean);
  const ranked = entities
    .map((entity) => {
      const name = normalize(entity.name);
      const words = name.split(" ");
      const overlap = words.filter((word) => tokens.has(word)).length / Math.max(words.length, 1);
      const score =
        (containsWords(normalized, name) ? 2 : overlap) +
        Math.max(0, ...windows.map((window) => similarity(entity.name, window)));
      return { entity, score };
    })
    .sort((a, b) => b.score - a.score || a.entity.id - b.entity.id)
    .slice(0, limit);
  return {
    entities: ranked.map(({ entity }) => entity),
    criteria: Object.fromEntries([
      ...ranked.map(({ entity }) => [String(entity.id), entity.name]),
      [NONE, "None of the listed entities applies"],
      [UNRESOLVED, "Insufficient evidence or ambiguous"],
    ]) as Record<string, string>,
  };
}
