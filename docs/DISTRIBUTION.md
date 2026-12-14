# Distributing IntentPod

The intended public npm package is `intentpod`, exposing the `intentpod` command. It contains the complete sanitized runtime source, rather than requiring separate component packages. The source monorepo remains private to npm. This repository does not establish ownership or publication of the npm package name or a public GitHub repository.

After publication, an operator can run:

```sh
npx intentpod@latest setup
# Or:
npm install -g intentpod
intentpod setup
```

Node.js 22+, Git and Docker with Compose are host requirements. When Development team is selected, setup installs managed Hermes and Sarah automatically. Provider accounts, credentials and optional board/meeting services are configured separately. See [self-hosting](SELF-HOSTING.md).

Packaged installations default to `~/.nesterai` across working directories. `--config` overrides `NESTERAI_CONFIG_DIR` and that default. The verified bundled source is copied to `CONFIG/source/VERSION-BUILD_ID`, so setup builds outside the installed npm package and npm cache. Source-checkout commands keep their existing local `.nesterai` default.

The `nesterai` command remains a compatible alias. Existing `.nesterai`
installation directories, `NESTERAI_*` settings and internal workspace names are
retained so the product rename does not create a new installation. Both
[the human README](../README.md) and [the agent README](../README.agents.md) ship
in the source export; the generated npm README links to both bundled guides.

## Public GitHub source

Create the public repository from the reviewed source archive produced by `scripts/package-release.mjs` or `scripts/package-npm.mjs`. That allowlisted archive excludes Git history, private operational state, credentials and the separately licensed Attendee server source. Do not make the existing private repository or its historical branches public as a shortcut.

The public source includes only the selected `ci.yml` and `publish.yml` workflows. Inspect `release-manifest.json` and the archive SHA-256, and confirm that the included root `.gitignore` is present before initializing public Git history or running setup. Its private-state exclusions protect subsequent local installations. The npm package explicitly includes that same ignore policy. The workflow files become active only after they are committed to the destination repository. No repository creation, upload, tag, npm publication or ownership verification is performed by writing these files.

## Build reviewable artifacts

For a complete candidate rehearsal, run `npm run verify:readiness` with Docker
running. It creates its own database and records the current source build ID,
tarball checksum, synthetic lifecycle proof and all verification stages. See
[testing](TESTING.md) for the checks and real-account pilot protocol. The commands
below build artifacts alone and do not establish readiness.

```sh
npm ci --ignore-scripts
npm run build -- --force
npm run test:distribution
node scripts/package-npm.mjs .data/npm-release
```

The builder writes the publishable package to `OUT/package`, its full runtime to `OUT/package/runtime`, a source archive under `OUT/source`, the npm-generated `.tgz` and its SHA-256, and `OUT/npm-package.json`. The metadata identifies the exact paths, package name/version, source build ID and digest. `npm publish --dry-run` is part of building; it does not publish the package.

CI installs the lockfile without dependency lifecycle scripts, forces a fresh build, runs workspace and boundary tests against PostgreSQL and fails if any workspace test was skipped, checks documentation links, runs the offline evaluation, and cold-builds the standalone sanitized source checkout. It also installs the actual generated npm tarball into an isolated prefix, exercises npm-exec setup from an empty directory, removes that invocation's npm cache, resumes saved setup and prepares the durable copied runtime. This installer check uses no model/provider accounts or Docker deployment. CI verifies the package/runtime manifest and uploads reviewable source/npm artifacts with the sanitized installer evidence. CI has no npm publishing identity. Its final `CI passed` job fails unless every other job succeeded, so branch protection needs only that one check.

## Enable a public release

The publishing workflow is deliberately disabled until the repository variable `NESTERAI_NPM_PUBLISH_ENABLED` is set to `true`. Before enabling it:

1. Establish the public repository and verify control of the `intentpod` package name on npm. A first-package bootstrap may require npm account/package setup before trusted publishing is available.
2. Configure npm's GitHub trusted publisher for the exact public owner/repository, workflow filename `publish.yml`, and environment `npm`. Permit publishing; configure the needed npm dist-tag permissions as appropriate.
3. Create the GitHub environment `npm` with the release reviewers and tag protections your project requires. Restrict who can create release tags and alter the publishing workflow.
4. Keep the root and CLI package versions aligned. Commit the reviewed source, create `vVERSION`, then publish its GitHub Release or dispatch `publish.yml` from that exact tag with the matching version. Prereleases use a non-`latest` dist-tag.

The validation job rebuilds and dry-runs the package from the public tagged source. It sets the package repository metadata to the actual public repository. The publish job downloads that run's verified artifact and checks its independently recorded SHA-256; it does not rebuild source or execute dependency install scripts with publishing permission.

Publishing uses a GitHub-hosted runner, Node.js 24, npm >=11.5.1, the `npm` environment and `id-token: write`. No long-lived npm token is configured. npm trusted publishing generates provenance for public packages from public repositories; this requires the npm-side trusted publisher configuration and does not verify package-name ownership for you. See the [official trusted publisher requirements](https://docs.npmjs.com/trusted-publishers/) and [GitHub's setup-node publishing guidance](https://github.com/actions/setup-node/blob/main/docs/advanced-usage.md#publishing-to-npm-with-trusted-publisher-oidc).

Only the generated `intentpod` tarball is published. The root monorepo and internal `@nester/*` workspaces are never individually published by these workflows. Source and npm artifacts remain available for review even when live publication is disabled.
