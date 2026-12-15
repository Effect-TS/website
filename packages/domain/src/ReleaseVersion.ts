// Shared with the release picker, which runs without the server-side schema runtime.
export const pattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export const channelOf = (release: string) => "v" + release.split(".")[0]

export function belongsTo(channel: string, value: unknown): value is string {
  return (
    typeof value === "string" &&
    pattern.test(value) &&
    channelOf(value) === channel
  )
}

function split(version: string) {
  const dash = version.indexOf("-")
  return dash === -1
    ? { core: version.split("."), prerelease: [] }
    : {
        core: version.slice(0, dash).split("."),
        prerelease: version.slice(dash + 1).split("."),
      }
}

function compareIdentifiers(left: Array<string>, right: Array<string>) {
  for (const [index, a] of left.entries()) {
    const b = right[index]
    if (b === undefined) {
      return 1
    }
    if (a === b) {
      continue
    }
    const numericA = /^\d+$/.test(a)
    const numericB = /^\d+$/.test(b)
    if (numericA && numericB) {
      const difference = BigInt(a) - BigInt(b)
      if (difference === 0n) {
        continue
      }
      return difference < 0n ? -1 : 1
    }
    if (numericA !== numericB) {
      return numericA ? -1 : 1
    }
    return a < b ? -1 : 1
  }
  return left.length - right.length
}

/** Sort validated releases newest first, with stable versions above their prereleases. */
export function newestFirst(left: string, right: string) {
  const a = split(left)
  const b = split(right)
  const core = compareIdentifiers(b.core, a.core)
  if (core !== 0) {
    return core
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    return a.prerelease.length - b.prerelease.length
  }
  return compareIdentifiers(b.prerelease, a.prerelease)
}
