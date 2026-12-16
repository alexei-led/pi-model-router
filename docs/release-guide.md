# Release guide

This procedure is for maintainers. Use npm and the Node.js version selected by `fnm`.

## Prepare

1. Start with a clean branch from `main`.
2. Run `npm version patch --no-git-tag-version` for a patch release, or
   `npm version minor --no-git-tag-version` for a minor release. Review any
   credential/configuration migration before selecting the version.
3. Update `CHANGELOG.md` with the release changes.
4. Run the local gates:

```sh
npm ci --ignore-scripts
npm run check
npm run test:coverage
npm run check:unused
npm run pack:dry
npm audit
npm publish --dry-run --access public
```

`npm run check` runs Biome and strict TypeScript checks. Biome enforces directional imports, a production-only cognitive-complexity limit, and guards for unsafe evaluation, non-null assertions, ambiguous sort comparators, error causes, spreads and promise handling. `npm run test:coverage` runs the full Vitest suite with V8 coverage for all production extension modules. Aggregate gates require 90% statements, 80% branches, 90% functions, and 90% lines. Per-file floors and higher choice/classifier/provider/routing/state branch floors are configured in `vitest.config.ts`. `npm run check:unused` runs Knip in production mode from the published `extensions/index.ts` entrypoint. Tests and fixtures are not part of that production graph. See [testing](testing.md) for focused commands, fixtures and isolation practices. `npm run pack:dry` lists the archive contents for review.

The pinned development package manager, npm 12.2.3, requires Node.js 22.22.2+, 24.15.0+ or 26+. This does not change the package runtime minimum; CI also checks Node 22.19.0 with its bundled npm.

`prepublishOnly` runs these four quality gates. The CI workflow runs the same gates on Node.js 22.19.0 and 24.15.0. The publication dry run also invokes `prepublishOnly`, so it repeats the gates. Neither dry run establishes OIDC access or creates a release.

The repository's root dependency overrides protect its development and fixture graph only. They do not patch a user's separately installed Pi runtime. Audit that host separately before making runtime security claims. Revisit the Undici, cross-spawn, minimatch and semver overrides when the locked Pi packages accept patched versions. See the [0.17 readiness record](testing/release-017-readiness.md) for the audited versions and remaining host limitation.

5. Inspect the package contents.

The package contains production extensions, the manifest, example configuration, README, changelog, and license.
It must not contain tests, test helpers, or secrets.

6. Commit the changes.
7. Open a pull request.
8. Wait for successful CI.
9. Merge the pull request.

## Publish

CAUTION: Publish only the merged commit. npm versions are immutable, and release tags must not move.

Run these commands with the new version in place of `X.Y.Z`:

```sh
git switch main
git pull --ff-only origin main
git tag -s vX.Y.Z -m 'Release vX.Y.Z'
git push origin vX.Y.Z
```

The release workflow validates the tag signature, version, and membership in `main`.
It repeats the checks, inspects the package, and publishes with npm provenance.
Only a missing npm version permits publication. Other registry errors stop the job.

The npm Trusted Publisher uses owner `alexei-led`, repository `pi-model-router`, and workflow filename `release.yml`, without an environment.
The workflow requests `id-token: write`. It needs no long-lived npm token.
A rerun skips existing versions and releases. A skipped publication does not establish OIDC access.

## Publication checks

1. Make sure that the workflow completed the npm publication step.
2. Inspect the registry metadata:

```sh
npm view @alexeiled/pi-model-router@X.Y.Z version dist --json
```

3. Make sure that `latest` identifies the new version.
4. Inspect the provenance for the repository, tag, and commit.
5. Download the published archive.
6. Make sure that its contents and hash match the approved package.
7. Make sure that the GitHub release identifies the same tag.

Registry processing can delay availability after a successful publication. Do not publish the version again during that delay.

## Release notes

Use the exact tag as the release title, for example `v0.7.1`.
Start the notes with one sentence about the change.
Use only relevant sections: fixes, changes, upgrade requirements, release checks, and links.
State compatibility changes directly. Keep historical test results tied to their release.
The workflow extracts the matching committed `CHANGELOG.md` version section before publication. Missing or empty notes stop the release. GitHub receives those reviewed notes with the exact tag as title, followed by package metadata. Keep the verified full-changelog link in the committed version section; do not author a second release body.

If a published version needs a code correction, release a new version. Do not overwrite the package or move its tag.
