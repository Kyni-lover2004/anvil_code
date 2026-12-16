export * as SpeechGenerateTool from "./speech-generate.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Identifier } from "@opencode/schema/identifier"
import { Global } from "@opencode/util/global"
import { Effect, Schema, Stream } from "effect"
import { toolFailure } from "../runtime.js"
import { FileAccess } from "../../file-access.js"
import { Generate } from "../../generate.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { SessionSchema } from "../../session/schema.js"

export const name = "generate_speech"
const GENERATE_TIMEOUT = "5 minutes"
const MAX_AUDIO_BYTES = 100 * 1024 * 1024

const FORMAT_EXTENSIONS: Record<string, string> = {
  mp3: ".mp3",
  wav: ".wav",
  pcm: ".pcm",
  opus: ".ogg",
  aac: ".aac",
  flac: ".flac",
}

export const description = [
  "Speak text with a speech (text-to-speech) model and save the audio to a file.",
  "Only call this when the user asks for speech, narration, or an audio file to be generated.",
  "The call waits for the audio to finish and returns the saved path.",
].join("\n")

export const Input = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Text to speak; expressive models read inline tags such as [laughs].",
  }),
  voice: Schema.optionalKey(Schema.String).annotate({
    description: "The provider's voice: a name such as alloy or eve, or an ID such as an ElevenLabs voice ID.",
  }),
  format: Schema.optionalKey(Schema.String).annotate({
    description: "Audio format such as mp3, wav, pcm, opus, aac or flac. Defaults to the model's default, usually mp3.",
  }),
  speed: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))).annotate({
    description: "Speaking rate, 1 for normal.",
  }),
  language: Schema.optionalKey(Schema.String).annotate({
    description: "Language to speak, such as en.",
  }),
  instructions: Schema.optionalKey(Schema.String).annotate({
    description: "How to speak, for models that take instructions such as a tone.",
  }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular speech model or variant. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look it up with the models tool using type: "speech", filtering to your own provider first.',
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description:
      "Where to save the audio, relative to the session directory or absolute. The extension is set from the audio format. Existing files are overwritten. Defaults to a new file in the session's temp folder.",
  }),
})

export const Output = Schema.String

export const Plugin = {
  id: "opencode.tool.speech-generate",
  effect: Effect.fn("SpeechGenerateTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const generate = yield* Generate.Service
    const global = yield* Global.Service
    const models = yield* Model.Service
    const permission = yield* Permission.Service

    const resolveModel = Effect.fn("SpeechGenerateTool.resolveModel")(function* (
      input: string | undefined,
      sessionID: SessionSchema.ID,
    ) {
      const available = yield* models.available(["speech"])
      if (!input) {
        const providerID = (yield* ctx.session.get({ sessionID })).model?.providerID
        const model = available.find((model) => model.providerID === providerID) ?? available[0]
        if (!model) return yield* new ToolFailure({ message: "No speech model is available." })
        return { model }
      }
      const ref = yield* Effect.try({
        try: () => Model.Ref.parse(input),
        catch: () =>
          new ToolFailure({
            message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
          }),
      })
      const model = available.find((model) => model.providerID === ref.providerID && model.id === ref.id)
      if (model === undefined)
        return yield* new ToolFailure({
          message: `Model "${ref.providerID}/${ref.id}" is not an available speech model. Use the models tool with type: "speech" to see what is available.`,
        })
      if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
        return yield* new ToolFailure({
          message:
            model.variants.length === 0
              ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
              : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
        })
      return { model, variant: ref.variant }
    })

    // Registered only while a speech model is available, re-evaluated whenever the catalog changes.
    const wanted = models.available(["speech"]).pipe(Effect.map((available) => available.length > 0))
    let enabled = false
    const refresh = wanted.pipe(
      Effect.flatMap((next) => {
        if (next === enabled) return Effect.void
        enabled = next
        return ctx.tool.reload()
      }),
    )
    yield* ctx.event.subscribe({ types: ["model.updated"] }).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    enabled = yield* wanted

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled) return
        editor.add({
          name,
          options: { codemode: { pinned: true } },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const resolved = yield* resolveModel(input.model, context.sessionID)
              const model = resolved.model
              const variant = resolved.variant
              const ref = `${model.providerID}/${model.id}${variant ? `#${variant}` : ""}`
              const format = input.format?.toLowerCase()
              if (format !== undefined && !/^[a-z0-9]+$/.test(format))
                return yield* new ToolFailure({
                  message: `Invalid format "${input.format}". Use a short format name such as mp3, wav or opus.`,
                })
              const target = input.path ? yield* access.resolve({ path: input.path, kind: "file" }) : undefined
              const requestedExt = target ? path.extname(target.absolute) : ""
              const extension = format
                ? (FORMAT_EXTENSIONS[format] ?? `.${format}`)
                : requestedExt || ".mp3"
              const saved = target
                ? target.absolute.slice(0, target.absolute.length - requestedExt.length) + extension
                : path.join(global.tmp, "speech", context.sessionID, `speech_${Identifier.create(false)}${extension}`)
              const finalTarget =
                target && saved === target.absolute
                  ? target
                  : yield* access.resolve({
                      path: saved,
                      base: target ? FileAccess.parent(target) : undefined,
                      kind: "file",
                    })
              const files = finalTarget.environment.files

              yield* permission.assert({
                action: name,
                resources: [ref],
                save: ["*"],
                metadata: { ...input, model: ref },
                ...Permission.invocation(context),
              })
              if (target) {
                yield* access.authorizeExternal([target, finalTarget], context)
                yield* permission.assert({
                  action: "edit",
                  resources: [target.resource],
                  save: [FileAccess.always(target)],
                  ...Permission.invocation(context),
                })
              }

              const audio = yield* generate
                .speech({
                  model: Model.Ref.make({
                    providerID: model.providerID,
                    id: model.id,
                    ...(variant ? { variant } : {}),
                  }),
                  text: input.text,
                  voice: input.voice,
                  format,
                  speed: input.speed,
                  language: input.language,
                  instructions: input.instructions,
                })
                .pipe(
                  Effect.timeoutOrElse({
                    duration: GENERATE_TIMEOUT,
                    orElse: () => Effect.fail(new Error("Speech generation timed out after 5 minutes.")),
                  }),
                )

              const mime = audio.mime
              const write = files.writeStream
                ? files.writeStream(finalTarget.absolute, audio.stream)
                : Stream.runCollect(audio.stream).pipe(
                    Effect.flatMap((collected) => {
                      const chunks = Array.from(collected)
                      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
                      if (total > MAX_AUDIO_BYTES) return Effect.fail(new Error("Speech audio exceeds 100 MiB."))
                      const bytes = new Uint8Array(total)
                      let offset = 0
                      for (const chunk of chunks) {
                        bytes.set(chunk, offset)
                        offset += chunk.length
                      }
                      return files.write(finalTarget.absolute, bytes)
                    }),
                  )
              yield* write.pipe(Effect.mapError(toolFailure("Unable to save speech audio")))
              return {
                output: `Speech generated with ${ref} (${mime}) and saved to ${finalTarget.absolute}.`,
                metadata: { path: finalTarget.absolute, model: ref, mime },
              }
            }).pipe(Effect.mapError(toolFailure("Unable to generate speech"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
