# Cloud release automation

GitHub Actions builds and publishes an attested candidate. The server timer verifies and stages it. The connected Mac app can apply verified releases automatically when the owner has enabled auto-deploy.

Before publishing, CI starts the package with plain Node and a fresh profile. It verifies sign-in, the updater's session list, and browser rendering. A launch with an unresolved dependency must fail.

## Trust

The job verifies the release's signed build attestation with `gh attestation verify --bundle`, pinned to this repository, workflow, candidate commit and source ref. It rejects attestations from self-hosted runners. Public bundles verify without a stored GitHub token. Staging requires `gh` and a valid attestation before writing a release.

The source branch is `refs/heads/codex/cloud-migration-release-20261125`; a candidate from `master` is rejected rather than overlaid onto the Cloud lineage. The job also compares the candidate and running-commit `pnpm-lock.yaml` digests and refuses a dependency change a file overlay cannot carry. It rejects a foreign repository, a malformed manifest, a release id that does not name its commit and run, a digest mismatch, a commit outside the trusted branch, removals the activation verifier cannot bind, and an archive with entries outside `apps/ packages/ vendor/ native/`, absolute paths, `..`, duplicates, symlinks, or more than 20,000 files. It skips without writing when no candidate exists, the candidate is not newer, or `.desktop-release-pending.json` already exists.

## Discovery

Each three-minute check uses a fresh release-list URL. A full commit and matching tag let the stager skip the running build after one request or skip a source-only change after one additional comparison. Other candidates proceed through manifest and artifact verification. An occupied pending slot skips discovery.

When GitHub limits requests, the stager records the retry time from `Retry-After` or the primary rate limit reset and skips requests until then. The desktop shows the wait in the Workspace menu. A timed wait has no effect on which candidates can activate. If a reviewed candidate changes a deployment-owned package, staging records only the fixed `rejected`/`deployment-owned-package` status for the Workspace menu; it includes no path, commit, or secret. The next eligible staging attempt clears that status before retrying, and the status never makes a candidate eligible for activation.

## Staging mechanics

Packaging includes built JS, JSON, config, assets, the Python runtime, and the Markdown that the bundled Compound skills load. It excludes sources, tests, maps, declarations, macOS sidecars, desktop builds, and dependencies.

If GitHub returns an expired asset link, the stager requests a fresh link once.

Staging hardlinks the running release and writes changed entries to new inodes. The activation archive contains up to 1,000 changed files, 8 MiB compressed and 40 MiB unpacked. Staging and activation share `.desktop-release.lock`. The stager renames the finished candidate and pending record into place and cleans up partial candidates on failure.

Staging requires 256 MiB plus twice the changed bytes free. The job has a 1 GiB memory limit and low I/O priority.

The staging journal records `stage_duration_ms` for preparing the overlay and placing it on disk. GitHub Actions reports build time separately.

## Deployment-local packages

Staging keeps the running release's Code Map paths. A root-owned `.release-source-lineage.json` in the release root can map one local deployment to its public source for the first attested update. Set `version` to 1, `release` and `installed` to the exact deployment ID and commit, `source` to the reviewed public commit, and `protected_scopes` to the local package directories. Staging rejects candidates that change those directories. The original deployment retains its commit marker.

## One-time owner installation

1. Install `cloud-release-candidate.py` and `stage-cloud-release.py` from `scripts/` into `/usr/local/lib/yharness-cloud/`.
2. Install both units from `scripts/cloud-release/` into `/etc/systemd/system/`, then enable `yharness-cloud-release-stage.timer`.
3. Create `/etc/yharness-cloud/release-stage.env` from `release-stage.env.example`; it names the repository and `refs/heads/codex/cloud-migration-release-20261125`.
4. Install `gh`; the public repository's released bundle verifies without stored credentials.
5. For a private repository add `--token-file /etc/yharness-cloud/github-read-token` (root, mode 600) to `ExecStart` for the release API and asset download.
6. Install `scripts/vps-release.py` as the root-owned `/usr/local/sbin/yharness-release` helper used by the desktop's existing Cloud owner connection.

No build runs as root; the job only verifies, copies, and writes records.

## Rehearsing

`cloud-release-linux-rehearsal.py` packs the real Linux build with the workflow's packager, stages it against a base assembled from the same build, runs the production candidate job against a local GitHub API double, and verifies the result with the real activation verifier. It never writes under `/opt`. The publish-free `cloud-release-rehearsal.yml` workflow runs it on `ubuntu-24.04`.

`cloud-release-rehearsal.py` remains the option for rehearsing against a deployed host tree; `--synthetic` builds a layout-equivalent base when hardlinks cross filesystems.

## Activation

Manual candidates require the owner’s exact approval. The staging receipt binds the attested candidate to its files. When Cloud is idle, an opted-in desktop activates that release and restores the open workspace. The helper verifies the running release through private sign-in and the authenticated session list. Failed releases roll back and require manual review.

The activation helper allows ten seconds to verify the existing service and up to three minutes each for the candidate and a rollback restart to sign in. The desktop connection stays open through those checks. A successful check finishes immediately.

After a successful switch, `.desktop-release-activation-timing.json` records the duration of the base check, restart, and authenticated readiness check.
