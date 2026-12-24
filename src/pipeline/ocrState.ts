export type OcrState =
  | { state: "ready" }
  | { state: "pending" | "blocked" | "blank"; reason: string };

/** Reads the line that ocr-plugin stores as the text of a document Mistral has not read. */
export function ocrState(content: string): OcrState {
  const text = content.trim();
  if (!text) return { state: "pending", reason: "Paperless has no text for this document" };
  const match = /^\[OCR (pending|blocked|blank)(?:: ([^\n]*))?\]$/.exec(text);
  if (!match) return { state: "ready" };
  const state = match[1] as "pending" | "blocked" | "blank";
  return { state, reason: match[2] ?? "Mistral found no text in this document" };
}
