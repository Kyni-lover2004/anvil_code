# generate/embedding

## POST /api/experimental/generate/embedding (experimental)

Compute one vector per input value with an embedding model using the server's base configuration. Stateless: nothing is stored.

Body:
- `model: Model.Ref`
- `values: (string | Generate.File)[]` Text or files to embed, in order; one vector comes back per value
- `dimensions?: number`
- `inputType?: "query" | "document"`

Returns: `GenerateEmbeddingResponse`

## Types

- `Generate.EmbeddingResult`: `{ embeddings: number[][]; cost?: number; tokens?: Generate.Usage; native?: Record<string, unknown> }`
- `Generate.File`: `{ data: string; mime: string; name?: string }`
- `Generate.Usage`: `{ input?: number; output?: number }` Token counts, when the provider reports them
- `GenerateEmbeddingResponse`: `{ data: Generate.EmbeddingResult }`
- `Model.Ref`: `{ id: string; providerID: string; variant?: string }`
