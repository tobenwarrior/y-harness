# Cloud release automation

GitHub Actions publishes an attested build. The server timer verifies and stages it for the connected Mac app.

Before publishing, CI starts the package with plain Node and a fresh profile. It verifies sign-in, the updater's session list, and browser rendering. A launch with an unresolved dependency must fail.

## Trust

Staging verifies the signed build with `gh attestation verify --bundle`, pinned to the repository, workflow, commit, and source ref. Self-hosted runners are ineligible. Public bundles verify without a stored token.

Candidates must come from `refs/heads/codex/cloud-migration-release-20261125` and match the running `pnpm-lock.yaml` digest. The stager checks the repository, manifest, commit and run encoded in the release ID, archive digest, and verifiable removals. Archives may contain up to 20,000 files inside `apps/`, `packages/`, `vendor/`, and `native/`. Absolute paths, `..`, duplicates, and symlinks are rejected.

## Discovery

Each three-minute check uses a fresh release-list URL. A full commit and matching tag let the stager skip the running build after one request or skip a source-only change after one additional comparison. Other candidates proceed through manifest and artifact verification. An occupied pending slot skips discovery.

For a public repository, `--public-git` discovers release tags over HTTPS Git and downloads the published assets directly. It checks ancestry and the lockfiles in a temporary bare clone. It requires build attestation and works without a GitHub token or REST quota.

The Workspace menu shows GitHub's quota retry time or a fixed `deployment-owned-package` rejection. The stager honors `Retry-After` or the primary reset time and clears a rejection before the next eligible attempt. These statuses carry no paths, commits, or secrets and grant no activation eligibility.

## Staging mechanics

Packaging includes built JS, JSON, config, assets, the Python runtime, and the Markdown that the bundled Compound skills load. It excludes sources, tests, maps, declarations, macOS sidecars, desktop builds, and dependencies.

If GitHub returns an expired asset link, the stager requests a fresh link once.

Metadata-only releases skip staging. The stager hardlinks the running release and writes changed files to new inodes. The activation archive allows 1,000 changed files, 8 MiB compressed and 40 MiB unpacked. Staging and activation share `.desktop-release.lock`. The stager publishes a signed candidate’s verification receipt before its pending record. If publication is interrupted, the next check can rebuild a matching unused candidate from the freshly verified assets. The retry leaves used approvals and failed candidates in place.

For a renamed generated JavaScript chunk in a reviewed package, the archive binds the old filename to the approved digest. Activation verifies that the file is absent from the candidate. The previous release retains it for rollback. Other removed files still reject staging.

Staging requires 256 MiB plus twice the changed bytes free. The job has a 1 GiB memory limit and low I/O priority.

The staging journal records `stage_duration_ms` for preparing the overlay and placing it on disk. `stage_phases_ms` separates archive scanning and extraction, deployment overlay preservation, and writing the staged runtime. GitHub Actions reports build time separately.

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

`cloud-release-rehearsal.yml` runs `cloud-release-linux-rehearsal.py` on Ubuntu. The script exercises the production packager, stager, and verifier against a local GitHub API fixture outside `/opt`.

`cloud-release-rehearsal.py` remains the option for rehearsing against a deployed host tree; `--synthetic` builds a layout-equivalent base when hardlinks cross filesystems.

## Activation

Manual candidates require the owner’s exact approval. The staging receipt binds the attested candidate to its files. When Cloud is idle, an opted-in desktop activates that release and restores the open workspace. The helper verifies the running release through private sign-in and the authenticated session list. Failed releases roll back and require manual review.

The activation helper allows ten seconds to verify the existing service and up to three minutes each for the candidate and a rollback restart to sign in. The desktop connection stays open through those checks. A successful check finishes immediately.

After a successful switch, `.desktop-release-activation-timing.json` records the duration of the base check, restart, and authenticated readiness check.
