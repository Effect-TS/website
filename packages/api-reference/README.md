# API reference

Each major version has a **current** reference, such as `/docs/v4/api`. An **archive** captures one exact release at a permanent URL, such as `/docs/v4/api/releases/4.2.0`. Search covers only the current release of each major.

```mermaid
flowchart TD
  A[Effect checkout] -->|Generate with TypeDoc| B[Snapshot]
  B -->|Verify files and resolve links| C[Compiled dataset]
  C --> D[Astro]
  C -->|Current releases only| E[Mixedbread search]
  D --> F[Current pages]
  D --> G[Release archive]
```

## Where to make changes

- [Generate](./src/Generate.ts) reads the checkout and writes a snapshot. [TypeDoc](./src/TypeDoc.ts) defines the reflection format and fingerprints.
- [Compiler](./src/Compiler.ts) resolves links through [Reflection](./src/Reflection.ts) and builds [dataset documents](./src/Dataset.ts). [Signature](./src/Signature.ts) prints types and [Documentation](./src/Documentation.ts) renders comments and examples.
- [Snapshot](./src/Snapshot.ts) prepares, packages, publishes and restores snapshots. [Publish](./src/Publish.ts) builds render manifests and uploads verified renders. [GitHub](./src/GitHub.ts) manages releases, tags and active markers, and [ObjectStore](./src/ObjectStore.ts) handles R2 storage.
- [Link verification](../../apps/web/src/features/api-reference/link-verification.ts) checks generated API pages during Astro builds.

## Build locally

For the opt-in experiment with dynamic historical pages, see [JSON archives](./JSON-ARCHIVES.md). The regular build below still publishes static HTML.

Run commands from the website repository root. If you already have a snapshot in `apps/web/.data/api-reference`, skip generation. Otherwise point the generator at a local Effect checkout on the branch or tag you want to document.

```sh
vp run api-reference:generate --version v4 --repo ../effect
```

Use `--version v3` with a v3 checkout for the other channel. Astro compiles the snapshot automatically, runs the `api-reference-link-verification` hook before `prepareRender` writes render manifests, and replaces `apps/web/dist-api` on each build.

```sh
vp -C apps/web exec astro build --root api-renderer
```

The same TypeScript Astro hook verifies local website builds before Alchemy uploads the Worker. Remote metadata-only Worker builds with `API_REFERENCE_REMOTE=true` skip it because they render no API pages.

To test an archive, substitute the exact version of the core `effect` package in your snapshot. Companion packages can have different versions.

```sh
API_REFERENCE_RELEASE=4.2.0 vp -C apps/web exec astro build --root api-renderer
```

## Inspect or reuse a build

```sh
vp exec api-reference compile --data apps/web/.data/api-reference --output apps/web/.data/api-compiled
```

Check `hits` for reused modules and `symbols.examples` for unresolved or ambiguous references. Add `--previous <compiled-directory>` to reuse verified modules from another build. Add `--prune` instead to treat the existing output as that build and keep only the modules this dataset uses. The output is replaced only after compilation succeeds, and only if it holds nothing but a compiled store.

To skip compilation on subsequent renders, set `API_REFERENCE_DATASET` to the reported `dataset` digest. If you compiled elsewhere, set `API_REFERENCE_STORE` to the absolute path of that directory.

The [compiler](./src/Compiler.ts) stores each module once by content hash. Two releases can reuse a document because Astro builds source links from each release's Git commit. The [cache](./src/CompilationCache.ts) rechecks link targets before reuse.

- For incorrect links, start with [reflection resolution](./src/Reflection.ts) and the [renderer](../../apps/web/src/features/api-reference/).
- For stale output, compare the [source digests](./src/Digest.ts) with `vp exec api-reference digest compiler` or `vp exec api-reference digest generator`. Local imports and resolved package dependencies are tracked automatically. If a new field affects rendering, include it in the [fingerprint](./src/TypeDoc.ts) and bump the fingerprint version.

## Publish

**Archives are permanent.** Check the local render first. Run [Publish historical API reference](../../.github/workflows/api-archive.yml) on `main` with a published snapshot tag and the exact Effect version. The upstream `effect@<version>` tag must resolve to the snapshot commit. Publishing an archive leaves current pages and search unchanged.

The archive workflow checks the layout and code assets in Chromium at mobile and desktop widths before uploading. To repair a broken render, use the same snapshot and version and set `replace_render` to the render ID printed by the previous publication. Leave it blank for normal publication. A repair stages new files and switches only that release if the catalog still matches. It retains the old files.

To roll back to an existing published snapshot, run [Production Deployment](../../.github/workflows/production.yml) manually on `main` with `api_reference_snapshot` set to that snapshot tag. That deploys, records and indexes the snapshot without running [Publish](../../.github/workflows/publish.yml) manually with two commit SHAs. Reserve manual Publish for creating a snapshot from two specific commits that have no existing release. Publish pins one live `main` revision from snapshot resolution through generation, packaging and deployment.

### Active snapshot

Current pages and previews use the active snapshot, the one production last deployed and verified. It is not always the newest published release. A single-channel dispatch pairs with the other channel of the active snapshot.

Only [Production Deployment](../../.github/workflows/production.yml) records the active snapshot, running `snapshot record-active` after the deploy succeeds and links verify. See [the workflow guide](../../.github/WORKFLOWS.md#active-snapshot) for bootstrap, rollback and recovery steps.

The marker is a GitHub deployment in the `Production` environment with task `api-reference-active`. Recording needs `deployments: write`, and reading needs `deployments: read`. A deployment that fails before `record-active` leaves the marker unchanged. `snapshot record-active` validates the POST response directly without rereading the marker list, so a failed or invalid creation response fails the step even if GitHub created the marker. It then marks the deployment successful with `auto_inactive: false` so Actions' own production deployments stay active. If that status update fails, the marker still counts and the command warns on stderr without failing.

`snapshot active` reads every page of markers, picks the highest deployment ID, and prints its tag with `source=marker`. Only when no marker exists does it fall back to the newest published snapshot with `source=latest`. When neither a marker nor a published release exists, it fails unless `--allow-empty` is set, which prints `source=none` and an empty tag. While `source` is `latest`, `snapshot prepare` refuses to publish a new release until production records a marker. A malformed marker or failed read response fails the run, with or without `--allow-empty`. An explicit `--tag` never reads the marker.

### Configure production storage

1. Deploy with `API_REFERENCE_REMOTE` unset to provision the R2 bucket. The website serves current pages.
2. Create an R2 token with Object Read & Write access limited to the [API reference bucket](../../stacks/config.ts). Save its S3 credentials as `access_key_id` and `secret_access_key` in the `Cloudflare - API Reference` item in the `Effect Website` vault.
3. Deploy the [GitHub stack](../../stacks/github.ts) to set the repository variable `API_REFERENCE_BUCKET` and the `Production` environment secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
4. To serve current pages from R2 too, set `API_REFERENCE_REMOTE=true` and run [Production Deployment](../../.github/workflows/production.yml) with `force_full_build` enabled. Repeat the full build after changing shared templates or styles.

To switch current pages back to the website, unset `API_REFERENCE_REMOTE` and force another full build. Archives stay on R2.
