# API reference builds

The snapshot CLI still generates and verifies TypeDoc snapshots. The compiler reads one snapshot and links each module against the other modules in its major version. It stores linked declarations, Markdown, HTML and examples under their SHA-256 hashes. A dataset manifest maps each module to a document, package metadata and source revision. Identical documents can share storage across releases. The compiler still processes changed raw reflections to establish that they are equivalent.

## Local builds

Run these commands from the workspace root with a verified snapshot in `apps/web/.data/api-reference`.

```sh
vp exec api-reference compile --data apps/web/.data/api-reference --output apps/web/.data/api-compiled
vp -C apps/web exec astro build --root api-renderer
node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
```

The renderer automatically compiles the local snapshot when there is no explicit dataset. The CLI reports the dataset digest, cache hits, new object bytes, elapsed milliseconds and peak RSS in KiB. Set `API_REFERENCE_DATASET` to that digest and `API_REFERENCE_STORE` to the absolute compiled directory to render without the raw snapshot. Keep the manifest and its referenced objects together.

To render one archive, supply an exact version present in the dataset.

```sh
API_REFERENCE_RELEASE=4.2.0 vp -C apps/web exec astro build --root api-renderer
node apps/web/scripts/verify-api-reference-links.mjs apps/web/dist-api
```

Each standalone build replaces `apps/web/dist-api`. It emits HTML, hashed assets and a file manifest for each rendered channel. Archive links stay under `/docs/v4/api/releases/4.2.0`. The version picker reads the channel catalog at runtime and checks the target module and package before falling back to the landing page. It carries the fragment across when the module exists. A removed declaration may leave a fragment with no matching anchor.

Search consumes only the active snapshot for each major. CI sets `API_REFERENCE_CURRENT_DATASET` for both the website and Mixedbread. Archive jobs never run search synchronization. The archive verifier checks internal archive destinations. Links from an archive to the live site are outside that build.

## Deployment

1. Deploy with `API_REFERENCE_REMOTE` unset. Alchemy provisions the retained production R2 bucket and binds it to the Worker as `API_REFERENCE`. Current pages continue to build with the website. Previews have no production bucket binding.
2. Set the Production variable `API_REFERENCE_BUCKET` to the provisioned bucket name. Configure bucket-scoped credentials as `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. The publisher also reads the existing `CLOUDFLARE_ACCOUNT_ID`.
3. Run the **Publish historical API reference** action on main for a published snapshot tag and exact Effect version. Verify its landing page, source links, navigation and assets. Repeat for each desired release. A different render cannot replace an existing archive.
4. To move current channels to R2, set the Production variable `API_REFERENCE_REMOTE=true` and run a **forced full production build** before ordinary deploys resume. This stages both current channel renders and checks their links before switching the website routes. Subsequent snapshot deployments and forced builds refresh the channels. Force a build when changing shared templates or styles. Other website builds read snapshot metadata for voting and Open Graph cards and skip API page rendering.

The publishing command is `vp exec api-reference publish-render --data apps/web/dist-api --version v4`. The render manifest determines whether this publishes an archive or changes the current pointer. The publisher reads back uploaded files and compares hashes before conditionally updating the channel catalog. A concurrent update fails the write. Inspect the catalog before retrying. Partial uploads are unreachable through the catalog and reusable on retry.

Each channel commits independently. Mixedbread synchronization happens separately after deployment. If a later step fails, rerun that step or redeploy the previous verified snapshot with the appropriate search scope. To return current routes to website assets, unset `API_REFERENCE_REMOTE` and force a full production build. Historical routes keep using R2.
