export const PREVIEW_JSON_ARCHIVE_EVENT = "pull_request_target"
export const PREVIEW_JSON_ARCHIVE_BRANCH = "t3/api-json-archive-prototype"
export const PREVIEW_JSON_ARCHIVE_RELEASE = "4.2.0"
export const PREVIEW_JSON_ARCHIVE_PATH = `/docs/v4/api/releases/${PREVIEW_JSON_ARCHIVE_RELEASE}`

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/
const REVISION_PATTERN = /^[A-Za-z0-9._-]+$/

export const previewApiReferenceBucketName = (pullRequest: number): string =>
  `effect-website-api-pr-${pullRequest}`

export const parsePreviewPullRequest = (
  value: string | number | undefined,
): number | undefined => {
  const parsed =
    typeof value === "string" && POSITIVE_INTEGER_PATTERN.test(value)
      ? Number(value)
      : value
  return typeof parsed === "number" &&
    Number.isSafeInteger(parsed) &&
    parsed > 0
    ? parsed
    : undefined
}

export const isValidWebsiteRevision = (value: string | undefined): boolean => {
  const revision = value?.trim() ?? ""
  return (
    revision !== "." && revision !== ".." && REVISION_PATTERN.test(revision)
  )
}

export const isPreviewJsonArchiveBranch = (
  env: Readonly<Record<string, string | undefined>>,
): boolean =>
  env.GITHUB_EVENT_NAME === PREVIEW_JSON_ARCHIVE_EVENT &&
  env.GITHUB_HEAD_REF === PREVIEW_JSON_ARCHIVE_BRANCH

export interface PreviewJsonArchiveDeploymentInput {
  readonly eventName: string | undefined
  readonly headRef: string | undefined
  readonly pullRequest: string | number | undefined
  readonly stage: string | undefined
}

// The prototype branch, opened through pull_request_target, deploying to the
// stage of its own pull request. Callers check the website revision separately.
export const isPreviewJsonArchiveDeployment = (
  input: PreviewJsonArchiveDeploymentInput,
): boolean => {
  const pullRequest = parsePreviewPullRequest(input.pullRequest)
  return (
    isPreviewJsonArchiveBranch({
      GITHUB_EVENT_NAME: input.eventName,
      GITHUB_HEAD_REF: input.headRef,
    }) &&
    pullRequest !== undefined &&
    input.stage === `pr-${pullRequest}`
  )
}

export const resolveAstroJsonArchivesOptIn = (
  env: Readonly<Record<string, string | undefined>>,
): boolean =>
  env.API_REFERENCE_JSON_ARCHIVES === "true" ||
  (env.API_REFERENCE_JSON_ARCHIVES !== "false" &&
    isPreviewJsonArchiveDeployment({
      eventName: env.GITHUB_EVENT_NAME,
      headRef: env.GITHUB_HEAD_REF,
      pullRequest: env.PULL_REQUEST,
      stage: env.STAGE,
    }) &&
    isValidWebsiteRevision(env.WEBSITE_REVISION))
