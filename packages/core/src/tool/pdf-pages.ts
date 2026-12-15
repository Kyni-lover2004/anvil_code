export * as PdfPages from "./pdf-pages.js"

import { PDFDocument } from "pdf-lib"
import { Effect, Schema } from "effect"
import { Pdf } from "../pdf.js"

/** Enough parts for any sensible page request; a larger list is a mistake, not a workload. */
export const MAX_PARTS = 32

export class SliceError extends Schema.TaggedError<SliceError>()("PdfPages.SliceError", {
  message: Schema.String,
}) {}

const part = /^[1-9][0-9]{0,5}$/ // 6 digits keeps the count far below any real page total

/** The pages a spec selects, 1-based and ascending, or why it cannot be read. */
export function parse(spec: string, count: number): { readonly pages: ReadonlyArray<number> } | { readonly error: string } {
  const parts = spec.split(",").map((piece) => piece.trim()).filter((piece) => piece !== "")
  if (parts.length === 0) return { error: `No pages in "${spec}"` }
  if (parts.length > MAX_PARTS)
    return { error: `"${spec}" lists more than ${MAX_PARTS} page ranges; read the PDF in fewer calls` }
  const selected = new Set<number>()
  for (const piece of parts) {
    const range = /^([0-9]+)-([0-9]+)$/.exec(piece)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (!part.test(range[1]!) || !part.test(range[2]!)) return { error: `"${piece}" is not a page number` }
      if (from > to) return { error: `"${piece}" runs backwards; write the lower page first` }
      if (to > count)
        return { error: `Page ${to} is out of range; this PDF has ${count} page${count === 1 ? "" : "s"}` }
      for (let page = from; page <= to; page++) selected.add(page)
      continue
    }
    if (!part.test(piece)) return { error: `"${piece}" is not a page number or range like "4-7"` }
    const page = Number(piece)
    if (page > count) return { error: `Page ${page} is out of range; this PDF has ${count} page${count === 1 ? "" : "s"}` }
    selected.add(page)
  }
  return { pages: [...selected].sort((a, b) => a - b) }
}

/**
 * A fresh PDF holding only the selected pages of the source, in source order. Encryption needs raw content
 * streams pdf-lib cannot decrypt, so it is refused before any page is copied.
 */
export const slice = (
  bytes: Uint8Array,
  spec: string,
): Effect.Effect<{ readonly bytes: Uint8Array; readonly pages: ReadonlyArray<number> }, SliceError> =>
  Effect.gen(function* () {
    if (Pdf.isEncrypted(bytes))
      return yield* new SliceError({ message: "This PDF is encrypted, so its pages cannot be extracted" })
    const source = yield* Effect.tryPromise({
      try: () => PDFDocument.load(bytes, { ignoreEncryption: true }),
      catch: (cause) => new SliceError({ message: `Not a readable PDF: ${cause}` }),
    })
    const count = source.getPageCount()
    const selected = parse(spec, count)
    if ("error" in selected) return yield* new SliceError({ message: selected.error })
    const subset = yield* Effect.tryPromise({
      try: async () => {
        const doc = await PDFDocument.create()
        const pages = await doc.copyPages(source, selected.pages.map((page) => page - 1))
        for (const page of pages) doc.addPage(page)
        return doc.save({ useObjectStreams: false })
      },
      catch: (cause) => new SliceError({ message: `Unable to copy pages from this PDF: ${cause}` }),
    })
    return { bytes: subset, pages: selected.pages }
  })
