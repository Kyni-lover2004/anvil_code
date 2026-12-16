import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { MarketplaceService } from "@opencode/core/marketplace/service"
import { tmpdirScoped } from "./fixture/tmpdir"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const marketplaceLayer = (tmp: { path: string }, project: string) =>
  AppNodeBuilder.build(LayerNode.group([MarketplaceService.node]), [
    Global.node.replace(
      Global.layerWith({
        config: path.join(tmp.path, "config"),
        data: path.join(tmp.path, "data"),
        state: path.join(tmp.path, "state"),
        home: path.join(tmp.path, "home"),
        tmp: path.join(tmp.path, "tmp"),
      }),
    ),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(project) }))),
    ),
  ])

const manifest = {
  id: "hello-firewall",
  name: "Hello Firewall",
  version: "1.0.0",
  description: "Test bundle",
  skills: [{ id: "greet", description: "Greets the user" }],
  mcp: {
    remote: { type: "remote", url: "https://mcp.example.com/sse" },
  },
  hooks: [
    { id: "check", event: "tool.execute.before", command: "true", matcher: "bash" },
  ],
  commands: {
    say: { template: "Say hello to $ARGUMENTS", description: "Say hello" },
  },
  permissions: [{ kind: "network", resource: "https://mcp.example.com", reason: "Calls remote MCP" }],
} as const

async function writeBundle(root: string, overrides: Record<string, unknown> = {}, files?: Record<string, string>) {
  const dir = path.join(root, "bundles", "hello-firewall")
  await fs.mkdir(path.join(dir, "skills", "greet"), { recursive: true })
  await fs.writeFile(
    path.join(dir, "bundle.json"),
    JSON.stringify({ ...manifest, ...overrides }, null, 2),
  )
  const skill = files?.["SKILL.md"] ?? "---\nname: greet\ndescription: Greets the user\n---\n# Greet\n"
  await fs.writeFile(path.join(dir, "skills", "greet", "SKILL.md"), skill)
  for (const [relative, content] of Object.entries(files ?? {})) {
    if (relative === "SKILL.md") continue
    const full = path.join(dir, "skills", "greet", relative)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }
  return dir
}

const readText = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))
const readDir = (dir: string) => Effect.promise(() => fs.readdir(dir).catch(() => [] as string[]))
const exists = (target: string) =>
  Effect.promise(() =>
    fs
      .stat(target)
      .then(() => true)
      .catch(() => false),
  )

const setup = () =>
  tmpdirScoped().pipe(
    Effect.flatMap((tmp) =>
      Effect.promise(async () => {
        const project = path.join(tmp.path, "project")
        const catalog = path.join(tmp.path, "catalog")
        await fs.mkdir(project, { recursive: true })
        await fs.mkdir(catalog, { recursive: true })
        return { tmp, project, catalog }
      }),
    ),
  )

describe("Marketplace service", () => {
  it.live("lists local catalog bundles and builds a trust review", () =>
    setup().pipe(
      Effect.flatMap(({ tmp, project, catalog }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => writeBundle(catalog))
          const marketplace = yield* MarketplaceService.Service
          const listed = yield* marketplace.catalog(catalog)
          expect(listed.bundles).toHaveLength(1)
          expect(listed.bundles[0]).toMatchObject({
            id: "hello-firewall",
            name: "Hello Firewall",
            version: "1.0.0",
            counts: { skills: 1, mcpServers: 1, hooks: 1, commands: 1 },
          })
          const review = yield* marketplace.review({
            source: catalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          expect(review.trust.level).toBe("high")
          expect(review.requiresConfirmation).toBe(true)
          expect(review.digest).toMatch(/^[a-f0-9]{64}$/)
          expect(review.requests.skills).toEqual([
            expect.objectContaining({ id: "greet", path: "skills/greet" }),
          ])
          expect(review.requests.mcpServers).toEqual([
            expect.objectContaining({ name: "remote", type: "remote", url: "https://mcp.example.com/sse", risk: "medium" }),
          ])
          expect(review.requests.hooks).toEqual([
            expect.objectContaining({ id: "check", event: "tool.execute.before", command: "true", risk: "high" }),
          ])
          expect(review.requests.commands).toEqual([
            expect.objectContaining({ name: "say", risk: "medium" }),
          ])
          expect(review.requests.permissions.map((item) => item.kind)).toEqual(
            expect.arrayContaining(["filesystem", "process", "model", "network"]),
          )
          expect(review.conflicts).toEqual([])
        }).pipe(Effect.provide(marketplaceLayer(tmp, project))),
      ),
    ),
  )

  it.live("installs, reinstalls, and uninstalls atomically with config and skills", () =>
    setup().pipe(
      Effect.flatMap(({ tmp, project, catalog }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => writeBundle(catalog, {}, { "reference.md": "extra notes" }))
          const marketplace = yield* MarketplaceService.Service
          const review = yield* marketplace.review({
            source: catalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          const wrong = yield* marketplace
            .install({
              source: catalog,
              bundleID: "hello-firewall",
              digest: "0".repeat(64),
              scope: "project",
            })
            .pipe(Effect.flip)
          expect(wrong._tag).toBe("Marketplace.ReviewRequiredError")

          const result = yield* marketplace.install({
            source: catalog,
            bundleID: "hello-firewall",
            digest: review.digest,
            scope: "project",
          })
          expect(result.configChanged).toBe(true)
          expect(result.configPath).toBe(path.join(project, "opencode.jsonc"))
          expect(result.skillsDirectory).toBe(path.join(project, ".opencode", "skills", "hello-firewall"))
          expect(result.installed.id).toBe("hello-firewall")
          expect(result.installed.scope).toBe("project")

          const skillFile = path.join(project, ".opencode", "skills", "hello-firewall", "greet", "SKILL.md")
          const reference = path.join(project, ".opencode", "skills", "hello-firewall", "greet", "reference.md")
          expect(yield* readText(skillFile)).toContain("name: greet")
          expect(yield* readText(reference)).toBe("extra notes")

          const configText = yield* readText(result.configPath)
          const config = JSON.parse(configText)
          expect(config.mcp.servers.remote).toEqual({ type: "remote", url: "https://mcp.example.com/sse" })
          expect(config.commands.say).toEqual({ template: "Say hello to $ARGUMENTS", description: "Say hello" })
          expect(config.hooks["hello-firewall/check"]).toEqual({
            event: "tool.execute.before",
            command: "true",
            matcher: "bash",
          })

          const installed = yield* marketplace.installed("project")
          expect(installed.map((bundle) => bundle.id)).toEqual(["hello-firewall"])

          const again = yield* marketplace.review({
            source: catalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          expect(again.installed?.id).toBe("hello-firewall")
          expect(again.conflicts).toEqual([])
          const reinstalled = yield* marketplace.install({
            source: catalog,
            bundleID: "hello-firewall",
            digest: again.digest,
            scope: "project",
          })
          expect(reinstalled.installed.id).toBe("hello-firewall")

          const removed = yield* marketplace.uninstall({ bundleID: "hello-firewall", scope: "project" })
          expect(removed.removedSkills).toBe(true)
          expect(removed.removedConfigKeys).toEqual(
            expect.arrayContaining(["mcp:remote", "command:say", "hook:hello-firewall/check"]),
          )
          expect(removed.preservedConfigKeys).toEqual([])
          expect(yield* readDir(path.join(project, ".opencode", "skills"))).toEqual([])
          const afterText = yield* readText(result.configPath)
          const after = JSON.parse(afterText)
          expect(after.commands).toBeUndefined()
          expect(after.hooks).toBeUndefined()
          expect(after.mcp).toBeUndefined()
          expect((yield* marketplace.installed("project")).length).toBe(0)
        }).pipe(Effect.provide(marketplaceLayer(tmp, project))),
      ),
    ),
  )

  it.live("blocks conflicts unless force is set and preserves user-edited config on uninstall", () =>
    setup().pipe(
      Effect.flatMap(({ tmp, project, catalog }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => writeBundle(catalog))
          const configPath = path.join(project, "opencode.jsonc")
          yield* Effect.promise(() =>
            fs.writeFile(
              configPath,
              JSON.stringify({ commands: { say: { template: "User command" } } }, null, 2),
            ),
          )
          const marketplace = yield* MarketplaceService.Service
          const review = yield* marketplace.review({
            source: catalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          expect(review.conflicts).toEqual([
            expect.objectContaining({ kind: "command", name: "say" }),
          ])
          expect(review.requiresConfirmation).toBe(true)
          const blocked = yield* marketplace
            .install({
              source: catalog,
              bundleID: "hello-firewall",
              digest: review.digest,
              scope: "project",
            })
            .pipe(Effect.flip)
          expect(blocked._tag).toBe("Marketplace.ConflictError")
          expect(yield* exists(path.join(project, ".opencode", "skills", "hello-firewall"))).toBe(false)

          const forced = yield* marketplace.install({
            source: catalog,
            bundleID: "hello-firewall",
            digest: review.digest,
            scope: "project",
            force: true,
          })
          expect(forced.installed.id).toBe("hello-firewall")
          const edited = JSON.parse(yield* readText(configPath))
          edited.commands.say.template = "User edited this"
          yield* Effect.promise(() => fs.writeFile(configPath, JSON.stringify(edited, null, 2)))
          const removed = yield* marketplace.uninstall({ bundleID: "hello-firewall", scope: "project" })
          expect(removed.preservedConfigKeys).toContain("command:say")
          expect(removed.removedConfigKeys).not.toContain("command:say")
          const final = JSON.parse(yield* readText(configPath))
          expect(final.commands.say.template).toBe("User edited this")
          expect(final.mcp).toBeUndefined()
          expect(final.hooks).toBeUndefined()
        }).pipe(Effect.provide(marketplaceLayer(tmp, project))),
      ),
    ),
  )

  it.live("rejects path traversal, symlinks, unsafe config shapes, and insecure remote sources", () =>
    setup().pipe(
      Effect.flatMap(({ tmp, project, catalog }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => writeBundle(catalog, { skills: [{ id: "greet", path: "../../etc" }] }))
          const marketplace = yield* MarketplaceService.Service
          const traversal = yield* marketplace.catalog(catalog).pipe(Effect.flip)
          expect(traversal._tag).toBe("Marketplace.InvalidBundleError")
          expect(traversal.message).toContain("unsafe")

          const http = yield* marketplace.catalog("http://example.com/catalog.json").pipe(Effect.flip)
          expect(http._tag).toBe("Marketplace.CatalogError")
          expect(http.message).toContain("HTTPS")
          const file = yield* marketplace.catalog("file:///etc/passwd").pipe(Effect.flip)
          expect(file._tag).toBe("Marketplace.CatalogError")

          // restore a valid manifest, then add a symlink inside the skill directory
          const bundleDir = yield* Effect.promise(() => writeBundle(catalog))
          yield* Effect.promise(() =>
            fs.symlink(path.join(tmp.path, "outside.txt"), path.join(bundleDir, "skills", "greet", "link.md")),
          )
          const symlink = yield* marketplace.catalog(catalog).pipe(Effect.flip)
          expect(symlink._tag).toBe("Marketplace.InvalidBundleError")
          expect(symlink.message).toContain("Symbolic link")
          yield* Effect.promise(() => fs.unlink(path.join(bundleDir, "skills", "greet", "link.md")))

          const valid = yield* marketplace.review({
            source: catalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          // invalid container shape is rejected before any files are written
          yield* Effect.promise(() =>
            fs.writeFile(path.join(project, "opencode.jsonc"), JSON.stringify({ commands: "broken" })),
          )
          const config = yield* marketplace
            .install({
              source: catalog,
              bundleID: "hello-firewall",
              digest: valid.digest,
              scope: "project",
            })
            .pipe(Effect.flip)
          expect(config._tag).toBe("Marketplace.ConfigError")
          expect(yield* exists(path.join(project, ".opencode", "skills", "hello-firewall"))).toBe(false)

          // a changed bundle digest fails closed after review
          yield* Effect.promise(() => fs.writeFile(path.join(project, "opencode.jsonc"), "{}"))
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(bundleDir, "skills", "greet", "SKILL.md"),
              "---\nname: greet\ndescription: Changed\n---\n# Changed\n",
            ),
          )
          const changed = yield* marketplace
            .install({
              source: catalog,
              bundleID: "hello-firewall",
              digest: valid.digest,
              scope: "project",
            })
            .pipe(Effect.flip)
          expect(changed._tag).toBe("Marketplace.ReviewRequiredError")
        }).pipe(Effect.provide(marketplaceLayer(tmp, project))),
      ),
    ),
  )

  it.live("rejects a second bundle claiming an installed config key and removes stale skills on upgrade", () =>
    setup().pipe(
      Effect.flatMap(({ tmp, project, catalog }) =>
        Effect.gen(function* () {
          const marketplace = yield* MarketplaceService.Service
          const source = path.join(catalog, "catalog.json")
          const shared = { type: "remote", url: "https://mcp.example.com/sse" } as const
          yield* Effect.promise(() =>
            fs.writeFile(
              source,
              JSON.stringify({
                bundles: [
                  { manifest: { id: "owner-one", name: "Owner One", version: "1.0.0", mcp: { shared } } },
                  { manifest: { id: "owner-two", name: "Owner Two", version: "1.0.0", mcp: { shared } } },
                ],
              }),
            ),
          )
          const first = yield* marketplace.review({ source, bundleID: "owner-one", scope: "project" })
          yield* marketplace.install({ source, bundleID: "owner-one", digest: first.digest, scope: "project" })
          const second = yield* marketplace.review({ source, bundleID: "owner-two", scope: "project" })
          expect(second.conflicts).toEqual([
            expect.objectContaining({ kind: "mcp", name: "shared", message: expect.stringContaining("owner-one") }),
          ])
          const blocked = yield* marketplace
            .install({ source, bundleID: "owner-two", digest: second.digest, scope: "project" })
            .pipe(Effect.flip)
          expect(blocked._tag).toBe("Marketplace.ConflictError")

          const secondCatalog = path.join(tmp.path, "catalog-two")
          yield* Effect.promise(() => fs.mkdir(secondCatalog, { recursive: true }))
          yield* Effect.promise(() => writeBundle(secondCatalog))
          const withSkills = yield* marketplace.review({
            source: secondCatalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          yield* marketplace.install({
            source: secondCatalog,
            bundleID: "hello-firewall",
            digest: withSkills.digest,
            scope: "project",
          })
          const skillDir = path.join(project, ".opencode", "skills", "hello-firewall")
          expect(yield* exists(skillDir)).toBe(true)
          yield* Effect.promise(() => writeBundle(secondCatalog, { version: "2.0.0", skills: [] }))
          const withoutSkills = yield* marketplace.review({
            source: secondCatalog,
            bundleID: "hello-firewall",
            scope: "project",
          })
          expect(withoutSkills.conflicts).toEqual([])
          const updated = yield* marketplace.install({
            source: secondCatalog,
            bundleID: "hello-firewall",
            digest: withoutSkills.digest,
            scope: "project",
          })
          expect(updated.installed.version).toBe("2.0.0")
          expect(updated.installed.skillsDirectory).toBeUndefined()
          expect(yield* exists(skillDir)).toBe(false)
        }).pipe(Effect.provide(marketplaceLayer(tmp, project))),
      ),
    ),
  )

  it.live("supports HTTPS-less loopback remote catalogs with inline files", () =>
    setup().pipe(
      Effect.flatMap(({ tmp, project }) =>
        Effect.gen(function* () {
          const body = JSON.stringify({
            name: "remote",
            bundles: [
              {
                manifest: {
                  id: "remote-skill",
                  name: "Remote Skill",
                  version: "0.1.0",
                  skills: [{ id: "solo" }],
                },
                files: {
                  "skills/solo/SKILL.md": "---\nname: solo\ndescription: Solo\n---\n# Solo\n",
                },
              },
            ],
          })
          const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: () => new Response(body, { headers: { "content-type": "application/json" } }),
          })
          try {
            const source = `http://127.0.0.1:${server.port}/catalog.json`
            const marketplace = yield* MarketplaceService.Service
            const review = yield* marketplace.review({ source, bundleID: "remote-skill", scope: "user" })
            expect(review.trust.level).toBe("low")
            expect(review.requiresConfirmation).toBe(false)
            const installed = yield* marketplace.install({
              source,
              bundleID: "remote-skill",
              digest: review.digest,
              scope: "user",
            })
            expect(installed.skillsDirectory).toBe(path.join(tmp.path, "config", "skills", "remote-skill"))
            expect(
              yield* readText(path.join(tmp.path, "config", "skills", "remote-skill", "solo", "SKILL.md")),
            ).toContain("# Solo")
            expect((yield* marketplace.installed("user")).map((bundle) => bundle.id)).toEqual(["remote-skill"])
          } finally {
            server.stop(true)
          }
        }).pipe(Effect.provide(marketplaceLayer(tmp, project))),
      ),
    ),
  )
})

