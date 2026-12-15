import { createHash, randomBytes } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import * as Url from "node:url"
import type * as Vite from "vite"
import type {
  Bucket,
  BucketListOptions,
  BucketListResult,
  BucketObject,
} from "./serve"

export interface LocalBucketObject extends BucketObject {
  readonly arrayBuffer: () => Promise<ArrayBuffer>
}

export interface LocalBucket extends Bucket {
  readonly get: (key: string) => Promise<LocalBucketObject | null>
  readonly put: (key: string, value: string) => Promise<void>
  readonly list: (options?: BucketListOptions) => Promise<BucketListResult>
}

const VIRTUAL_MODULE_ID = "\0api-reference-local-bucket"
const MAX_LIST_LIMIT = 1000

function hasUnsafePathChars(value: string): boolean {
  return value.startsWith("/") || value.includes("\0") || value.includes("\\")
}

function resolveKeyPath(rootDir: string, key: string): string | undefined {
  if (key.length === 0 || hasUnsafePathChars(key)) {
    return undefined
  }
  if (
    key.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    return undefined
  }
  const root = Path.resolve(rootDir)
  const resolved = Path.resolve(root, key)
  const relative = Path.relative(root, resolved)
  return relative !== "" &&
    !relative.startsWith("..") &&
    !Path.isAbsolute(relative)
    ? resolved
    : undefined
}

function resolveListStart(
  root: string,
  prefix: string,
): { readonly dir: string; readonly relDir: string } | undefined {
  if (hasUnsafePathChars(prefix)) {
    return undefined
  }
  const lastSlash = prefix.lastIndexOf("/")
  const trailing = lastSlash === -1 ? prefix : prefix.slice(lastSlash + 1)
  if (trailing === "." || trailing === "..") {
    return undefined
  }
  if (lastSlash === -1) {
    return { dir: root, relDir: "" }
  }
  const relDir = prefix.slice(0, lastSlash)
  const dir = resolveKeyPath(root, relDir)
  return dir ? { dir, relDir } : undefined
}

function isMissingFileError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return false
  }
  const code = (error as { code?: unknown }).code
  return code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR"
}

/**
 * Minimal local filesystem substitute for an R2 bucket (dev and tests only).
 * Never bundled into the Worker: the dev Vite plugin uses `apply: "serve"`.
 */
export function createFilesystemBucket(rootDir: string): LocalBucket {
  const root = Path.resolve(rootDir)

  const get = async (key: string): Promise<LocalBucketObject | null> => {
    const filePath = resolveKeyPath(root, key)
    if (!filePath) {
      return null
    }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await Fs.readFile(filePath))
    } catch (error) {
      if (isMissingFileError(error)) {
        return null
      }
      throw error
    }
    const etag = createHash("sha256").update(bytes).digest("hex")
    return {
      httpEtag: `"${etag}"`,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes))
          controller.close()
        },
      }),
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice().buffer,
    }
  }

  const put = async (key: string, value: string): Promise<void> => {
    const filePath = resolveKeyPath(root, key)
    if (!filePath) {
      throw new Error(`Invalid local R2 object key: ${key}`)
    }
    await Fs.mkdir(Path.dirname(filePath), { recursive: true })
    const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    try {
      await Fs.writeFile(tempPath, value, "utf8")
      await Fs.rename(tempPath, filePath)
    } catch (error) {
      await Fs.rm(tempPath, { force: true }).catch(() => {})
      throw error
    }
  }

  const list = async (
    options?: BucketListOptions,
  ): Promise<BucketListResult> => {
    const prefix = options?.prefix ?? ""
    const delimiter = options?.delimiter
    const start = resolveListStart(root, prefix)
    if (!start) {
      return { objects: [], truncated: false }
    }
    const rawLimit = options?.limit
    const limit =
      rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit))
        : MAX_LIST_LIMIT

    const keys: Array<string> = []
    const walk = async (dir: string, relDir: string): Promise<void> => {
      let entries
      try {
        entries = await Fs.readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (isMissingFileError(error)) {
          return
        }
        throw error
      }
      for (const entry of entries) {
        const key = relDir ? `${relDir}/${entry.name}` : entry.name
        if (entry.isFile()) {
          if (
            key.startsWith(prefix) &&
            (!delimiter || !key.slice(prefix.length).includes(delimiter))
          ) {
            keys.push(key)
          }
        } else if (
          entry.isDirectory() &&
          delimiter !== "/" &&
          (key.startsWith(prefix) || prefix.startsWith(`${key}/`))
        ) {
          await walk(Path.join(dir, entry.name), key)
        }
      }
    }

    await walk(start.dir, start.relDir)
    keys.sort()

    const cursor = options?.cursor
    const afterCursor =
      cursor !== undefined ? keys.filter((key) => key > cursor) : keys
    const truncated = afterCursor.length > limit
    const pageKeys = truncated ? afterCursor.slice(0, limit) : afterCursor
    const objects = pageKeys.map((key) => ({ key }))
    return truncated
      ? { objects, truncated: true, cursor: pageKeys.at(-1)! }
      : { objects, truncated: false }
  }

  return { get, put, list }
}

/**
 * Dev-only Vite plugin that overrides `cloudflare:workers` with a local
 * filesystem R2 bucket at `directory`. Never active in builds (`apply: "serve"`).
 */
export function localApiReferenceBucketPlugin(directory: string): Vite.Plugin {
  const resolvedDir = Path.resolve(directory)
  const localBucketModule = Url.fileURLToPath(import.meta.url)
  return {
    name: "api-reference-local-bucket",
    apply: "serve",
    resolveId: (id) =>
      id === "cloudflare:workers" ? VIRTUAL_MODULE_ID : undefined,
    load: (id) =>
      id === VIRTUAL_MODULE_ID
        ? [
            `import { createFilesystemBucket } from ${JSON.stringify(localBucketModule)}`,
            `export const env = {`,
            `  API_REFERENCE: createFilesystemBucket(${JSON.stringify(resolvedDir)}),`,
            `}`,
          ].join("\n")
        : undefined,
  }
}
