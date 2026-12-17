import { assert, test } from "vite-plus/test"
import * as Schema from "effect/Schema"
import * as Dataset from "@website/api-reference/Dataset"
import * as Navigation from "../../../src/features/api-reference/navigation.ts"

const entry = (version: string, modulePath: string) =>
  Schema.decodeSync(Dataset.ModuleEntry)({
    id: version + "/effect/" + modulePath,
    digest: "a".repeat(64),
    data: {
      version,
      modulePath,
      revision: "a".repeat(40),
      packageSlug: "effect",
      packageName: "effect",
      packageVersion: "4.2.0",
      packageDescription: "",
      packageNpmUrl: "",
      packageSourceUrl: "",
      packageModuleCount: 2,
    },
  })

test("keeps archive navigation inside the release and selects the active group", () => {
  const active = entry("v4", "unstable/http/HttpClient")
  const { navigation } = Navigation.navigationIndex(
    [active, entry("v4", "Array")],
    "4.2.0",
  )
  const page = navigation("v4", "effect", active)
  assert.deepEqual(
    page.sidebarSections.map((section) =>
      section.groups.map((group) => group.open),
    ),
    [[false], [true]],
  )
  assert.equal(
    page.mobilePackages[0]?.href,
    "/docs/v4/api/releases/4.2.0/effect",
  )
  assert.deepEqual(
    page.mobileModules.find((item) => item.selected),
    {
      label: "unstable/http/HttpClient",
      href: "/docs/v4/api/releases/4.2.0/effect/unstable/http/HttpClient",
      selected: true,
    },
  )
  assert.throws(
    () => navigation("v4", "missing"),
    "Missing API package v4/missing",
  )
})

test("switches major versions at the same module when present", () => {
  const array = entry("v4", "Array")
  const option = entry("v4", "Option")
  const { navigation } = Navigation.navigationIndex([
    array,
    option,
    entry("v3", "Array"),
  ])
  const v3 = (active: Dataset.ModuleEntry) =>
    navigation("v4", "effect", active).versionLinks.find(
      (link) => link.version === "v3",
    )?.href
  assert.equal(v3(array), "/docs/v3/api/effect/Array")
  assert.equal(v3(option), "/docs/v3/api")
})

test("reuses archive navigation only for the same entries and release", () => {
  const entries = [entry("v4", "Array")]
  const first = Navigation.archiveNavigation(entries, "4.2.0")
  assert.strictEqual(Navigation.archiveNavigation(entries, "4.2.0"), first)
  assert.notStrictEqual(
    Navigation.archiveNavigation([...entries], "4.2.0"),
    first,
  )
  assert.notStrictEqual(Navigation.archiveNavigation(entries, "4.2.1"), first)
})

test("names each channel's latest release only when the build is current", () => {
  const entries = [entry("v4", "Array"), entry("v3", "Array")]
  assert.deepEqual(Navigation.currentReleases(entries, undefined), {
    v4: "4.2.0",
    v3: "4.2.0",
  })
  assert.deepEqual(Navigation.currentReleases(entries, "4.2.0"), {})
})
