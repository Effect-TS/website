import * as ReleaseVersion from "@website/domain/ReleaseVersion"

export function isReleaseList(
  version: string,
  input: unknown,
): input is Array<string> {
  return (
    Array.isArray(input) &&
    input.every((value) => ReleaseVersion.belongsTo(version, value))
  )
}

export function releaseRoot(channel: string, release: string) {
  return release ? channel + "/releases/" + release : channel
}

/** Keep the fragment only on the same page. Fall back to the package, then the channel root. */
export async function destination(
  target: string,
  suffix: string,
  hash: string,
  exists: (path: string) => Promise<boolean>,
) {
  const pkg = suffix.split("/").slice(0, 2).join("/")
  for (const path of new Set([suffix, pkg])) {
    if (!path) {
      continue
    }
    try {
      if (await exists(target + path)) {
        return target + path + (path === suffix ? hash : "")
      }
    } catch {
      break
    }
  }
  return target
}
