#!/usr/bin/env bash
set -euo pipefail

# Ubuntu's package transaction scans the hosted image's full dpkg database and
# runs post-install hooks. CI needs only the signed-archive payload, so pin and
# verify that payload before extracting it into the ephemeral runner directory.
# This amd64 build needs glibc 2.38+ and Linux 5.10+; Ubuntu 24.04 satisfies both.
readonly BUBBLEWRAP_VERSION='0.12.0-1'
readonly BUBBLEWRAP_SHA256='db4d572a7927bfd34cc9b8e24b56983efa8e0483d03da6c810f6caae081dcc36'
# Prefer the signed Ubuntu archive endpoint; Launchpad remains a fallback when
# the archive mirror is temporarily unavailable. Both payloads are accepted
# only when they match the pinned digest below.
readonly BUBBLEWRAP_URL="https://archive.ubuntu.com/ubuntu/pool/main/b/bubblewrap/bubblewrap_${BUBBLEWRAP_VERSION}_amd64.deb"
readonly BUBBLEWRAP_FALLBACK_URL="https://launchpad.net/ubuntu/+source/bubblewrap/${BUBBLEWRAP_VERSION}/+build/33546835/+files/bubblewrap_${BUBBLEWRAP_VERSION}_amd64.deb"

: "${RUNNER_TEMP:?prepare-ci-bubblewrap requires RUNNER_TEMP}"
: "${GITHUB_PATH:?prepare-ci-bubblewrap requires GITHUB_PATH}"

architecture="$(uname -m)"
if [[ "$(uname -s)" != 'Linux' || ( "$architecture" != 'x86_64' && "$architecture" != 'aarch64' ) ]]; then
  echo 'prepare-ci-bubblewrap supports Linux x86_64 and aarch64 hosted runners' >&2
  exit 1
fi

probe_bwrap() {
  "$1" --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true
}

sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 \
  || echo 'apparmor userns knob absent — the functional probe decides'
if command -v bwrap >/dev/null && probe_bwrap bwrap; then
  bwrap --version
  echo 'runner-provided bubblewrap passed the functional probe'
  exit 0
fi

if [[ "$architecture" == 'aarch64' ]]; then
  sudo apt-get -o Acquire::Retries=2 update -qq
  sudo apt-get install -yq --no-install-recommends bubblewrap
  bwrap --version
  probe_bwrap bwrap
  echo 'bubblewrap functional probe passed'
  exit 0
fi

archive="${RUNNER_TEMP}/bubblewrap_${BUBBLEWRAP_VERSION}_amd64.deb"
root="${RUNNER_TEMP}/dsh-bubblewrap"

archive_verified=0
for url in "$BUBBLEWRAP_URL" "$BUBBLEWRAP_FALLBACK_URL"; do
  if curl --fail --silent --show-error --location --retry 3 --retry-all-errors --output "$archive" "$url" \
    && printf '%s  %s\n' "$BUBBLEWRAP_SHA256" "$archive" | sha256sum --check --status; then
    archive_verified=1
    break
  fi
  echo "bubblewrap payload unavailable or checksum mismatch: $url" >&2
done
if (( archive_verified == 0 )); then
  echo 'could not download a verified bubblewrap payload' >&2
  exit 1
fi
mkdir -p "$root"
dpkg-deb --extract "$archive" "$root"
printf '%s\n' "$root/usr/bin" >> "$GITHUB_PATH"

"$root/usr/bin/bwrap" --version
probe_bwrap "$root/usr/bin/bwrap"
echo 'bubblewrap functional probe passed'
