import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { PDFDocument } from "pdf-lib"
import { PdfPages } from "@opencode/core/tool/pdf-pages"

const fixture = (name: string) => Bun.file(path.join(import.meta.dir, "fixtures/pdf", `${name}.pdf`)).bytes()

/** A five-page PDF whose page N is 100×N points tall, so heights identify pages after a copy. */
const multiPage = async () => {
  const doc = await PDFDocument.create()
  for (let page = 1; page <= 5; page++) doc.addPage([300, 100 * page])
  return new Uint8Array(await doc.save())
}

const heights = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true })
  return Array.from({ length: doc.getPageCount() }, (_, index) => doc.getPage(index).getHeight())
}

const slice = (bytes: Uint8Array, spec: string) => Effect.runPromise(PdfPages.slice(bytes, spec))

describe("PdfPages.parse", () => {
  test("selects single pages and closed ranges", () => {
    expect(PdfPages.parse("2", 5)).toEqual({ pages: [2] })
    expect(PdfPages.parse("2-4", 5)).toEqual({ pages: [2, 3, 4] })
  })

  test("sorts and deduplicates overlapping parts", () => {
    expect(PdfPages.parse("3,1,2-3", 5)).toEqual({ pages: [1, 2, 3] })
  })

  test("rejects an empty spec", () => {
    expect(PdfPages.parse("", 5)).toEqual({ error: 'No pages in ""' })
    expect(PdfPages.parse(" , , ", 5)).toEqual({ error: 'No pages in " , , "' })
  })

  test("rejects zero and anything that is not a page number or range", () => {
    expect(PdfPages.parse("0", 5)).toEqual({ error: '"0" is not a page number or range like "4-7"' })
    expect(PdfPages.parse("1-x", 5)).toEqual({ error: '"1-x" is not a page number or range like "4-7"' })
    expect(PdfPages.parse("1234567", 5)).toEqual({
      error: '"1234567" is not a page number or range like "4-7"',
    })
  })

  test("rejects a backwards range", () => {
    expect(PdfPages.parse("4-2", 5)).toEqual({ error: '"4-2" runs backwards; write the lower page first' })
  })

  test("rejects pages past the end of the document", () => {
    expect(PdfPages.parse("6", 5)).toEqual({ error: "Page 6 is out of range; this PDF has 5 pages" })
    expect(PdfPages.parse("2-9", 5)).toEqual({ error: "Page 9 is out of range; this PDF has 5 pages" })
    expect(PdfPages.parse("2", 1)).toEqual({ error: "Page 2 is out of range; this PDF has 1 page" })
  })

  test("rejects a spec with more parts than any document needs", () => {
    const spec = Array.from({ length: PdfPages.MAX_PARTS + 1 }, () => "1").join(",")
    expect(PdfPages.parse(spec, 5)).toEqual({
      error: `"${spec}" lists more than ${PdfPages.MAX_PARTS} page ranges; read the PDF in fewer calls`,
    })
  })
})

describe("PdfPages.slice", () => {
  test("extracts one page", async () => {
    const result = await slice(await multiPage(), "2")
    expect(result.pages).toEqual([2])
    expect(await heights(result.bytes)).toEqual([200])
  })

  test("copies the selection in document order however the spec lists it", async () => {
    const result = await slice(await multiPage(), "3,1")
    expect(result.pages).toEqual([1, 3])
    expect(await heights(result.bytes)).toEqual([100, 300])
  })

  test("refuses an encrypted PDF before touching its pages", async () => {
    await expect(slice(await fixture("owner-rc40"), "1")).rejects.toThrow(
      "This PDF is encrypted, so its pages cannot be extracted",
    )
  })

  test("refuses bytes that are not a readable PDF", async () => {
    await expect(slice(new TextEncoder().encode("not a pdf"), "1")).rejects.toThrow("Not a readable PDF")
  })

  test("refuses a spec no page answers, with the document's own page count", async () => {
    await expect(slice(await multiPage(), "9")).rejects.toThrow("Page 9 is out of range; this PDF has 5 pages")
  })
})
