export * as CodeIndexChunk from "./chunk.js"

export interface Chunk {
  readonly index: number
  readonly startLine: number
  readonly endLine: number
  readonly text: string
}

const MAX_LINES = 80
const MAX_CHARS = 6_000
const OVERLAP_LINES = 8

/** Splits source text into line-oriented chunks that keep function and block context together. */
export const chunk = (text: string, maxLines = MAX_LINES, maxChars = MAX_CHARS): Chunk[] => {
  const lines = text.replaceAll("\r\n", "\n").split("\n")
  const chunks: Chunk[] = []
  let start = 0
  while (start < lines.length) {
    let end = start
    let chars = 0
    while (end < lines.length && end - start < maxLines) {
      const next = lines[end]!.length + 1
      if (end > start && chars + next > maxChars) break
      chars += next
      end++
    }
    const body = lines.slice(start, end).join("\n")
    if (body.trim().length > 0) {
      chunks.push({ index: chunks.length, startLine: start + 1, endLine: end, text: body })
    }
    if (end >= lines.length) break
    start = Math.max(start + 1, end - OVERLAP_LINES)
  }
  return chunks
}

/** Encodes vectors as tightly packed little-endian float32 blobs for SQLite storage. */
export const encode = (vector: readonly number[]) => {
  const buffer = Buffer.allocUnsafe(vector.length * 4)
  for (let i = 0; i < vector.length; i++) buffer.writeFloatLE(vector[i]!, i * 4)
  return buffer
}

export const decode = (blob: Uint8Array) => {
  const vector = new Float32Array(Math.floor(blob.byteLength / 4))
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  for (let i = 0; i < vector.length; i++) vector[i] = view.getFloat32(i * 4, true)
  return vector
}

export const cosine = (left: ArrayLike<number>, right: ArrayLike<number>) => {
  const length = Math.min(left.length, right.length)
  let dot = 0
  let a = 0
  let b = 0
  for (let i = 0; i < length; i++) {
    const x = left[i]!
    const y = right[i]!
    dot += x * y
    a += x * x
    b += y * y
  }
  if (a === 0 || b === 0) return 0
  return dot / Math.sqrt(a * b)
}
