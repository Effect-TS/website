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
- [Publish](./src/Publish.ts) verifies rendered pages. [GitHub](./src/GitHub.ts) checks release tags and [ObjectStore](./src/ObjectStore.ts) handles storage.

## Build locally

Run commands from the website repository root. If you already have a snapshot in `apps/web/.data/api-reference`, skip generation. Otherwise, point the generator at a local Effect checkout on the branch or tag you want to document.

```sh
vp run api-reference:generate --version v4 --repo ../effect
```

Use `--version v3` with a v3 checkout for the other channel. Astro compiles the snapshot automatically and replaces `apps/web/dist-api` on each build.

```sh
vp -C apps/web exec astro build --root api-renderer
node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
```

To test an archive, substitute the exact version of the core `effect` package in your snapshot. Companion packages can have different versions.

```sh
API_REFERENCE_RELEASE=4.2.0 vp -C apps/web exec astro build --root api-renderer
node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
```

## Inspect or reuse a build

```sh
vp exec api-reference compile --data apps/web/.data/api-reference --output apps/web/.data/api-compiled
```

Check `hits` for reused modules and `symbols.examples` for unresolved or ambiguous references. Add `--previous <compiled-directory>` to reuse verified modules from another build. Add `--prune` instead to treat the existing output as that build and keep only the modules this dataset uses. The output is replaced only after compilation succeeds, and only if it holds nothing but a compiled store.

To skip compilation on subsequent renders, set `API_REFERENCE_DATASET` to the reported `dataset` digest. If you compiled elsewhere, set `API_REFERENCE_STORE` to the absolute path of that directory.

The [compiler](./src/Compiler.ts) stores each module once by content hash. Two releases can reuse a document because Astro builds source links from each release’s Git commit. The [cache](./src/CompilationCache.ts) rechecks link targets before reuse.

- For incorrect links, start with [reflection resolution](./src/Reflection.ts) and the [renderer](../../apps/web/src/features/api-reference/).
- For stale output, compare the [source digests](./src/Digest.ts) with `vp exec api-reference digest compiler` or `vp exec api-reference digest generator`. Local imports are tracked automatically. If a new field affects rendering, include it in the [fingerprint](./src/TypeDoc.ts) and bump the fingerprint version.

## Publish

**Archives are permanent.** Check the local render first. Run [Publish historical API reference](../../.github/workflows/api-archive.yml) on `main` with a published snapshot tag and the exact Effect version. The upstream `effect@<version>` tag must resolve to the snapshot commit. Publishing an archive leaves current pages and search unchanged.

For a current release rollback, run [Publish](../../.github/workflows/publish.yml) manually with both released commit SHAs. Check the unaffected channel before submitting.

### Active snapshot

Current pages and previews use the **active** snapshot, the one production last deployed and verified. It isn't necessarily the newest published release: when a deployment fails, the active snapshot stays where it was. A dispatch for one channel pairs with the other channel of the active snapshot.

Production records it after deploying and verifying links:

```sh
vp exec api-reference snapshot record-active --repository effect-ts/website --tag api-reference-<id> --website-revision <sha>
```

The marker is a GitHub deployment in the `Production` environment with task `api-reference-active`. Recording needs `deployments: write`, and reading it needs `deployments: read`. After creating the marker, recording marks it successful with `auto_inactive: false`, so Actions' own production deployments stay active. If that status update fails, the marker still counts and the command warns on stderr.

`snapshot active` prints the active tag. It reads every page of markers and picks the highest deployment ID. Its `source` is `latest` until the first marker exists, and only then does it fall back to the newest published snapshot. With `--allow-empty`, a repository with neither prints `source=none` and an empty tag instead of failing. A malformed or unreadable marker or page fails the run, with or without the flag. An explicit `--tag` never reads the marker.

### Configure production storage

1. Deploy with `API_REFERENCE_REMOTE` unset to provision the R2 bucket. The website serves current pages.
2. Set the Production variable `API_REFERENCE_BUCKET` to the bucket name. Configure bucket-scoped secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` alongside `CLOUDFLARE_ACCOUNT_ID`.
3. To serve current pages from R2 too, set `API_REFERENCE_REMOTE=true` and run [Production Deployment](../../.github/workflows/production.yml) with `force_full_build` enabled. Repeat the full build after changing shared templates or styles.

To switch current pages back to the website, unset `API_REFERENCE_REMOTE` and force another full build. Archives stay on R2.
