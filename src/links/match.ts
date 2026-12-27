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

/** One reference number and the documents that carry it in a match field. */
interface Reference {
  label: string;
  number: string;
  parts: string[];
  owners: Set<number>;
}
type Mentions = Map<string, Map<number, string>>;

/** Splits a number wherever one of two spellings has a separator. All are optional in the search. */
function splitAtBoth(number: string, ...spellings: string[][]) {
  const ends = spellings.flatMap((parts) =>
    parts.map((_, index) => parts.slice(0, index + 1).join("").length),
  );
  const cuts = [...new Set([0, ...ends])].sort((a, b) => a - b);
  return cuts.slice(1).map((end, index) => number.slice(cuts[index], end));
}
function collectReferences(
  documents: PaperlessDocument[],
  matchFieldIds: number[],
  minLength: number,
) {
  const references = new Map<string, Reference>();
  for (const doc of documents)
    for (const { field, value } of doc.custom_fields) {
      if (!matchFieldIds.includes(field) || value === null || value === undefined) continue;
      const parts = chunks(String(value));
      const number = parts.join("");
      if (number.length < minLength || !/\d/.test(number)) continue;
      // An invoice and a contract may have the same number by chance.
      const key = `${field}:${number}`;
      const entry = references.get(key) ?? {
        label: String(value),
        number,
        parts,
        owners: new Set(),
      };
      entry.parts = splitAtBoth(number, entry.parts, parts);
      entry.owners.add(doc.id);
      references.set(key, entry);
    }
  return references;
}
/** Finds the line of every document that repeats one of the numbers. */
async function findMentions(documents: PaperlessDocument[], references: Map<string, Reference>) {
  // Index the numbers by one chunk, so a document is only searched for numbers it can contain.
  const byChunk = new Map<string, [string, Reference][]>();
  for (const reference of references)
    for (const chunk of printedChunks(reference[1].parts))
      byChunk.set(chunk, [...(byChunk.get(chunk) ?? []), reference]);
  const mentions: Mentions = new Map();
  for (const [index, doc] of documents.entries()) {
    // Yield between documents: the web server and the metadata worker share this process.
    if (index % 20 === 0) await pause();
    const candidates = [...new Set(chunks(doc.content))].flatMap((part) => byChunk.get(part) ?? []);
    for (const [key, { parts }] of candidates) {
      const quote = findQuote(doc.content, parts);
      if (quote === null) continue;
      mentions.set(key, (mentions.get(key) ?? new Map<number, string>()).set(doc.id, quote));
    }
  }
  return mentions;
}
/** Documents that have the same number in another match field. Their text means that one. */
function ownersElsewhere(references: Map<string, Reference>, reference: Reference) {
  return new Set(
    [...references.values()]
      .filter((other) => other !== reference && other.number === reference.number)
      .flatMap(({ owners }) => [...owners])
      .filter((id) => !reference.owners.has(id)),
  );
}
/** Every document that has the number, paired with every document that owns it. */
function pairUp({ owners }: Reference, members: Set<number>): [doc: number, target: number][] {
  return [...owners].flatMap((target) =>
    [...members]
      // Two owners of the same number form one pair, not two.
      .filter((doc) => doc !== target && !(owners.has(doc) && doc < target))
      .map((doc): [number, number] => [doc, target]),
  );
}

/** Finds documents that share a reference number. Reads only text, never calls a provider. */
export async function matchLinks(
  documents: PaperlessDocument[],
  matchFieldIds: number[],
  rule: LinkRule,
): Promise<LinkMatches> {
  const references = collectReferences(documents, matchFieldIds, rule.minLength);
  const mentions = await findMentions(documents, references);
  const correspondents = new Map(documents.map((doc) => [doc.id, doc.correspondent]));
  const pairs = new Map<string, LinkPair>();
  let tooCommon = 0;
  for (const [key, reference] of references) {
    const found = mentions.get(key);
    const elsewhere = ownersElsewhere(references, reference);
    const mentioning = [...(found?.keys() ?? [])].filter((id) => !elsewhere.has(id));
    const members = new Set([...reference.owners, ...mentioning]);
    if (members.size > rule.maxGroupSize) {
      tooCommon++;
      continue;
    }
    for (const [doc, target] of pairUp(reference, members)) {
      const pairKey = [doc, target].sort((a, b) => a - b).join(":");
      if (pairs.has(pairKey)) continue;
      const correspondent = correspondents.get(doc);
      pairs.set(pairKey, {
        doc,
        target,
        identifier: reference.label,
        quote: found?.get(doc) ?? null,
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
  const number = parts.join(String.raw`[\s./_-]{0,3}`);
  const match = new RegExp(String.raw`(?<![\p{L}\p{N}])${number}(?![\p{L}\p{N}])`, "iu").exec(text);
  if (!match) return null;
  const start = text.lastIndexOf("\n", match.index) + 1;
  const end = text.indexOf("\n", match.index + match[0].length);
  const line = text.slice(start, end === -1 ? undefined : end).trim();
  return line.length <= 300 ? line : match[0];
}
