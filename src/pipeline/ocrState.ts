export type OcrState =
  | { state: "ready" }
  | { state: "pending" | "blocked" | "blank"; reason: string };

/** The plugin was told to read documents only when it is asked to, and nobody has asked yet. */
export const NOT_REQUESTED = "waits for a request";

/** The service has put the old text aside, and Mistral has not been asked yet. */
export const NOT_READ = "not read yet";

/** Reads the line that ocr-plugin stores as the text of a document Mistral has not read. */
export function ocrState(content: string): OcrState {
  const text = content.trim();
  if (!text) return { state: "pending", reason: "Paperless has no text for this document" };
  const match = /^\[OCR (pending|blocked|blank)(?:: ([^\n]*))?\]$/.exec(text);
  if (!match) return { state: "ready" };
  const state = match[1] as "pending" | "blocked" | "blank";
  return { state, reason: match[2] ?? "Mistral found no text in this document" };
}
