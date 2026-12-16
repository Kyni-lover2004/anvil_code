# generate/transcription

## POST /api/experimental/generate/transcription (experimental)

Transcribe base64 audio, such as audio/wav, audio/mpeg or audio/webm, with a transcription model using the server's base configuration and return the text. Stateless: nothing is stored.

Body:
- `model: Model.Ref`
- `audio: Generate.File`
- `language?: string`
- `prompt?: string`

Returns: `GenerateTranscriptionResponse`

## Types

- `Generate.File`: `{ data: string; mime: string; name?: string }`
- `Generate.TranscriptionResult`: `{ text: string; language?: string; duration?: number; cost?: number; tokens?: Generate.Usage; native?: Record<string, unknown> }`
- `Generate.Usage`: `{ input?: number; output?: number }` Token counts, when the provider reports them
- `GenerateTranscriptionResponse`: `{ data: Generate.TranscriptionResult }`
- `Model.Ref`: `{ id: string; providerID: string; variant?: string }`
