---
name: release-dsh-wecom-plugin
description: 'Use when releasing dsh-wecom-plugin: bump the version and CHANGELOG, commit and tag vX.Y.Z to trigger the GitHub Actions staged npm publish, have the passkey approval completed, and verify the published package.'
---

# Release dsh-wecom-plugin

This checklist does not authorize a release by itself. Publish only when the user explicitly asks for a release, tag, or npm publish.

Run commands from the plugin repository root (the directory containing `package.json`; from DSH's default workspace this is `dsh-wecom-plugin`).

## Tool paths

Resolve these before running commands:

- `$node`: the Node runtime reported by `load_workspace_dependencies` (or `node` on PATH).
- `$npm`: `Get-Command npm` first. On this Windows Desktop, npm is not on PATH; use the previously downloaded CLI at `<workspace>/_npm-tool/bin/npm-cli.js` with the bundled Node. If it is missing, download `https://registry.npmjs.org/npm/-/npm-<version>.tgz` (npm **>= 11.15.0** is required for `npm stage publish`), extract it under a temporary directory in the workspace, and invoke its `bin/npm-cli.js` with `$node`.
- `$cache`: an npm cache directory under the workspace, for example `<workspace>/_npm-tool/cache`. Keeping it inside the workspace avoids sandbox `EPERM` errors on the default cache location.
- `$npmrc`: the user's `~/.npmrc` contains `//registry.npmjs.org/:_authToken=...`. Never print its contents or put the token in a command line. `npm whoami` should print the package owner (`mirguest`).

## One-time npm Trusted Publisher setup

The package publishes through npm Trusted Publishing with **stage-only** permission:

- npmjs.com -> package `dsh-wecom-plugin` -> Settings -> Trusted Publisher -> GitHub Actions
- Organization or user: `mirguest`; Repository: `dsh-wecom-plugin`; Workflow filename: `publish.yml`; Environment: empty
- Allowed actions: `npm stage publish` (direct `npm publish` is intentionally not enabled)
- The workflow file must stay at `.github/workflows/publish.yml`. The repository, workflow filename, and GitHub-hosted runner must match exactly, or OIDC fails with `ENEEDAUTH`.
- A newly created trusted publisher must complete its first successful publish within 2 days.

## Prerequisites

1. The npm account is **passkey-only** (no TOTP) and direct publishing is disabled; use the tag-triggered **staged publishing** workflow below. Never ask for an OTP or create a token that bypasses 2FA.
2. Work from `main` with a clean tree synced to `origin/main`:
   ```powershell
   git fetch --all --tags
   git status -sb
   git pull --ff-only
   ```
3. Confirm the version has not been published and the tag does not exist:
   ```powershell
   git tag --list "v<version>"
   & $node $npm view dsh-wecom-plugin@<version> version --registry=https://registry.npmjs.org/ --cache=$cache
   ```
   A 404/E404 for the version is expected; an existing version or tag means stop and report.

## Release steps

1. Bump `version` in `package.json` and update `CHANGELOG.md`:
   - Rename `## [Unreleased]` to `## [<version>] - <YYYY-MM-DD>` (or add a dated section in the same style).
   - Summarize user-visible changes; keep the existing entry style and fixed versions.
   - If compatibility changed, update `engines.dsh` in `package.json` and the matching requirement text in `README.md`.
2. Run the offline tests and require every test file to pass:
   ```powershell
   & $node --test
   ```
   Current baseline is 9 test files passing. Do not release with failing tests.
3. Verify the publish tarball contents before committing or publishing:
   ```powershell
   $dest = Join-Path $env:TEMP "wecom-pack-<version>"
   New-Item -ItemType Directory -Force -Path $dest | Out-Null
   & $node $npm pack --pack-destination $dest
   tar -tzf (Join-Path $dest "dsh-wecom-plugin-<version>.tgz")
   ```
   The package must contain `package.json`, `README.md`, `CHANGELOG.md`, `LICENSE`, `cordis.patch.yml`, `install.ps1`, and `lib/*.js`. Tests and `.agents/` are intentionally not published (`files` in `package.json`).
4. Commit the release prep and push `main`:
   ```powershell
   git add package.json CHANGELOG.md README.md
   git commit -m "chore(release): v<version>"
   git push origin main
   ```
5. Create and push an annotated tag (match the existing `vX.Y.Z` style):
   ```powershell
   git tag -a v<version> -m "dsh-wecom-plugin v<version>"
   git push origin v<version>
   ```
   Pushing the tag triggers `.github/workflows/publish.yml`, which runs `npm test` and then
   `npm stage publish --access public --tag latest` using npm Trusted Publishing (OIDC).
   Verify with `git ls-remote --tags origin v<version>` and confirm the commit SHA matches `git rev-parse HEAD`.
6. Wait for the `publish` workflow run for the tag to finish successfully. On this machine `gh` may not be installed; use https://github.com/mirguest/dsh-wecom-plugin/actions/workflows/publish.yml or the GitHub API. The workflow log must contain `staged with id <stage-id>` (tag `latest`, access `public`). If the workflow fails, report the error and stop; do not silently use a different publish path.
7. Ask the user to approve in the browser; only they can complete the passkey prompt:
   - Sign in at https://www.npmjs.com with the passkey.
   - Open **Staged Packages**, wait until `dsh-wecom-plugin@<version>` finishes `Validating`, click **Approve**, and complete the passkey verification.
   - Wait for the user to confirm that approval finished.
8. Verify the published result:
   ```powershell
   & $node $npm view dsh-wecom-plugin dist-tags --json --registry=https://registry.npmjs.org/ --cache=$cache
   & $node $npm view dsh-wecom-plugin@<version> version engines.dsh dist.tarball --json --registry=https://registry.npmjs.org/ --cache=$cache
   & $node $npm stage list --registry=https://registry.npmjs.org/ --cache=$cache
   ```
   Require `dist-tags.latest` to equal `<version>`, the version manifest to be present, and the staged list to be empty. A direct registry check must return HTTP 200:
   ```powershell
   & $node -e "fetch('https://registry.npmjs.org/dsh-wecom-plugin/<version>').then(async r => console.log(r.status, (await r.json()).version))"
   ```
9. Check CI for the release commit on `main` (the `ci` workflow runs Node 18/20/22 on Ubuntu and Windows). Report the npm version URL, GitHub tag URL, commit SHA, `engines.dsh`, and CI result.

## Manual staging fallback

If the tag-triggered workflow is unavailable or fails, staging can still be done locally with the token (no 2FA):

```powershell
& $node $npm stage publish --registry=https://registry.npmjs.org/ --access public --cache=$cache
& $node $npm stage list --registry=https://registry.npmjs.org/ --cache=$cache
```

Expected output includes `staged with id <stage-id>`, `status: validating`, `tag: latest`, `access: public`, and `staged by: mirguest (user)`. Record the stage id, then continue with browser approval and verification.

Do not call `npm stage list`, `view`, or `approve` inside a GitHub Actions workflow: OIDC supports only `npm publish`, `npm stage publish`, and dist-tag operations; the other stage subcommands require interactive authentication.

## Constraints

- Never publish without the user's explicit request.
- Never bypass or weaken 2FA; never print tokens or credentials. The staged publish plus browser passkey approval is the required path for this account, and direct publishing is not enabled.
- Do not force-push `main` or move an existing tag. If the version is already on npm or the tag exists, stop and report.
- If tests, auth, staging, validation, or approval fail, stop and report the exact error. Do not substitute a different version or tag.
