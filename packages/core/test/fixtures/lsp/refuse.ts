#!/usr/bin/env bun
// A language server that answers initialize with a JSON-RPC error, for the cannot-start path.
// The id matches the client's first request, which is always initialize.

const body = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  error: { code: -32603, message: "fixture refuses to initialize" },
})
process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
