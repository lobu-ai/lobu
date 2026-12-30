# Releasing

The published packages ship as a synchronized release: `@lobu/core`, `@lobu/cli`, `@lobu/connector-sdk`, `@lobu/connector-worker`, `@lobu/embeddings`, `@lobu/client`, and `@lobu/promptfoo-provider`. (The previously published `lobu` unscoped package was retired when its commands moved into `@lobu/cli` as the `lobu memory` namespace.) [release-please](https://github.com/googleapis/release-please) reads conventional commits on `main` and drives versioning. Both channels are dispatched from `publish-packages.yml`. Stable publication supports npm OIDC trusted publishing with `NPM_TOKEN` as a fallback; the canary channel calls the reusable `publish-canary.yml` and uses OIDC only. One trusted-publisher entry per package covers both — see [Canary publication](#canary-publication).

The CLI also publishes four generated runtime packages at the same exact version: `@lobu/runtime-server`, `@lobu/runtime-device`, `@lobu/runtime-postgres`, and `@lobu/runtime-embeddings`. Its packaged runtime manifest pins these components, which commands install on demand. Include all four in artifact, provenance, and registry-availability checks; a published CLI alone does not establish that its runtime components are available.

## Flow

1. Merge feature PRs into `main` with conventional commit messages.
2. The push to `main` starts `build-images.yml` and `ci.yml`. `release-please.yml` runs on the `workflow_run` completion of either one and attests the pair before touching anything: the image run must be a completed-success push to a commit still reachable from `main`, all seven required image jobs must be completed-success, and there must be an exact successful `ci.yml` push run for the same commit. Whichever finishes first finds the other not green yet and exits without waiting; the completion of the second one releases. Push image builds coalesce to the newest commit, so a commit whose image build was skipped never releases on its own; the next built commit carries its manifest version. An hourly scheduled run is the backstop for a lost wakeup: it attests the newest commit with both runs green and cuts its release if the version is unreleased, without refreshing the release PR. Writes are serialized in one `release-please-write` queue.
3. Against that attested commit, release-please opens a `chore(main): release lobu <version>` PR with bumped `package.json`s and a generated `CHANGELOG.md`. It runs with `skip-github-release: true`, so it never creates the tag or the release itself. When the open release PR is already built on `main`'s tip, the refresh is skipped so its CI and review survive; a manual dispatch always refreshes.
4. Merging the release PR repeats steps 2–3 for the new commit. The workflow then asks whether the attested commit's manifest version already has a stable `lobu-v<version>` GitHub release; if it does not, it creates the tag and release bound to that exact attested SHA. The question is deliberately about the release list rather than about whether the attested commit is the one that bumped the manifest — keyed on a parent diff, the release could only be cut while the bump commit was still `main`'s tip, so anything merging behind the release PR stranded it permanently. Publishing the release starts `build-images.yml` again, now on a `release` event. One consequence of asking the release list rather than the parent commit: if the bump commit's own image build does not get to cut the release, the tag binds to a later `main` tip instead, and release-please computes the following changelog from that tag — so commits that landed in the gap do not appear in the next `CHANGELOG.md`. That is deliberate; a release that ships with a short changelog is strictly better than a release that never ships at all.
5. That release run pushes candidate image tags outside Flux's policy, boots the app candidate by immutable digest in `app-image-smoke`, then runs `promote-images` to publish the deployment and release tags from the tested digests. Only after promotion succeeds does `trigger-package-publish` dispatch `publish-packages.yml` from `main` with the release tag and its own run id. Automated npm publication is therefore downstream of a green image smoke and successful promotion — a red or still-queued image build leaves the version unpublished rather than shipping an unverified tree.

Every provenance decision in that chain is one subcommand of `scripts/release-provenance.mjs`, covered by `scripts/__tests__/release-publish-order.test.ts`. Change the attestation policy there, not in the workflow YAML.

To force a specific version, land a commit on `main` whose body contains `Release-As: 7.2.0`; release-please then opens or updates the release PR for that version.

Only stable `X.Y.Z` versions can be released. The attestation chain rejects anything else — `parseStableVersion` in `scripts/release-provenance.mjs` throws, so a prerelease `Release-As:` fails the release step with `invalid stable Lobu version` rather than shipping. Use the manual canary channel below for a prerelease.

## Canary publication

No canary is published automatically. A maintainer dispatches **Publish Packages** (`publish-packages.yml`) from `main` with channel `canary` and leaves the stable-only inputs empty. That workflow calls `publish-canary.yml`, and the run attests the dispatched commit before any repository code executes — a completed-success `build-images` push run for that exact SHA, every required image job green, an exact successful `ci.yml` run, and the SHA still reachable from `main` — then packs the candidate with `scripts/pack-cli-smoke.mjs` and drives the installed CLI before anything reaches the registry. `node scripts/canary-publish.mjs check <version>` then rejects a candidate that is not a descendant of the commit a package's current `canary` tag names, so a late dispatch cannot move `canary` backwards.

Publication itself is `npm publish --tag canary`: the tag moves as part of the publish because a separate `npm dist-tag add` cannot authenticate through OIDC. The Linux `published-artifact-smoke` matrix is therefore a post-publication check, not a gate. If an artifact defect is confirmed, the canary is already on the registry and needs `npm deprecate` plus a newer canary. If the only failure is an exact runtime version returning 404 during registry propagation, wait for that version to become available, preserve the first failure, and rerun the unchanged failed smoke jobs.

For dogfooding and bug reports, pin the full version printed by the successful publication run and record `lobu --version`. A package manager can resolve a cached `canary` tag to an older build; an exact version removes that ambiguity. Keep stable `latest` unchanged when publishing a canary.

The entry point stays the already trusted `publish-packages.yml`. npm's [trusted-publisher troubleshooting](https://docs.npmjs.com/trusted-publishers/) notes that with `workflow_call` the check may match the parent workflow rather than the file running `npm publish`, and asks for `id-token: write` at both levels — which the `canary` caller job and the reusable `publish` job both grant. So each package keeps its existing `lobu-ai/lobu` / `publish-packages.yml` / `production` trusted publisher with direct publishing allowed, and no second entry is needed. The canary publish step sets no `NODE_AUTH_TOKEN`, so npm authenticates through OIDC alone. Trusted publishing needs npm ≥ 11.5.1, supplied by `node-version: 24`.

Dispatch a canary from the CLI with:

```bash
gh workflow run publish-packages.yml --repo lobu-ai/lobu --ref main -f channel=canary
```

Stable release dispatches keep the default `stable` channel and their existing release-tag and image-run attestation, which the canary channel skips.

## Commit prefixes → version bump

| Prefix | Effect |
| --- | --- |
| `feat:` | minor |
| `fix:` | patch |
| `feat!:` / `BREAKING CHANGE:` footer | major |
| `docs:` `chore:` `ci:` `test:` `style:` `refactor:` `perf:` | changelog only, no bump |

Scope is optional (`feat(gateway): ...`). Breaking changes go in the footer:

```
feat(gateway): rename runtime credential resolver contract

BREAKING CHANGE: RuntimeProviderCredentialResolver now returns
`{ credential?, credentialRef?, authType }` instead of a bare string.
```

## Adding a new published package

1. `release-please-config.json` — add to `packages["."].extra-files[]`:
   ```json
   { "type": "json", "path": "packages/<new-pkg>/package.json", "jsonpath": "$.version" }
   ```
   (`extra-files[]` is also where the synchronized version is propagated to `charts/lobu/Chart.yaml` — both `$.version` and `$.appVersion` are bumped there on every release.)
2. `scripts/publish-packages.mjs` — add to the `PACKAGES` array (use `transform: rewriteWorkspaceRefs` if it has `workspace:*` deps), keeping dependencies ahead of their dependents and `@lobu/cli` last.
3. Bootstrap it on npm and register the shared `publish-packages.yml` trusted publisher before the next canary dispatch. Until the package exists, `canary-publish.mjs check` cannot read its dist-tags and the whole canary run fails closed.

## Recovery

**Release PR version looks wrong** — land a commit on `main` whose body contains `Release-As: <version>`. release-please updates the open release PR on its next run.

**Publish step fails after release PR merge** — re-running `release-please.yml` does NOT re-publish: the release already exists, so no new release event fires and nothing dispatches the publish. Recover from the artifact side instead:

- **`build-images` failed or was evicted** — re-run that run (`gh run rerun <id>`). A successful `app-image-smoke` and `promote-images` re-fire `trigger-package-publish` on their own.
- **`build-images` is green but `publish-packages` failed** — re-dispatch it from `main`, naming the release tag and the exact producing run. Both inputs are required and there is no fallback that guesses either one:
  ```bash
  gh workflow run publish-packages.yml --ref main \
    -f release_tag=lobu-v<version> \
    -f image_run_id=<the build-images run id for the release event>
  ```
  The workflow must be dispatched from `main` so it runs main's policy; the release tag is data, not the ref.
- **`release-please.yml` did not release a merged version bump** — a run exits early, as a notice rather than a failure, when the other half of the pair is not green yet, and the later completion releases. If the bump commit's CI or image build failed, the next commit with both green carries the version, and the hourly backstop picks it up. To release without waiting, dispatch it manually from `main` with the exact producing run once that commit's CI is green: `gh workflow run release-please.yml --ref main -f image_run_id=<build-images run id>`. A manual dispatch fails when the commit's CI is not green, and does not wait for it.

`publish-packages.mjs` publishes the CLI last, after every `@lobu` package it downloads can be fetched from npm. npm can take many minutes to serve an upload it has accepted, so the script waits up to 60 minutes. If a package is still missing, the job fails with the CLI unpublished and the previous CLI stays the installed version. Re-run the failed job to continue.

`publish-packages.mjs` skips already-published packages. A canary retry verifies that each skipped package already has the matching `canary` tag, which was set by its successful publish. If that tag is missing, different, or unreadable, the retry stops; retry after registry propagation, or publish from a newer main commit if the mismatch persists. OIDC cannot repair a tag separately.

**Helm publish says the chart package is private** — GitHub does not expose a package-visibility update API. A package administrator must open the `charts/lobu` package settings once and change its visibility to **Public**. Organization owners have admin permission to organization packages. Re-run the failed Helm workflow afterward. The workflow verifies the live package visibility and fails closed; it never treats a private chart as a successful public release.

**Bad build reached npm** — prefer deprecation over unpublish:
```bash
npm deprecate '@lobu/core@<bad-version>' "broken build, use <good-version>"
```
Then land a fix and let release-please cut a patch (e.g. `6.1.2`).

## Manual publish fallback

If CI is broken and you need a hotfix:

```bash
npm login --auth-type=web
node scripts/publish-packages.mjs patch        # bump + build + publish
node scripts/publish-packages.mjs 6.2.0        # explicit version
node scripts/publish-packages.mjs --skip-bump  # publish current version
```

After a local publish, land a `chore(main): release lobu <version>` commit on `main` so `.release-please-manifest.json` stays in sync.

## Verify

```bash
for pkg in @lobu/core @lobu/cli @lobu/connector-sdk @lobu/connector-worker @lobu/embeddings @lobu/client @lobu/promptfoo-provider; do
  npm view "$pkg" version
done
```

All versions should match the release PR.
