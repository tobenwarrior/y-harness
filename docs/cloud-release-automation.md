# Cloud release automation

CI boots the packed release with Node and a fresh profile. It checks sign-in, session listing, regular-chat Mac status, browser rendering, and missing-dependency rejection before publishing. The server timer verifies the attested build and stages it.

## Trust

Staging verifies the signed build with `gh attestation verify --bundle`, pinned to the repository, workflow, commit, and source ref. Self-hosted runners are ineligible. Public bundles verify without a stored token.

Candidates must come from `refs/heads/codex/cloud-migration-release-20261125` and match the running `pnpm-lock.yaml` digest. The stager checks the repository, manifest, commit and run encoded in the release ID, archive digest, and verifiable removals. Archives may contain up to 20,000 files inside `apps/`, `packages/`, `vendor/`, and `native/`. Absolute paths, `..`, duplicates, and symlinks are rejected.

## Discovery

Every three minutes, the stager checks a fresh release-list URL unless an update is pending. A full commit and matching tag let it skip the running build in one request or a source-only change after one comparison. Other candidates undergo manifest and artifact verification.

For a public repository, `--public-git` discovers release tags over HTTPS Git and downloads the published assets directly. It checks ancestry and the lockfiles in a temporary bare clone. It requires build attestation and works without a GitHub token or REST quota.

The Workspace menu shows GitHub's `Retry-After` or quota reset time and `deployment-owned-package` rejections. Statuses omit paths, commits, and secrets. A new eligible attempt clears any previous rejection.

## Staging mechanics

Packaging includes built JS, JSON, config, assets, the Python runtime, and the Markdown that the bundled Compound skills load. It excludes sources, tests, maps, declarations, macOS sidecars, desktop builds, and dependencies.

If GitHub returns an expired asset link, the stager requests a fresh link once.

Metadata-only releases skip staging. The stager hardlinks the running release and writes changed files to new inodes. The activation archive allows 1,000 changed files, 8 MiB compressed and 40 MiB unpacked. Staging and activation share `.desktop-release.lock`. Interrupted signed staging rebuilds unused candidates. The stager syncs candidate files and directories before durably publishing the verification receipt, then the pending record.

For renamed generated JavaScript chunks, the archive binds the old filename to its approved digest. Activation verifies its absence from the candidate, and rollback retains it. Open tabs can still load old hashed Web assets. Other runtime removals block staging. Preserve JavaScript paths under `lib/types` and compare the archive with the active release.

Staging requires 256 MiB plus twice the changed bytes free. The job has a 1 GiB memory limit and low I/O priority.

The journal records `stage_duration_ms` and `stage_phases_ms` for archive extraction, overlay preservation, and runtime writes. GitHub Actions reports build time separately.

## Deployment-local packages

Staging keeps the running release's Code Map paths. A root-owned `.release-source-lineage.json` in the release root can map one local deployment to its public source for the first attested update. Set `version` to 1, `release` and `installed` to the exact deployment ID and commit, `source` to the reviewed public commit, and `protected_scopes` to the local package directories. Staging rejects candidates that change those directories. The original deployment retains its commit marker.

## One-time owner installation

1. Install `cloud-release-candidate.py` and `stage-cloud-release.py` in `/usr/local/lib/yharness-cloud/`. Install the `scripts/cloud-release/` units and enable the staging timer.
2. Configure `release-stage.env` from its example. Install `gh` for attestation verification. Private repositories also need `--token-file` pointing to a root-only credential.
3. Before the first broker-capable release, run `prepare-release-admission` from the reviewed [Cloud account setup](../scripts/setup-vps-account.py). Both sockets activate one broker. Setup arms the next service launch.
4. After that release registers and signs in, install `vps-release.py` as the root-owned `/usr/local/sbin/yharness-release`.

The staging job verifies, copies, and writes records without building as root.

## Rehearsing

`cloud-release-rehearsal.yml` runs `cloud-release-linux-rehearsal.py` on Ubuntu. The script exercises the production packager, stager, and verifier against a local GitHub API fixture outside `/opt`.

`cloud-release-rehearsal.py` remains the option for rehearsing against a deployed host tree; `--synthetic` builds a layout-equivalent base when hardlinks cross filesystems.

## Activation

Manual candidates require exact owner approval. The staging receipt binds the attested files. When Cloud is idle, an opted-in desktop activates that release and restores the open workspace. The helper verifies the running release through private sign-in and the authenticated session list. Failed releases roll back and require manual review.

The root-owned Unix broker binds its work hold to the owner UID, staged offer, and service process. Busy work delays activation. The helper confirms the journaled hold before restart. It reopens the authenticated process before clearing the journal after activation or recovery.

The current service has ten seconds to sign in. The candidate and rollback each have three minutes. A durable journal preserves exact approval. Owner recovery can finish a healthy switch or restore the previous service. Staging waits for recovery.

After a successful switch, `.desktop-release-activation-timing.json` records the elapsed time for the successful activation.
