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

/** What a page tells its version picker: the archived release it shows, if any, and each channel's latest release when the build knows it. */
export interface ReleaseContext {
  readonly release: string | undefined
  readonly current: Readonly<Record<string, string>>
}

export interface ReleaseOption {
  /** Absent for the channel's latest release, served from the channel root. */
  readonly release: string | undefined
  readonly label: string
}

/**
 * The channel's releases, newest first: its latest release, named by the
 * channel when its version is unknown, then each archived one. The release
 * being viewed is listed even when the catalog misses it. An archive of the
 * latest release is only listed while viewed.
 */
export function releaseOptions(
  channel: string,
  current: string | undefined,
  archived: ReadonlyArray<string>,
  viewing: string | undefined,
): Array<ReleaseOption> {
  const releases = new Set(archived)
  if (viewing && ReleaseVersion.belongsTo(channel, viewing)) {
    releases.add(viewing)
  }
  if (current !== viewing) {
    releases.delete(current ?? "")
  }
  return [
    { release: undefined, label: current ?? channel },
    ...[...releases]
      .filter((release) => ReleaseVersion.belongsTo(channel, release))
      .sort(ReleaseVersion.newestFirst)
      .map((release) => ({ release, label: release })),
  ]
}

/** The page path below a channel or release root, such as `/effect/Option`. */
export function pageSuffix(pathname: string) {
  const root = /^\/docs\/v\d+\/api(?:\/releases\/[^/]+)?/.exec(pathname)
  return root ? pathname.slice(root[0].length).replace(/\/$/, "") : ""
}
