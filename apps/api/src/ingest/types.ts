export type Line = {
  text: string;
  page: number | null;
  section: string | null;
  /** Line is a table row with cells joined by " | ". */
  table?: boolean;
  heading?: boolean;
};

export type Parsed = {
  lines: Line[];
  pageCount: number | null;
  /** Pages that produced no text at all (usually scanned images). */
  emptyPages: number[];
};

export class PermanentIngestError extends Error {}
