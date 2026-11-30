# Cloud release automation

GitHub Actions builds and publishes an attested candidate. A server timer verifies and stages it for activation from the Mac app.

## Flow

```
reviewed merge to the Cloud branch ──────────▶ .github/workflows/cloud-release.yml
                                            │  pnpm install --frozen-lockfile
                                            │  pnpm run build
                                            │  pack allowlisted regular files + sha256 + candidate.json
                                            │  attest-build-provenance
                                            ▼
                        GitHub Release  cloud-candidate-<release>
                        assets: candidate.tar.gz, candidate.json, candidate.attestation.json
                                            │
                    yharness-cloud-release-stage.timer (every 15 min, root)
                                            │  newest tag → verify provenance, digest
                                            │  commit on the trusted Cloud branch, newer than running
                                            │  pending slot free
                                            ▼
              stream archive → changed entries only → hardlink base → stage
              deployment Code Map row re-applied from the running release
                                            │
                    scripts/stage-cloud-release.py (atomic)
                                            ▼
              /opt/yharness-cloud/<release> + .desktop-release{-pending,}.json
                                            │
                       Y Harness "Check for workspace updates…"
                                            ▼
                    auto-deploy or owner approves exact id and digest
                                            │
                    scripts/vps-release.py activates
```

## Trust

A digest beside the archive, even with a commit-on-branch check, does not prove who built the bytes. The job therefore verifies the GitHub build attestation from the release's signed bundle with `gh attestation verify --bundle`, pinned to this repository, this workflow, the candidate commit, and the recorded source ref, and rejects self-hosted runners. The bundle travels with the release, so a public repository needs no stored GitHub token. Staging runs with `--attestation required`; without `gh` or a valid attestation it writes nothing.

The source branch is `refs/heads/codex/cloud-migration-release-20261125`; a candidate from `master` is rejected rather than overlaid onto the Cloud lineage. The job also compares the candidate and running-commit `pnpm-lock.yaml` digests and refuses a dependency change a file overlay cannot carry. It rejects a foreign repository, a malformed manifest, a release id that does not name its commit and run, a digest mismatch, a commit not on the trusted branch, a candidate that is not newer than the running release, removals the activation verifier cannot bind, and an archive with entries outside `apps/ packages/ vendor/ native/`, absolute paths, `..`, duplicates, symlinks, or more than 20,000 files. It skips without writing when no candidate exists, the candidate is not newer, or `.desktop-release-pending.json` already exists.

## Staging mechanics

Packaging includes only shipped runtime files (built JS, JSON, config, assets, and Python runtime) and excludes sources, tests, maps, declarations, desktop builds, and dependency directories.

The running release is 2.9 GB, so staging never copies it: the candidate directory is a hardlink mirror, and only archive entries whose bytes differ from the base are written. The activation archive is rebuilt from those entries and must stay within the activation helper's limits: at most 1,000 files, 8 MiB compressed, 40 MiB unpacked. Staging and approval share `.desktop-release.lock`; staging refuses an occupied pending slot and never rewrites a base inode. The candidate is assembled in a hidden sibling directory and renamed into place; a failure removes the partial tree, and the pending record is written through a temporary file and renamed. A wrong or oversized artifact cannot leave a candidate or a pending record behind.

The job requires 256 MiB plus twice the changed bytes free before staging; the unit also caps memory at 1 GiB and gives the job low I/O priority.

## Deployment-local packages

Staging keeps the running release's Code Map paths. A root-owned `.release-source-lineage.json` in the release root can map one local deployment to its public source for the first attested update. Set `version` to 1, `release` and `installed` to the exact deployment ID and commit, `source` to the reviewed public commit, and `protected_scopes` to the local package directories. Staging rejects candidates that change those directories. The original deployment retains its commit marker.

## One-time owner installation

1. Install `cloud-release-candidate.py` and `stage-cloud-release.py` from `scripts/` into `/usr/local/lib/yharness-cloud/`.
2. Install both units from `scripts/cloud-release/` into `/etc/systemd/system/`, then enable `yharness-cloud-release-stage.timer`.
3. Create `/etc/yharness-cloud/release-stage.env` from `release-stage.env.example`; it names the repository and `refs/heads/codex/cloud-migration-release-20261125`.
4. Install `gh`; the public repository's released bundle verifies without stored credentials.
5. For a private repository add `--token-file /etc/yharness-cloud/github-read-token` (root, mode 600) to `ExecStart` for the release API and asset download.

No build runs as root; the job only verifies, copies, and writes records.

## Rehearsing

`cloud-release-linux-rehearsal.py` packs the real Linux build with the workflow's packager, stages it against a base assembled from the same build, runs the production candidate job against a local GitHub API double, and verifies the result with the real activation verifier. It never writes under `/opt`. The publish-free `cloud-release-rehearsal.yml` workflow runs it on `ubuntu-24.04`.

`cloud-release-rehearsal.py` remains the option for rehearsing against a deployed host tree; `--synthetic` builds a layout-equivalent base when hardlinks cross filesystems.

## Activation

Manual candidates require the owner’s exact approval. A trusted staging receipt binds the attested candidate to its installed files. With automatic updates enabled and Cloud idle, the desktop can activate that exact release. The helper checks every file and rolls back failed releases, which then require manual review.
