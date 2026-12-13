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
