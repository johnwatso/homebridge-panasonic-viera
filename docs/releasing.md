# Publishing homebridge-viera-tv

[Publish to npm](../.github/workflows/release.yml) runs when you publish a GitHub Release. A push, a tag on its own or a draft release won't publish a package.

## Rehearse a release

In [Actions → Publish to npm](https://github.com/johnwatso/homebridge-viera-tv/actions/workflows/release.yml), choose **Run workflow**. This runs lint and tests on Node.js 22 and 24, packs the Node.js 24 build and runs a dry run. Download the `npm-package` artifact to inspect `plugin.tgz`. The publish job is skipped on manual runs.

## Connect npm once

[npm requires an existing package](https://docs.npmjs.com/cli/v11/commands/npm-trust/) before you can set up trusted publishing. The first publish makes the package public. Wait until you're ready to release it.

1. Use a clean checkout of the version you want to publish. Check the version, release notes and installation instructions. Use Node.js 24, npm 11.15 or later and an npm account with two-factor authentication.
2. Run `npm login`, `npm whoami`, `npm ci` and `npm publish --dry-run --access public`. Check the account, package name and contents.
3. Publish the first version once from that checkout with `npm publish --access public`. For a preview, use a prerelease version such as `0.1.0-beta.0` and add `--tag beta`. Reserve the next unused version for the first automated GitHub Release.
4. When you're ready for that next release, run the following and approve the npm prompt.

   ```sh
   npm trust github homebridge-viera-tv --repo johnwatso/homebridge-viera-tv --file release.yml --allow-publish
   ```

   Alternatively, under **Package settings → Trusted publishing**, choose GitHub Actions, owner `johnwatso`, repository `homebridge-viera-tv`, workflow `release.yml`, no environment and permission for `npm publish`. No npm token is needed in GitHub. Follow [npm’s instructions](https://docs.npmjs.com/trusted-publishers/) for the first automated publish while the trust configuration is valid.

## Release a new version

1. Update `CHANGELOG.md` and bump the version in both package files, for example with `npm version patch --no-git-tag-version`. Commit and push the changes.
2. From that commit, [publish a GitHub Release](https://github.com/johnwatso/homebridge-viera-tv/releases/new) tagged `v` followed by the exact package version. Use a new version for each release, including the move from beta to stable.
3. Check the Actions run and confirm the result with `npm view homebridge-viera-tv dist-tags`.

A stable release such as `v0.1.1` goes to `latest`. Marking a release as a prerelease or using a version such as `v0.2.0-beta.1` selects `beta`. The publish job uses the tested archive and requests npm provenance. If authentication fails, fix the trusted publisher and rerun the failed job after confirming the version is still unpublished.
