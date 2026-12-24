import type { PaperlessDocument } from "../paperless/client.js";

export interface LinkRule {
  matchFields: string[];
  minLength: number;
  maxGroupSize: number;
}
export interface LinkPair {
  /** The document whose text or field repeats the number. */
  doc: number;
  /** The document that carries the number in a match field. */
  target: number;
  identifier: string;
  quote: string | null;
  /** Both documents have the same correspondent. */
  certain: boolean;
}
export interface LinkMatches {
  pairs: LinkPair[];
  /** Numbers shared by more documents than maxGroupSize, for example customer numbers. */
  tooCommon: number;
}
const chunks = (value: string) => value.toUpperCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Finds documents that share a reference number. Reads only text, never calls a provider. */
export async function matchLinks(
  documents: PaperlessDocument[],
  matchFieldIds: number[],
  rule: LinkRule,
): Promise<LinkMatches> {
  const owners = new Map<string, { label: string; chunks: string[]; docs: Set<number> }>();
  for (const doc of documents)
    for (const { field, value } of doc.custom_fields) {
      if (!matchFieldIds.includes(field) || value === null || value === undefined) continue;
      const parts = chunks(String(value));
      const key = parts.join("");
      if (key.length < rule.minLength || !/\d/.test(key)) continue;
      const entry = owners.get(key) ?? { label: String(value), chunks: parts, docs: new Set() };
      entry.docs.add(doc.id);
      owners.set(key, entry);
    }
  // Index the numbers by one chunk, so a document is only searched for numbers it can contain.
  const byChunk = new Map<string, string[]>();
  for (const [key, entry] of owners) {
    for (const chunk of printedChunks(entry.chunks))
      byChunk.set(chunk, [...(byChunk.get(chunk) ?? []), key]);
  }
  const mentions = new Map<string, Map<number, string>>();
  for (const [index, doc] of documents.entries()) {
    // Yield between documents: the web server and the metadata worker share this process.
    if (index % 20 === 0) await pause();
    for (const chunk of new Set(chunks(doc.content)))
      for (const key of byChunk.get(chunk) ?? []) {
        const quote = findQuote(doc.content, owners.get(key)?.chunks ?? []);
        if (quote === null) continue;
        const found = mentions.get(key) ?? new Map<number, string>();
        found.set(doc.id, quote);
        mentions.set(key, found);
      }
  }
  const correspondents = new Map(documents.map((doc) => [doc.id, doc.correspondent]));
  const pairs = new Map<string, LinkPair>();
  let tooCommon = 0;
  for (const [key, entry] of owners) {
    const found = mentions.get(key) ?? new Map<number, string>();
    const members = new Set([...entry.docs, ...found.keys()]);
    if (members.size < 2) continue;
    if (members.size > rule.maxGroupSize) {
      tooCommon++;
      continue;
    }
    for (const target of entry.docs)
      for (const doc of members) {
        // Two owners of the same number form one pair, not two.
        if (doc === target || (entry.docs.has(doc) && doc < target)) continue;
        const pairKey = [doc, target].sort((a, b) => a - b).join(":");
        const correspondent = correspondents.get(doc);
        if (pairs.has(pairKey)) continue;
        pairs.set(pairKey, {
          doc,
          target,
          identifier: entry.label,
          quote: found.get(doc) ?? null,
          certain: correspondent != null && correspondent === correspondents.get(target),
        });
      }
  }
  return { pairs: [...pairs.values()], tooCommon };
}
/**
 * RE-2026-0012 may be printed as RE2026-0012 or RE-20260012. However the separators are dropped,
 * one printed chunk is a run of neighbouring parts that contains the longest part.
 */
function printedChunks(parts: string[]): Set<string> {
  const longest = parts.reduce(
    (best, part, i) => (part.length > (parts[best]?.length ?? 0) ? i : best),
    0,
  );
  const runs = new Set<string>();
  for (let start = 0; start <= longest; start++)
    for (let end = longest + 1; end <= parts.length; end++)
      runs.add(parts.slice(start, end).join(""));
  return runs;
}
function findQuote(text: string, parts: string[]): string | null {
  if (!parts.length) return null;
  const match = new RegExp(
    `(?<![\\p{L}\\p{N}])${parts.join("[\\s./_-]{0,3}")}(?![\\p{L}\\p{N}])`,
    "iu",
  ).exec(text);
  if (!match) return null;
  const start = text.lastIndexOf("\n", match.index) + 1;
  const end = text.indexOf("\n", match.index + match[0].length);
  const line = text.slice(start, end === -1 ? undefined : end).trim();
  return line.length <= 300 ? line : match[0];
}
