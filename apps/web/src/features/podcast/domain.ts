import * as Schema from "effect/Schema"
import { formatPodcastDuration, formatPodcastPublicationDate } from "./utils"

export type EmbedConnectionPhase = "idle" | "connecting" | "connected" | "error"

export type TranscriptFollowMode = "auto" | "paused-by-user"

export interface SrtCue {
  readonly id: string
  readonly startTime: string
  readonly endTime: string
  readonly text: string
}

export type PlayerStatus =
  | "idle"
  | "loading"
  | "ready"
  | "playing"
  | "paused"
  | "ended"
  | "error"

export type PodcastThumbnailPosterQuality =
  | "default"
  | "hqdefault"
  | "mqdefault"
  | "sddefault"
  | "maxresdefault"

export interface PlayerSnapshot {
  readonly videoId: string
  readonly title: string
  readonly status: PlayerStatus
  readonly currentTime: number
}

export interface DebugSnapshot {
  readonly eventCount: number
  readonly lastCommand: "playVideo" | "pauseVideo" | "none"
  readonly lastEvent: string
  readonly lastPlayerState: number | undefined
  readonly lastRawInfo: string
}

export const PodcastEpisodeId = Schema.Trimmed.check(Schema.isNonEmpty()).pipe(
  Schema.brand("PodcastEpisodeId"),
)
export type PodcastEpisodeId = typeof PodcastEpisodeId.Type

export class PodcastChapter extends Schema.Class<
  PodcastChapter,
  { readonly brand: unique symbol }
>("PodcastChapter")({
  id: Schema.String,
  title: Schema.String,
  label: Schema.String,
  startTimeSeconds: Schema.Int,
}) {}

export class PodcastTranscriptCue extends Schema.Class<
  PodcastTranscriptCue,
  { readonly brand: unique symbol }
>("PodcastTranscriptCue")({
  id: Schema.String,
  label: Schema.String,
  text: Schema.String,
  startTimeSeconds: Schema.Int,
  endTimeSeconds: Schema.Int,
}) {}

export class PodcastYouTubeInfo extends Schema.Class<
  PodcastYouTubeInfo,
  { readonly brand: unique symbol }
>("PodcastYouTubeInfo")({
  id: Schema.String,
}) {}

export class PodcastLinks extends Schema.Class<
  PodcastLinks,
  { readonly brand: unique symbol }
>("PodcastLinks")({
  apple: Schema.String,
  spotify: Schema.String,
  youtube: Schema.String,
}) {}

export class PodcastEpisode extends Schema.Class<
  PodcastEpisode,
  { readonly brand: unique symbol }
>("PodcastEpisode")({
  id: PodcastEpisodeId,
  number: Schema.Int,
  title: Schema.String,
  guest: Schema.String,
  company: Schema.String,
  chapters: Schema.Array(PodcastChapter),
  transcript: Schema.Array(PodcastTranscriptCue),
  links: PodcastLinks,
  youtube: PodcastYouTubeInfo,
  duration: Schema.Duration,
  publishedOn: Schema.DateTimeUtc,
}) {
  get formattedDuration(): string {
    return formatPodcastDuration(this.duration)
  }

  get formattedPublicationDate(): string {
    return formatPodcastPublicationDate(this.publishedOn)
  }
}
