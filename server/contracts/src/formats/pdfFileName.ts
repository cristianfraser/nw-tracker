/**
 * Whether a file name is a PDF's: it ends in `.pdf` in any case (`.PDF`, `.Pdf`), as banks and
 * scanners name them. Every place that picks PDFs out of a folder, an upload or a mail asks this,
 * so no folder ignores a file for the case of its extension. `ingest/python/pdf_files.py` is the
 * same rule; both assert `server/contracts/data/pdfFileNameCases.json`.
 */
export function isPdfFileName(name: string): boolean {
  return /\.pdf$/i.test(name);
}
