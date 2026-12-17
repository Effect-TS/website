import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { assert, test } from "vite-plus/test"
import {
  createFilesystemBucket,
  localApiReferenceBucketPlugin,
} from "../../../src/features/api-reference/local-bucket"

async function writeObject(
  dir: string,
  key: string,
  value: string,
): Promise<void> {
  const filePath = Path.join(dir, key)
  await Fs.mkdir(Path.dirname(filePath), { recursive: true })
  await Fs.writeFile(filePath, value, "utf8")
}

test("createFilesystemBucket is read-only and supports get and prefix/delimiter/cursor paginated list", async () => {
  const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), "local-bucket-test-"))
  try {
    const bucket = createFilesystemBucket(dir)
    assert.notProperty(bucket, "put")

    assert.isNull(await bucket.get("missing.json"))
    assert.deepEqual(
      await bucket.list({ prefix: "archive/v1/v4/", delimiter: "/" }),
      {
        objects: [],
        truncated: false,
      },
    )

    await writeObject(dir, "archive/v1/v4/4.2.0.json", '{"format":1}')
    await writeObject(dir, "archive/v1/v4/4.3.0.json", '{"format":1}')
    await writeObject(dir, "archive/v1/v4/4.1.0.json", '{"format":1}')
    await writeObject(dir, "archive/v1/v4/nested/4.9.0.json", '{"format":1}')
    await writeObject(dir, "archive/v1/v3/3.19.0.json", '{"format":1}')
    await writeObject(dir, "archive/v1/objects/abc.json", '{"doc":true}')

    const object = await bucket.get("archive/v1/v4/4.2.0.json")
    assert.isNotNull(object)
    assert.equal(await object?.text(), '{"format":1}')
    assert.equal(
      new TextDecoder().decode(await object?.arrayBuffer()),
      '{"format":1}',
    )
    assert.equal(await new Response(object?.body).text(), '{"format":1}')
    assert.match(object?.httpEtag ?? "", /^"[a-f0-9]{64}"$/)

    // Reads reflect the current file, as a republished R2 object would.
    await writeObject(dir, "archive/v1/v4/4.2.0.json", '{"format":2}')
    assert.equal(
      await (await bucket.get("archive/v1/v4/4.2.0.json"))?.text(),
      '{"format":2}',
    )

    // Delimiter "/" lists only direct files under archive/v1/v4/ in lexicographic order.
    const direct = await bucket.list({
      prefix: "archive/v1/v4/",
      delimiter: "/",
    })
    assert.isFalse(direct.truncated)
    assert.isUndefined(direct.cursor)
    assert.deepEqual(
      direct.objects.map((item) => item.key),
      [
        "archive/v1/v4/4.1.0.json",
        "archive/v1/v4/4.2.0.json",
        "archive/v1/v4/4.3.0.json",
      ],
    )

    // Paginated list with limit and cursor walks all direct files cleanly.
    const page1 = await bucket.list({
      prefix: "archive/v1/v4/",
      delimiter: "/",
      limit: 2,
    })
    assert.isTrue(page1.truncated)
    assert.equal(page1.cursor, "archive/v1/v4/4.2.0.json")
    assert.deepEqual(
      page1.objects.map((item) => item.key),
      ["archive/v1/v4/4.1.0.json", "archive/v1/v4/4.2.0.json"],
    )

    const page2 = await bucket.list({
      prefix: "archive/v1/v4/",
      delimiter: "/",
      limit: 2,
      cursor: page1.cursor,
    })
    assert.isFalse(page2.truncated)
    assert.isUndefined(page2.cursor)
    assert.deepEqual(
      page2.objects.map((item) => item.key),
      ["archive/v1/v4/4.3.0.json"],
    )

    // Without delimiter, nested files under prefix are included.
    const recursive = await bucket.list({ prefix: "archive/v1/v4/" })
    assert.deepEqual(
      recursive.objects.map((item) => item.key),
      [
        "archive/v1/v4/4.1.0.json",
        "archive/v1/v4/4.2.0.json",
        "archive/v1/v4/4.3.0.json",
        "archive/v1/v4/nested/4.9.0.json",
      ],
    )
  } finally {
    await Fs.rm(dir, { recursive: true, force: true })
  }
})

test("createFilesystemBucket rejects path traversal keys on get and list", async () => {
  const parent = await Fs.mkdtemp(Path.join(Os.tmpdir(), "local-bucket-safe-"))
  const dir = Path.join(parent, "bucket")
  try {
    await Fs.mkdir(dir)
    await writeObject(parent, "secret.txt", "outside")
    const bucket = createFilesystemBucket(dir)
    for (const badKey of [
      "",
      "/etc/passwd",
      "../secret.txt",
      "a/../../secret.txt",
      "a\\b.json",
      "a/\0b.json",
    ]) {
      assert.isNull(
        await bucket.get(badKey),
        `expected get to reject key ${JSON.stringify(badKey)}`,
      )
    }

    for (const badPrefix of [
      "/etc/",
      "../",
      "a/../../",
      "a\\b/",
      "a/\0b/",
      "..",
      ".",
    ]) {
      assert.deepEqual(await bucket.list({ prefix: badPrefix }), {
        objects: [],
        truncated: false,
      })
    }
  } finally {
    await Fs.rm(parent, { recursive: true, force: true })
  }
})

test("localApiReferenceBucketPlugin is dev-only and resolves cloudflare:workers", () => {
  const plugin = localApiReferenceBucketPlugin("/tmp/example-json420")
  assert.equal(plugin.apply, "serve")
  const resolveId = plugin.resolveId as (id: string) => string | undefined
  const load = plugin.load as (id: string) => string | undefined

  const resolved = resolveId("cloudflare:workers")
  assert.isString(resolved)
  assert.isUndefined(resolveId("other-module"))

  const code = load(resolved!)
  assert.isString(code)
  assert.include(code!, "createFilesystemBucket")
  assert.include(code!, "API_REFERENCE")
})
