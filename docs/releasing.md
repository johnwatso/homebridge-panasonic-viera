# Publishing homebridge-panasonic-viera

[Publish to npm](../.github/workflows/release.yml) runs when you publish a GitHub Release. A push, a tag on its own or a draft release won't publish a package.

## Rehearse a release

In [Actions → Publish to npm](https://github.com/johnwatso/homebridge-panasonic-viera/actions/workflows/release.yml), choose **Run workflow**. This runs lint and tests on Node.js 22 and 24, packs the Node.js 24 build and runs a dry run. Download the `npm-package` artifact to inspect `plugin.tgz`. The publish job is skipped on manual runs.

## Release a new version

1. Update `CHANGELOG.md` and bump the version in both package files, for example with `npm version patch --no-git-tag-version`. Commit and push the changes.
2. From that commit, [publish a GitHub Release](https://github.com/johnwatso/homebridge-panasonic-viera/releases/new) tagged `v` followed by the exact package version. Use a new version for each release, including the move from beta to stable.
3. Check the Actions run and confirm the result with `npm view homebridge-panasonic-viera dist-tags`.

A stable release such as `v0.1.1` goes to `latest`. Marking a release as a prerelease or using a version such as `v0.2.0-beta.1` selects `beta`. The publish job uses the tested archive and requests npm provenance. If authentication fails, fix the trusted publisher and rerun the failed job after confirming the version is still unpublished.

## Trusted publishing

The npm package uses [trusted publishing](https://docs.npmjs.com/trusted-publishers/) with GitHub Actions. The publisher must match `johnwatso/homebridge-panasonic-viera` and `release.yml`, with no environment and permission for direct `npm publish`. GitHub stores no npm token. If the repository or workflow is renamed, update the trusted publisher in npm before releasing.
