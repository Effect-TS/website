import { assert, test } from "vite-plus/test"
import * as Navigation from "../../../src/features/api-reference/release-navigation.ts"

test("only accepts well formed releases for this channel", () => {
  assert.isTrue(Navigation.isReleaseList("v4", ["4.0.0", "4.1.0-beta.2"]))
  for (const value of ["3.9.0", "04.0.0", "4.0.1-..", "4.0.1-", "../", null]) {
    assert.isFalse(Navigation.isReleaseList("v4", [value]))
  }
})

test("preserves an exact page and fragment, falling back to package then release root", async () => {
  const channel = "/docs/v4/api"
  const root = Navigation.releaseRoot(channel, "4.0.0")
  assert.equal(root, channel + "/releases/4.0.0")
  assert.equal(Navigation.releaseRoot(channel, ""), channel)
  const suffix = "/effect/unstable/http/HttpClient"
  const select = (available: string) =>
    Navigation.destination(
      root,
      suffix,
      "#get",
      async (path) => path === available,
    )
  assert.equal(await select(root + suffix), root + suffix + "#get")
  assert.equal(await select(root + "/effect"), root + "/effect")
  assert.equal(await select(""), root)
  assert.equal(
    await Navigation.destination(root, suffix, "#get", async () => {
      throw new Error("offline")
    }),
    root,
  )
})

test("lists the latest release first, then archived releases newest first", () => {
  const labels = (...args: Parameters<typeof Navigation.releaseOptions>) =>
    Navigation.releaseOptions(...args).map(
      (option) => `${option.release ?? "latest"}:${option.label}`,
    )
  // The catalog's copy of the latest release and other channels are dropped.
  assert.deepEqual(
    labels("v4", "4.2.0", ["4.0.0", "4.2.0", "3.9.0", "4.1.0"], undefined),
    ["latest:4.2.0", "4.1.0:4.1.0", "4.0.0:4.0.0"],
  )
  // Without a known latest release, a viewed release missing from the catalog is still listed.
  assert.deepEqual(labels("v4", undefined, [], "4.0.1"), [
    "latest:v4",
    "4.0.1:4.0.1",
  ])
  // The archive of the latest release is kept while it is the page being read.
  assert.deepEqual(labels("v4", "4.2.0", ["4.2.0"], "4.2.0"), [
    "latest:4.2.0",
    "4.2.0:4.2.0",
  ])
})

test("finds the page below a channel or release root", () => {
  assert.equal(Navigation.pageSuffix("/docs/v4/api"), "")
  assert.equal(Navigation.pageSuffix("/docs/v4/api/"), "")
  assert.equal(
    Navigation.pageSuffix("/docs/v4/api/effect/Option"),
    "/effect/Option",
  )
  assert.equal(
    Navigation.pageSuffix(
      "/docs/v3/api/releases/3.19.0/effect/unstable/http/HttpClient/",
    ),
    "/effect/unstable/http/HttpClient",
  )
  assert.equal(Navigation.pageSuffix("/docs/v4/guides"), "")
})
