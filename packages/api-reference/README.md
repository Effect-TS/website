# API reference builds

The snapshot CLI generates and verifies TypeDoc snapshots. The compiler resolves module links within each major version and writes a dataset that Astro and Mixedbread can read independently.

## Where to make changes

- `Reflection.ts` reads raw snapshot manifests, verifies TypeDoc files and resolves module and symbol links within a channel. Each package’s source index is built on its first symbol lookup. Astro can read the manifests alone when it only needs module metadata.
- `TypeDoc.ts` describes the fields the renderer reads. On a cache miss, the reader checks the digest first, then validates the original JSON object with an Ajv predicate compiled from the Effect schema. Effect reports the failing field path for invalid input. Keeping the original object preserves extra TypeDoc fields and property order for fingerprinting.
- Start in `Compiler.ts` for the order of compilation and the limits on parallel work. `CompilationCache.ts` decides whether a module can be reused from this build or a previous one.
- `Dataset.ts` owns the manifest and selects channels for a release. `ModuleDocument.ts` defines the serialized module. Both the renderer and search read documents through the dataset service.
- `Artifacts.ts` handles local reads, integrity checks and atomic writes. A missing cache entry can be rebuilt. A missing document referenced by a published manifest is an error.
- Update `BuildInputs.ts` when adding files that affect generated snapshots or compiled output. The local tools and CI use these lists to invalidate cached work.

## How versions share documentation

The compiled manifest stores one record per channel. For example, `channels.v4` holds the Effect repository, Git commit, core release and packages. Each package has its own version and metadata. A module in that package needs only its path and the SHA-256 digest of its document.

For `effect/Array`, the compiler writes declarations, comments, examples and structured source locations into `objects/<digest>.json`. The renderer combines each repository-relative path and line with the channel commit to generate the GitHub link. External source URLs remain external. Two releases can therefore share a document while linking to different commits. The raw snapshot includes a SHA-256 checksum for each reflection and a versioned fingerprint for reuse. The generator computes both while serializing TypeDoc output. The fingerprint preserves numeric link relationships, declaration signatures, comments, examples and source positions while ignoring shifts in reflection IDs and repository revisions.

For verified snapshots, the compiler looks up each module by compiler identity, module ID and fingerprint. Older snapshots and unknown fingerprint versions use the raw checksum. Each record in `inputs/` includes the document digest and the answers to module and symbol lookups, including unresolved links. The compiler checks the record checksum, repeats the lookups against the current channel and verifies the document bytes. A mismatch triggers conversion from the verified raw reflection. When changing what the renderer consumes, update the projection and bump its version if old fingerprints could hide a change.

The release comes from the core `effect` package. A companion package can have a different version. Older raw snapshots without an explicit release derive it from the core package during ingestion. A local build of a single companion package may omit the core package and cannot identify a historical release.

Compiled manifests use format 3. To migrate a format 2 cache, rerun the compile command below against the original snapshot and use the new dataset ID. The raw snapshot does not need to be regenerated.

## Local builds

Run these commands from the workspace root with a verified snapshot in `apps/web/.data/api-reference`.

```sh
vp exec api-reference compile --data apps/web/.data/api-reference --output apps/web/.data/api-compiled
vp -C apps/web exec astro build --root api-renderer
node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
```

To seed an empty output directory from a previous build, add `--previous <compiled-directory>`. CI restores the exact snapshot first, then looks for a cache with the same OS, format and compiler inputs. On a partial match it copies only verified hits into a fresh output directory. This limits each saved cache to one dataset. Local builds that share an output directory retain earlier datasets.

The renderer automatically compiles the local snapshot when there is no explicit dataset. The CLI reports the dataset digest, cache hits, new object bytes, elapsed milliseconds and peak RSS in KiB. Set `API_REFERENCE_DATASET` to that digest and `API_REFERENCE_STORE` to the absolute compiled directory to render without the raw snapshot. Keep the manifest and its referenced objects together.

To render one archive, supply an exact version present in the dataset.

```sh
API_REFERENCE_RELEASE=4.2.0 vp -C apps/web exec astro build --root api-renderer
node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
```

Each standalone build replaces `apps/web/dist-api`. It emits HTML, hashed assets and a file manifest for each rendered channel. Archive links stay under `/docs/v4/api/releases/4.2.0`. The version picker reads the channel catalog at runtime and checks the target module and package before falling back to the landing page. It carries the fragment across when the module exists. A removed declaration may leave a fragment with no matching anchor.

Search consumes only the active snapshot for each major. CI sets `API_REFERENCE_CURRENT_DATASET` for both the website and Mixedbread. Archive jobs never run search synchronization. The archive verifier checks internal archive destinations. Links from an archive to the live site are outside that build.

## Deployment

Local generation and rendering do not need a published tag. Before writing a snapshot release to GitHub or publishing a render to R2, the CLI checks the upstream `effect@<version>` tag against the recorded commit. An annotated tag must resolve to that commit. An unavailable or mismatched tag stops publication.

For an automatic release dispatch, the incoming commit must equal or descend from the latest published commit for that channel. To intentionally roll back, trigger the Publish workflow manually with both released commit SHAs. Verify the unaffected channel before submitting.

1. Deploy with `API_REFERENCE_REMOTE` unset. Alchemy provisions the retained production R2 bucket and binds it to the Worker as `API_REFERENCE`. Current pages continue to build with the website. Previews have no production bucket binding.
2. Set the Production variable `API_REFERENCE_BUCKET` to the provisioned bucket name. Configure bucket-scoped credentials as `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. The publisher also reads the existing `CLOUDFLARE_ACCOUNT_ID`.
3. Run the **Publish historical API reference** action on main for a published snapshot tag and exact Effect version. Verify its landing page, source links, navigation and assets. Repeat for each desired release. A different render cannot replace an existing archive.
4. To move current channels to R2, set the Production variable `API_REFERENCE_REMOTE=true` and run a **forced full production build** before ordinary deploys resume. This stages both current channel renders and checks their links before switching the website routes. Subsequent snapshot deployments and forced builds refresh the channels. Force a build when changing shared templates or styles. Other website builds read snapshot metadata for voting and Open Graph cards and skip API page rendering.

The publishing command is `vp exec api-reference publish-render --data apps/web/dist-api --version v4`. The render manifest determines whether this publishes an archive or changes the current pointer. The publisher reads back uploaded files and compares hashes before conditionally updating the channel catalog. A concurrent update fails the write. Inspect the catalog before retrying. Partial uploads are unreachable through the catalog and reusable on retry.

Each channel commits independently. Mixedbread synchronization happens separately after deployment. If a later step fails, rerun that step or redeploy the previous verified snapshot with the appropriate search scope. To return current routes to website assets, unset `API_REFERENCE_REMOTE` and force a full production build. Historical routes keep using R2.

## Symbol diagnostics

The compiler reports `symbols.counts` in its JSON statistics. Each distinct TypeDoc symbol target counts once per referring module, including cache hits. `External` means the package is outside the loaded channel, which can happen in a partial build. The first five missing, ambiguous or invalid internal targets appear in `symbols.examples` in manifest order. These diagnostics cover module destinations for symbol references. Numeric reflection IDs, declaration anchors and Markdown links are outside their scope.
