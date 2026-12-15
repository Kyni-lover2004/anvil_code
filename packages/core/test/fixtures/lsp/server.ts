#!/usr/bin/env bun
// A minimal language server for tests: Content-Length framed JSON-RPC over stdio. It answers
// initialize, answers server-to-client requests with null, and publishes one error diagnostic per
// line containing "ERROR" on every didOpen, didChange, and didSave.

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const documents = new Map<string, string>()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const send = (message: unknown) => {
  const body = JSON.stringify(message)
  process.stdout.write(encoder.encode(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`))
}

const publish = (uri: string, text: string) => {
  documents.set(uri, text)
  const diagnostics = text
    .split("\n")
 .flatMap((line, index) =>
      line.includes("ERROR")
        ? [
            {
              range: { start: { line: index, character: 0 }, end: { line: index, character: line.length } },
              severity: 1,
              message: `fixture error on line ${index + 1}`,
              source: "fixture-lsp",
            },
          ]
        : [],
    )
  send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } })
}

const dispatch = (message: unknown) => {
  if (!isRecord(message) || typeof message.method !== "string") return
  const params = isRecord(message.params) ? message.params : {}
  const document = isRecord(params.textDocument) ? params.textDocument : undefined
  const uri = typeof document?.uri === "string" ? document.uri : ""
  if (message.method === "initialize") {
    if ("id" in message) send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { textDocumentSync: 1 } } })
    return
  }
  if (message.method === "textDocument/didOpen") {
    if (uri !== "" && typeof document?.text === "string") publish(uri, document.text)
    return
  }
  if (message.method === "textDocument/didChange") {
    const changes = Array.isArray(params.contentChanges) ? params.contentChanges : []
    const last = changes.at(-1)
    const text = isRecord(last) && typeof last.text === "string" ? last.text : (documents.get(uri) ?? "")
    if (uri !== "") publish(uri, text)
    return
  }
  if (message.method === "textDocument/didSave") {
    const text = typeof params.text === "string" ? params.text : (documents.get(uri) ?? "")
    if (uri !== "") publish(uri, text)
    return
  }
  // A server-to-client request, such as a workspace/configuration probe, is answered, not dropped.
  if ("id" in message) send({ jsonrpc: "2.0", id: message.id, result: null })
}

let pending = ""
process.stdin.on("data", (chunk) => {
  pending += decoder.decode(new Uint8Array(chunk))
  while (true) {
    const at = pending.indexOf("\r\n\r\n")
    if (at === -1) return
    const length = Number(/^Content-Length:\s*([0-9]+)/i.exec(pending.slice(0, at))?.[1] ?? Number.NaN)
    if (!Number.isFinite(length) || pending.length < at + 4 + length) return
    const body = pending.slice(at + 4, at + 4 + length)
    pending = pending.slice(at + 4 + length)
    try {
      dispatch(JSON.parse(body))
    } catch {
      // A malformed frame is skipped, not fatal.
    }
  }
})
