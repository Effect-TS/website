import * as Domain from "@website/domain/ApiReference"
import * as Snapshot from "@website/domain/ApiReferenceSnapshot"
import * as ReleaseVersion from "@website/domain/ReleaseVersion"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as TypeDoc from "typedoc"
import TypeScript from "typescript"
import * as Digest from "./Digest.ts"
import * as Process from "./Process.ts"
import * as Project from "./TypeDoc.ts"

export class Generate extends Context.Service<
  Generate,
  {
    /**
     * Generate one channel from the checked-out revision, optionally limited
     * to one package. Replace the previous snapshot only after all writes succeed.
     */
    readonly run: (
      options: GenerateOptions,
    ) => Effect.Effect<
      void,
      | GenerateError
      | PlatformError.PlatformError
      | Process.ProcessError
      | Schema.SchemaError
    >
  }
>()("@website/api-reference/Generate") {}

export class GenerateError extends Data.TaggedError("GenerateError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export interface GenerateOptions {
  readonly version: string
  readonly repository?: string | undefined
  readonly output?: string | undefined
  readonly package?: string | undefined
}

const PackageManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  private: Schema.optionalKey(Schema.Boolean),
  exports: Schema.optionalKey(Schema.Unknown),
  description: Schema.optionalKey(Schema.Unknown),
})

interface PackageInfo {
  readonly directory: string
  readonly manifest: typeof PackageManifest.Type
}

interface Channel {
  readonly version: string
  readonly revision: Snapshot.GitRevision
  readonly repository: string
  readonly output: string
}

interface ModuleInfo {
  readonly exportPath: string
  readonly outputPath: string
  readonly source: string
}

interface JsDocTag {
  readonly tag: string
  readonly content: string
}

const outputMarker = ".effect-api-reference"
const ignoredDirectoryNames = new Set([
  ".git",
  "build",
  "coverage",
  "dist",
  "docs",
  "node_modules",
])
// These modules exceeded one second in the PR 1408 Astro preview build.
const excludedModuleExports = new Map([
  ["@effect/ai-anthropic", new Set(["./Generated"])],
  ["@effect/ai-openai", new Set(["./Generated"])],
  ["@effect/ai-openrouter", new Set(["./Generated"])],
])

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const runner = yield* Process.CommandRunner
  const website = yield* path.fromFileUrl(new URL("../../../", import.meta.url))
  const relative = (base: string, file: string) =>
    path.relative(base, file).split(path.sep).join("/")
  const decodeRevision = Schema.decodeEffect(Snapshot.GitRevision)
  const decodeChannel = Schema.decodeEffect(Domain.Version)
  const isPackage = Schema.is(PackageManifest)
  const parseJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))
  const encodeManifest = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Union([
        Domain.ApiReferenceDatasetManifest,
        Domain.ApiReferencePackageManifest,
      ]),
      { space: 2 },
    ),
  )
  const packagePath = Schema.decodeEffect(Domain.SnapshotPath)
  const decodeExport = Schema.decodeEffect(Domain.ModuleExport)

  const writeManifest = Effect.fnUntraced(function* (
    directory: string,
    value:
      | Domain.ApiReferenceDatasetManifest
      | Domain.ApiReferencePackageManifest,
  ) {
    const json = yield* encodeManifest(value)
    yield* fs.writeFileString(
      path.join(directory, "manifest.json"),
      json + "\n",
    )
  })

  const listEntries = Effect.fnUntraced(function* (directory: string) {
    const entries = yield* fs.readDirectoryEntries(directory)
    return entries
      .filter(({ name }) => !ignoredDirectoryNames.has(name))
      .sort((a, b) => compareStrings(a.name, b.name))
  })

  const discoverPackages = Effect.fn("Generate.discoverPackages")(function* (
    root: string,
  ) {
    const packages: Array<PackageInfo> = []
    const directories = [root]
    for (const current of directories) {
      for (const entry of yield* listEntries(current)) {
        if (entry.type !== "Directory") {
          continue
        }
        const directory = path.join(current, entry.name)
        const file = path.join(directory, "package.json")
        if (yield* fs.exists(file)) {
          const json = yield* fs.readFileString(file)
          const input = yield* parseJson(json).pipe(
            Effect.mapError(
              (cause) =>
                new GenerateError({
                  message: "Invalid package manifest: " + file,
                  cause,
                }),
            ),
          )
          if (isPackage(input)) {
            if (!input.private && input.exports !== undefined) {
              packages.push({ directory, manifest: input })
            }
            continue
          }
        }
        directories.push(directory)
      }
    }
    return packages.sort((a, b) =>
      compareStrings(a.manifest.name, b.manifest.name),
    )
  })

  const sources = Effect.fnUntraced(function* (directory: string) {
    const files: Array<string> = []
    const directories = [directory]
    for (const current of directories) {
      for (const entry of yield* listEntries(current)) {
        if (entry.type === "Directory") {
          directories.push(path.join(current, entry.name))
        } else if (entry.type === "File" && isTypeScriptSource(entry.name)) {
          files.push(path.join(current, entry.name))
        }
      }
    }
    return files
  })

  const exportedModules = Effect.fnUntraced(function* ({
    directory,
    manifest,
  }: PackageInfo) {
    const exports = normalizeExportEntries(manifest.exports)
    const blocked: Array<RegExp> = []
    for (const [pattern, target] of exports) {
      if (target === null) {
        blocked.push(yield* patternMatcher(pattern))
      }
    }
    const files = new Map(
      (yield* sources(directory)).map((source) => [
        source,
        "./" + relative(directory, source),
      ]),
    )
    const modules = new Map<string, ModuleInfo>()
    const add = Effect.fnUntraced(function* (
      candidate: string,
      source: string,
    ) {
      if (blocked.some((pattern) => pattern.test(candidate))) {
        return
      }
      const exportPath = yield* decodeExport(candidate)
      const outputPath = Domain.modulePath(exportPath)
      const existing = modules.get(outputPath)
      if (existing) {
        if (existing.source !== source) {
          return yield* new GenerateError({
            message: `${exportPath} and ${existing.exportPath} both map to ${outputPath}.json`,
          })
        }
        return
      }
      modules.set(outputPath, { source, exportPath, outputPath })
    })
    for (const [pattern, target] of exports) {
      for (const source of sourceTargets(target)) {
        if (pattern.includes("*") !== source.includes("*")) {
          continue
        }
        if (!source.includes("*")) {
          const absolute = path.resolve(directory, source)
          if (files.has(absolute)) {
            yield* add(pattern, absolute)
          }
          continue
        }
        const matchSource = yield* patternMatcher(source)
        for (const [absolute, name] of files) {
          const match = matchSource.exec(name)
          if (match) {
            yield* add(pattern.replaceAll("*", match[1]), absolute)
          }
        }
      }
    }
    return [...modules.values()].sort((a, b) =>
      compareStrings(a.exportPath, b.exportPath),
    )
  })

  const discoverModules = Effect.fn("Generate.discoverModules")(function* (
    info: PackageInfo,
  ) {
    const candidates = yield* exportedModules(info)
    const { manifest } = info
    const modules: Array<ModuleInfo> = []
    const barrels: Array<ModuleInfo> = []
    const excluded = excludedModuleExports.get(manifest.name)
    for (const module of candidates) {
      if (excluded?.has(module.exportPath) || isInternalModule(module)) {
        continue
      }
      if (module.outputPath === "manifest") {
        return yield* new GenerateError({
          message:
            manifest.name +
            " exports a module which would overwrite its generated manifest",
        })
      }
      const source = yield* fs.readFileString(module.source)
      if (isBarrelModule(module, source)) {
        barrels.push(module)
      } else {
        modules.push(module)
      }
    }
    return {
      modules,
      barrels,
      excluded: candidates.length - modules.length - barrels.length,
    }
  })

  const generateModules = Effect.fn("Generate.generateModules")(function* (
    info: PackageInfo,
    modules: ReadonlyArray<ModuleInfo>,
    barrels: ReadonlyArray<ModuleInfo>,
    channel: Channel,
    directory: string,
  ) {
    const { name } = info.manifest
    const tsconfig = path.join(info.directory, "tsconfig.json")
    yield* fs.access(tsconfig, { readable: true })
    const failure = (cause: unknown) =>
      new GenerateError({
        message: "Unable to initialize TypeDoc for " + name,
        cause,
      })
    const app = yield* Effect.tryPromise({
      try: () =>
        TypeDoc.Application.bootstrap({
          name,
          entryPoints: modules.map(({ source }) => source),
          entryPointStrategy: "resolve",
          tsconfig,
          basePath: channel.repository,
          displayBasePath: channel.repository,
          alwaysCreateEntryPointModule: true,
          excludeInternal: true,
          excludePrivate: true,
          excludeProtected: true,
          blockTags: [...TypeDoc.OptionDefaults.blockTags, "@stability"],
          inlineTags: [...TypeDoc.OptionDefaults.inlineTags, "@see"],
          // The checkout may use TypeScript 7 while TypeDoc still requires 6.
          skipErrorChecking: true,
          gitRevision: channel.revision,
          pretty: false,
          validation: {
            invalidLink: false,
            notDocumented: false,
            notExported: false,
          },
        }),
      catch: failure,
    })
    const logger = new TypeDocLogger()
    app.logger = logger
    yield* Effect.addFinalizer(() => logger.flush)
    const entries = yield* Effect.try({
      try: () => app.getEntryPoints(),
      catch: failure,
    })
    if (!entries) {
      return yield* new GenerateError({
        message: "TypeDoc could not resolve the entry points for " + name,
      })
    }
    yield* Effect.tryPromise({
      try: () => app.initializeRepositories(entries),
      catch: failure,
    })
    const bySource = new Map(
      entries.map((entry) => [path.resolve(entry.sourceFile.fileName), entry]),
    )
    const cwd = TypeDoc.normalizePath(path.resolve("."))
    // Entry points share a mutable TypeDoc application. Keep conversions ordered.
    return yield* Effect.forEach(
      modules,
      Effect.fnUntraced(function* (module) {
        const entry = bySource.get(module.source)
        if (!entry) {
          return yield* new GenerateError({
            message:
              "TypeDoc did not create an entry point for " + module.source,
          })
        }
        const { bytes, fingerprint } = yield* Effect.try({
          try: () => {
            entry.displayName =
              module.exportPath === "."
                ? name
                : name + "/" + module.exportPath.slice(2)
            const project = app.converter.convert([entry])
            attachLeadingModuleComment(
              app,
              project,
              module.source,
              entry.sourceFile.text,
            )
            app.validate(project)
            const reflection = app.serializer.projectToObject(project, cwd)
            return {
              bytes: JSON.stringify(reflection) + "\n",
              fingerprint: Project.fingerprint(reflection),
            }
          },
          catch: (cause) =>
            new GenerateError({
              message: "Unable to convert " + module.source,
              cause,
            }),
        })
        const json = module.outputPath + ".json"
        const target = path.join(directory, json)
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.writeFileString(target, bytes)
        return {
          export: module.exportPath,
          source: relative(info.directory, module.source),
          json,
          sha256: Digest.digest(bytes),
          fingerprint,
          barrel: nearestBarrel(module.exportPath, barrels)?.exportPath,
        }
      }),
    )
  }, Effect.scoped)

  const generatePackage = Effect.fn("Generate.generatePackage")(function* (
    info: PackageInfo,
    channel: Channel,
  ) {
    const { manifest } = info
    const { modules, barrels, excluded } = yield* discoverModules(info)
    if (modules.length === 0 && barrels.length === 0) {
      return
    }
    const name = yield* packagePath(manifest.name)
    const directory = path.join(channel.output, name)
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.logInfo("Generating package", {
      modules: modules.length,
      barrels: barrels.length,
      excluded,
    })
    const generated =
      modules.length === 0
        ? []
        : yield* generateModules(info, modules, barrels, channel, directory)
    const sourceDirectory = relative(channel.repository, info.directory)
    yield* writeManifest(directory, {
      schemaVersion: 3,
      channel: channel.version,
      name,
      version: manifest.version,
      revision: channel.revision,
      description:
        typeof manifest.description === "string" && manifest.description
          ? manifest.description
          : name,
      npmUrl: "https://www.npmjs.com/package/" + name,
      sourceDirectory,
      sourceUrl: `https://github.com/${Domain.EffectRepository}/tree/${channel.revision}/${sourceDirectory}`,
      barrels: barrels.map((barrel) => ({
        export: barrel.exportPath,
        source: relative(info.directory, barrel.source),
      })),
      modules: generated,
    })
    return {
      name,
      version: manifest.version,
      manifest: name + "/manifest.json",
    }
  })

  const checkOutput = Effect.fnUntraced(function* (output: string) {
    if (!(yield* fs.exists(output))) {
      return false
    }
    if ((yield* fs.lstat(output)).type !== "Directory") {
      return yield* new GenerateError({
        message: "Output path exists and is not a directory: " + output,
      })
    }
    const entries = yield* fs.readDirectoryEntries(output)
    if (
      entries.length &&
      !entries.some(
        (entry) => entry.name === outputMarker && entry.type === "File",
      )
    ) {
      return yield* new GenerateError({
        message:
          "Refusing to replace an existing directory not created by this generator: " +
          output,
      })
    }
    return true
  })

  // Stage on the same filesystem. Keep the previous snapshot until the new one is complete.
  const install = Effect.fn("Generate.install")(function* (
    temp: string,
    output: string,
  ) {
    if (!(yield* checkOutput(output))) {
      return yield* fs.rename(temp, output)
    }
    const previous = temp + ".previous"
    yield* fs.rename(output, previous)
    yield* fs
      .rename(temp, output)
      .pipe(Effect.tapError(() => fs.rename(previous, output)))
    yield* fs.remove(previous, { recursive: true })
  }, Effect.uninterruptible)

  const run = Effect.fn("Generate.run")(function* (options: GenerateOptions) {
    const version = yield* decodeChannel(options.version)
    const repository = path.resolve(website, options.repository ?? "../effect")
    const output = path.resolve(
      website,
      options.output ?? "apps/web/.data/api-reference/" + version,
    )
    if (
      output === path.parse(output).root ||
      output === website ||
      output === repository
    ) {
      return yield* new GenerateError({
        message: "Refusing to replace unsafe output directory: " + output,
      })
    }
    yield* checkOutput(output)
    const head = yield* runner.run(
      "git",
      ["rev-parse", "--verify", "HEAD^{commit}"],
      { cwd: repository },
    )
    const revision = yield* decodeRevision(head.trim())
    const packagesDirectory = path.join(repository, "packages")
    const packages = (yield* discoverPackages(packagesDirectory)).filter(
      ({ manifest }) =>
        options.package === undefined || manifest.name === options.package,
    )
    if (packages.length === 0) {
      const suffix =
        options.package === undefined
          ? ""
          : " matching " + JSON.stringify(options.package)
      return yield* new GenerateError({
        message:
          "No public packages with export maps were found" +
          suffix +
          " in " +
          packagesDirectory,
      })
    }
    const release = packages.find((pkg) => pkg.manifest.name === "effect")
      ?.manifest.version
    if (release !== undefined && !ReleaseVersion.belongsTo(version, release)) {
      return yield* new GenerateError({
        message: "Effect package version does not match " + version,
      })
    }
    const directory = path.dirname(output)
    yield* fs.makeDirectory(directory, { recursive: true })
    const staging = yield* fs.makeTempDirectoryScoped({
      directory,
      prefix: ".api-reference-",
    })
    yield* fs.writeFileString(path.join(staging, outputMarker), "")
    const channel = { version, revision, repository, output: staging }
    const manifests = []
    for (const info of packages) {
      const manifest = yield* generatePackage(info, channel).pipe(
        Effect.annotateLogs({ package: info.manifest.name }),
      )
      if (manifest) {
        manifests.push(manifest)
      }
    }
    yield* writeManifest(staging, {
      datasetSchemaVersion: 1,
      repository: Domain.EffectRepository,
      release,
      channel: version,
      typedocVersion: TypeDoc.Application.VERSION,
      typedocSchemaVersion: "2.0",
      revision,
      packages: manifests,
    })
    yield* install(staging, output)
    yield* Effect.logInfo(`Generated ${manifests.length} packages in ${output}`)
  }, Effect.scoped)
  return Generate.of({ run })
})

export const layer = Layer.effect(Generate, make).pipe(
  Layer.provide(Process.layer),
)

// TypeDoc emits diagnostics synchronously. Replay them in the package fiber
// so callers retain their Effect logger, annotations and minimum log level.
class TypeDocLogger extends TypeDoc.Logger {
  private readonly messages: Array<Effect.Effect<void>> = []

  override log(message: string, level: TypeDoc.LogLevel) {
    super.log(message, level)
    switch (level) {
      case TypeDoc.LogLevel.Error:
        this.messages.push(Effect.logError(message))
        break
      case TypeDoc.LogLevel.Warn:
        this.messages.push(Effect.logWarning(message))
        break
      case TypeDoc.LogLevel.Info:
        this.messages.push(Effect.logInfo(message))
        break
      case TypeDoc.LogLevel.Verbose:
        this.messages.push(Effect.logDebug(message))
        break
    }
  }

  get flush() {
    return Effect.all(this.messages, { discard: true })
  }
}

function attachLeadingModuleComment(
  app: TypeDoc.Application,
  project: TypeDoc.ProjectReflection,
  sourcePath: string,
  source: string,
): void {
  // Effect uses untagged leading JSDoc for module docs, while TypeDoc requires an explicit file tag.
  const moduleReflection = project.children?.find(
    (reflection) => reflection.kind === TypeDoc.ReflectionKind.Module,
  )
  if (
    moduleReflection === undefined ||
    moduleReflection.comment !== undefined
  ) {
    return
  }

  const match = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source)
  if (match === null) {
    return
  }

  const parsed = splitJsDocComment(match[1] ?? "")
  if (parsed.summary.length === 0) {
    return
  }

  const parseMarkdown = (text: string) =>
    app.converter.parseRawComment(
      new TypeDoc.MinimalSourceFile(text, TypeDoc.normalizePath(sourcePath)),
      project.files,
    ).content
  const comment = new TypeDoc.Comment(
    parseMarkdown(parsed.summary),
    parsed.tags
      .filter(({ tag }) => tag !== "@module" && tag !== "@packageDocumentation")
      .map(
        ({ tag, content }) =>
          new TypeDoc.CommentTag(`@${tag.slice(1)}`, parseMarkdown(content)),
      ),
  )
  comment.sourcePath = TypeDoc.normalizePath(sourcePath)
  moduleReflection.comment = comment
  app.converter.resolveLinks(comment, moduleReflection)
}

function splitJsDocComment(comment: string): {
  readonly summary: string
  readonly tags: ReadonlyArray<JsDocTag>
} {
  const lines = comment
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/, "").replace(/\s+$/, ""))
  const summary: Array<string> = []
  const tags: Array<{ readonly tag: string; readonly lines: Array<string> }> =
    []
  let currentTag:
    | { readonly tag: string; readonly lines: Array<string> }
    | undefined
  let fenced = false

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
    }
    const tagMatch = fenced
      ? null
      : /^\s*(@[a-zA-Z][\w-]*)(?:\s+(.*))?$/.exec(line)
    if (tagMatch !== null) {
      currentTag = { tag: tagMatch[1], lines: [tagMatch[2] ?? ""] }
      tags.push(currentTag)
    } else if (currentTag === undefined) {
      summary.push(line)
    } else {
      currentTag.lines.push(line)
    }
  }

  return {
    summary: summary.join("\n").trim(),
    tags: tags.map(({ tag, lines: content }) => ({
      tag,
      content: content.join("\n").trim(),
    })),
  }
}

function isBarrelModule(module: ModuleInfo, source: string): boolean {
  if (source.includes("@barrel:")) {
    return true
  }
  const sourceFile = TypeScript.createSourceFile(
    module.source,
    source,
    TypeScript.ScriptTarget.Latest,
    false,
    TypeScript.ScriptKind.TS,
  )
  return (
    sourceFile.statements.length > 0 &&
    sourceFile.statements.every(
      (statement) =>
        TypeScript.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined,
    )
  )
}

function isInternalModule(module: ModuleInfo): boolean {
  return module.exportPath.replace(/^\.\//, "").split("/").includes("internal")
}

function nearestBarrel(
  exportPath: string,
  barrels: ReadonlyArray<ModuleInfo>,
): ModuleInfo | undefined {
  return barrels
    .filter(
      (barrel) =>
        barrel.exportPath === "." ||
        exportPath.startsWith(`${barrel.exportPath}/`),
    )
    .sort((left, right) => right.exportPath.length - left.exportPath.length)[0]
}

function normalizeExportEntries(
  exportsField: unknown,
): Array<readonly [string, unknown]> {
  if (
    typeof exportsField === "string" ||
    exportsField === null ||
    Array.isArray(exportsField) ||
    (Predicate.isObject(exportsField) &&
      Object.keys(exportsField).every((key) => !key.startsWith(".")))
  ) {
    return [[".", exportsField]]
  }

  if (!Predicate.isObject(exportsField)) {
    return []
  }

  return Object.entries(exportsField).sort(([left], [right]) =>
    compareStrings(left, right),
  )
}

function sourceTargets(target: unknown): Array<string> {
  if (typeof target === "string") {
    return isTypeScriptSource(target) ? [target] : []
  }
  if (Array.isArray(target)) {
    return target.flatMap(sourceTargets)
  }
  if (Predicate.isObject(target)) {
    return Object.values(target).flatMap(sourceTargets)
  }
  return []
}

function patternMatcher(pattern: string) {
  const parts = pattern.split("*")
  if (parts.length > 2) {
    return Effect.fail(
      new GenerateError({
        message:
          "Only one wildcard is supported in package export patterns: " +
          pattern,
      }),
    )
  }
  return Effect.succeed(
    new RegExp("^" + parts.map(escapeRegExp).join("(.*)") + "$"),
  )
}

function isTypeScriptSource(path: string): boolean {
  return /(?<!\.d)\.(?:[cm]?ts|tsx)$/.test(path)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
