# Changelog

All notable **user-visible** changes to **Bagelwerk** are documented here.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning follows repo package releases.

**Policy (OI-0064):** add entries under `[Unreleased]` only when colleagues would notice—new onboarding flows, CLI commands, behavior changes—not refactors, tests, or internal-only work.

## Versioning pull requests

Each PR into `main` carries one patch bump from the current version on `main` (for example, `0.4.1` → `0.4.2`). Use a minor bump instead only by explicit agreement. If another PR merges first, refresh the version and release-note filename before merging; review fixes on the same PR do not need another bump.

Update `package.json` and the lockfile together with `npm version <bump> --no-git-tag-version`. Include a dated `changelog/releases/<version>.md` describing what this PR changes. For internal-only work, a short description is enough. The PR itself never tags or publishes; that happens after it merges (below).

## Publishing to npm after a merge

Bagelwerk is published to public npm as `bagelwerk`. Every version bump that merges into `main` is published to npm and tagged, so the version on `main`, the `v<version>` tag and the npm release always match. A version that is on `main` but not on npm is an unfinished release.

Publishing needs the npm account owner's login and 2FA approval, so a person runs it, from a clean checkout of the merge commit:

```sh
git fetch origin && git checkout --detach origin/main
npm ci
npm whoami                     # must print the package owner (aptlyundecided); else npm login
npm run package:check          # packs, refuses stray files, runs the no-model fixture Flow
npm publish                    # rebuilds dist/ from clean (prepack), asks for 2FA, uploads
git tag v<version> && git push origin v<version>      # only after npm prints + bagelwerk@<version>
npm run package:check -- --published <version>       # installs that version from npm and reruns the fixture
```

- **Tag after publishing, not before.** A tag pushed before a failed publish marks a release that isn't on npm.
- **npm never accepts the same version twice**, even after an unpublish. If a PR merged without a bump, open a version-only PR before publishing.
- **A new version can take a few minutes to install** after npm accepts it. The `--published` check passes `--prefer-online` so a stale local npm cache doesn't hide it.
- Agents prepare and check releases but do not publish or tag unless the owner asks; the publish step needs the owner's 2FA in an interactive terminal.

Releases up to 0.4.6 were also published as `@aptlyundecided/bagelwerk`. From 0.4.7 only `bagelwerk` is published.

## Structure

- `unreleased.md` — current user-visible changes not yet cut into a package version.
- `releases/` — archived release notes by version.

## Policy

Add entries only when colleagues would notice: new CLI commands, behavior changes, workflow changes, or removed surfaces. Avoid logging refactors, test-only changes, and internal cleanup unless they change how someone uses the project.
