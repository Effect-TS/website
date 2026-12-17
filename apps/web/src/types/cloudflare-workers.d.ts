declare module "cloudflare:workers" {
  import type { Bucket } from "@/features/api-reference/serve"
  import type { D1ClientConfig } from "@effect/sql-d1/D1Client"
  import type { RateLimitBinding } from "@/features/motw-vote/guards"

  export const cache: {
    purge(options: { tags: Array<string> }): Promise<{ success: boolean }>
  }

  export const env: {
    readonly API_ARCHIVE_PURGE_SECRET?: string
    readonly API_REFERENCE?: Bucket
    readonly ASSETS: {
      readonly fetch: (request: Request) => Promise<Response>
    }
    /** Module of the Week votes. */
    readonly DB: D1ClientConfig["db"]
    /** Limits how fast one client can vote. */
    readonly MOTW_VOTE_LIMIT: RateLimitBinding
  }
}
