#!/usr/bin/python3 -I
"""Activate a staged Y Harness Cloud release from the owner's desktop approval."""

import fcntl
import hashlib
import http.client
import io
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import stat
import subprocess
import sys
import tarfile
from tempfile import NamedTemporaryFile
import time


ROOT = Path('/opt/yharness-cloud')
UNIT = 'yharness-cloud.service'
DROPIN = Path('/etc/systemd/user/yharness-cloud.service.d/zz-yharness-release.conf')
PENDING = '.desktop-release-pending.json'
MANIFEST = '.desktop-release.json'
ARCHIVE = '.desktop-release.tar.gz'
VERIFIED = '.desktop-release-verified.json'
FAILED_AUTO = '.desktop-release-auto-failed.json'
STAGING_STATUS = '.desktop-release-staging-status.json'
ACTIVATION_TIMING = '.desktop-release-activation-timing.json'
COMMIT = re.compile(r'[0-9a-f]{40}')
REPOSITORY = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+')
SOURCE_REF = re.compile(r'refs/heads/[A-Za-z0-9._/-]+')
RELEASE = re.compile(r'release-[a-z0-9][a-z0-9-]{0,95}')
DIGEST = re.compile(r'[0-9a-f]{64}')
MAX_REQUEST = 4096
MAX_ARCHIVE = 8 * 1024 * 1024
MAX_ARTIFACT_BYTES = 40 * 1024 * 1024


def read_request(stream):
    """Read one bounded request from the desktop connection."""
    data = stream.read(MAX_REQUEST + 1)
    if not data or len(data) > MAX_REQUEST:
        raise ValueError('Invalid desktop release request length')
    return json.loads(data)


def entry(path):
    """Return the exact CLI binary argument for a Cloud release."""
    return os.fsencode(path / 'apps/cli/lib/bin.js')


class Deployment:
    """Manage one Cloud unit and activate only the registered immutable candidate."""

    def __init__(self, root, dropin, owner, control, healthy):
        self.root = root
        self.dropin = dropin
        self.owner = owner
        self.control = control
        self.healthy = healthy

    def trusted(self, path, kind):
        info = path.lstat()
        if not kind(info.st_mode) or info.st_uid != self.owner or info.st_mode & 0o022:
            raise ValueError('Untrusted release path')
        return info

    def record(self, path):
        info = self.trusted(path, stat.S_ISREG)
        if info.st_size > MAX_REQUEST:
            raise ValueError('Oversized release manifest')
        result = json.loads(path.read_bytes())
        if not isinstance(result, dict) or set(result) != {'base', 'release', 'sha256'}:
            raise ValueError('Invalid release manifest')
        for key, pattern in (('base', RELEASE), ('release', RELEASE), ('sha256', DIGEST)):
            if not isinstance(result[key], str) or pattern.fullmatch(result[key]) is None:
                raise ValueError('Invalid release manifest field')
        if result['base'] == result['release']:
            raise ValueError('Release must differ from its base')
        return result

    def candidate(self):
        """Read the operator-owned release pointer and its corresponding manifest."""
        self.trusted(self.root, stat.S_ISDIR)
        try:
            offer = self.record(self.root / PENDING)
        except FileNotFoundError:
            return None
        for key in ('base', 'release'):
            path = self.root / offer[key]
            self.trusted(path, stat.S_ISDIR)
            for segment in ('apps', 'cli', 'lib'):
                path /= segment
                self.trusted(path, stat.S_ISDIR)
            self.trusted(path / 'bin.js', stat.S_ISREG)
        if self.record(self.root / offer['release'] / MANIFEST) != offer:
            raise ValueError('The staged manifest changed')
        self.verify_artifacts(self.root / offer['release'], offer['sha256'])
        return offer

    def verify_artifacts(self, candidate, digest):
        """Bind the installed artifact bytes to the digest in the approval dialog."""
        archive = candidate / ARCHIVE
        info = self.trusted(archive, stat.S_ISREG)
        if not 0 < info.st_size <= MAX_ARCHIVE:
            raise ValueError('Invalid reviewed artifact archive size')
        data = archive.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError('The reviewed artifact archive changed')
        seen = set()
        size = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode='r|gz') as bundle:
            for item in bundle:
                path = PurePosixPath(item.name)
                if (not item.isfile() or path.is_absolute() or '..' in path.parts
                        or len(path.parts) < 2 or path.parts[0] not in ('apps', 'packages', 'vendor', 'native')
                        or path in seen or len(seen) >= 1000):
                    raise ValueError('Invalid reviewed release artifact')
                seen.add(path)
                size += item.size
                if size > MAX_ARTIFACT_BYTES:
                    raise ValueError('Reviewed release exceeds the unpacked artifact limit')
                target = candidate
                for part in path.parts[:-1]:
                    target /= part
                    self.trusted(target, stat.S_ISDIR)
                target /= path.name
                if self.trusted(target, stat.S_ISREG).st_size != item.size:
                    raise ValueError('Installed release artifact size changed')
                extracted = bundle.extractfile(item)
                if extracted is None:
                    raise ValueError('Reviewed release artifact is unreadable')
                with extracted:
                    if target.read_bytes() != extracted.read():
                        raise ValueError('Installed release artifact bytes changed')
        if not seen:
            raise ValueError('Reviewed release has no files')

    def verified_for_automatic_update(self, offer):
        """Read the attested stager's receipt bound to this candidate and delta."""
        candidate = self.root / offer['release']
        receipt_path = candidate / VERIFIED
        marker_path = candidate / '.release-source-commit'
        try:
            receipt = self.trusted(receipt_path, stat.S_ISREG)
            marker = self.trusted(marker_path, stat.S_ISREG)
            if receipt.st_size > MAX_REQUEST or marker.st_size > 41:
                return False
            record = json.loads(receipt_path.read_bytes())
            commit = marker_path.read_text(encoding='ascii').strip()
        except (OSError, ValueError):
            return False
        keys = set(offer) | {'version', 'commit', 'repository', 'ref'}
        if not isinstance(record, dict) or set(record) != keys:
            return False
        if type(record['version']) is not int or record['version'] != 1:
            return False
        if any(record[key] != value for key, value in offer.items()):
            return False
        for name, pattern in (('commit', COMMIT), ('repository', REPOSITORY), ('ref', SOURCE_REF)):
            value = record[name]
            if not isinstance(value, str) or pattern.fullmatch(value) is None:
                return False
        return record['commit'] == commit

    def status(self, state, offer):
        return {'state': state, 'release': offer['release'], 'sha256': offer['sha256']}

    def staging_status(self):
        """Project the stager's optional retry status without changing approval state."""
        self.trusted(self.root, stat.S_ISDIR)
        path = self.root / STAGING_STATUS
        empty = {'state': 'empty'}
        try:
            info = self.trusted(path, stat.S_ISREG)
            if info.st_size > MAX_REQUEST:
                return empty
            record = json.loads(path.read_bytes())
        except (OSError, ValueError):
            return empty
        if (not isinstance(record, dict) or set(record) != {'version', 'state', 'reason', 'retryAt'}
                or type(record['version']) is not int or record['version'] != 1
                or record['state'] != 'waiting' or record['reason'] != 'github-rate-limit'
                or type(record['retryAt']) is not int or not 0 < record['retryAt'] < 2**53):
            return empty
        return {'state': record['state'], 'reason': record['reason'], 'retryAt': record['retryAt']}

    def dispatch(self, request):
        """Validate the desktop operation before reading or modifying the unit."""
        if request == {'action': 'inspect-stage'}:
            return self.staging_status()
        if request in ({'action': 'inspect'}, {'action': 'inspect-auto'}):
            offer = self.candidate()
            if offer is None or (request['action'] == 'inspect-auto'
                                 and not self.verified_for_automatic_update(offer)):
                return {'state': 'empty'}
            return self.status('ready', offer)
        if (not isinstance(request, dict) or set(request) != {'action', 'release', 'sha256'}
                or request['action'] not in ('activate', 'activate-auto')):
            raise ValueError('Invalid desktop release action')
        self.trusted(self.root, stat.S_ISDIR)
        with os.fdopen(os.open(self.root / '.desktop-release.lock', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'wb') as lock:
            self.trusted(self.root / '.desktop-release.lock', stat.S_ISREG)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            offer = self.candidate()
            if offer is None or self.status('activate', offer) != {'state': 'activate', 'release': request['release'], 'sha256': request['sha256']}:
                raise ValueError('This release is no longer available for approval')
            if request['action'] == 'activate-auto' and not self.verified_for_automatic_update(offer):
                raise ValueError('This release requires explicit review')
            pending = self.root / PENDING
            consumed = self.root / offer['release'] / '.desktop-release-approved.json'
            if consumed.exists() or consumed.is_symlink():
                raise ValueError('This release approval has already been used')
            os.replace(pending, consumed)
            started = time.monotonic()
            try:
                self.activate(offer)
            except Exception:
                os.replace(consumed, pending)
                if request['action'] == 'activate-auto':
                    receipt_dir = consumed.parent
                    os.replace(receipt_dir / VERIFIED, receipt_dir / FAILED_AUTO)
                raise
            self.record_activation_time(consumed.parent, started)
            return self.status('active', offer)

    def record_activation_time(self, candidate, started):
        """Record a successful switch without making timing part of activation."""
        record = {'version': 1, 'durationMs': round((time.monotonic() - started) * 1000)}
        try:
            with NamedTemporaryFile(mode='w', dir=candidate, prefix='.yh-timing-', delete=False) as output:
                temporary = Path(output.name)
                try:
                    output.write(json.dumps(record) + '\n')
                    output.flush()
                    os.replace(temporary, candidate / ACTIVATION_TIMING)
                finally:
                    temporary.unlink(missing_ok=True)
        except OSError:
            print('Cloud activated but could not record its timing', file=sys.stderr)

    def activate(self, offer):
        """Switch the approved release with a running-base check and rollback."""
        previous = self.root / offer['base']
        candidate = self.root / offer['release']
        self.healthy(previous)
        previous_bytes = os.fsencode(previous)
        metadata = self.trusted(self.dropin, stat.S_ISREG)
        old = self.dropin.read_bytes()
        if (os.fsencode(self.dropin) not in self.control('show', UNIT, '--property=DropInPaths', '--value').split()
                or entry(previous) not in self.control('show', UNIT, '--property=ExecStart', '--value')
                or entry(previous) not in old
                or self.control('cat', UNIT).count(previous_bytes) != old.count(previous_bytes)):
            raise ValueError('The active Cloud release changed')
        new = old.replace(previous_bytes, os.fsencode(candidate))
        self.replace_dropin(new, metadata)
        restarted = False
        try:
            self.control('daemon-reload')
            if entry(candidate) not in self.control('show', UNIT, '--property=ExecStart', '--value'):
                raise ValueError('Cloud did not load the reviewed release')
            restarted = True
            self.control('restart', UNIT)
            self.healthy(candidate)
        except Exception:
            self.replace_dropin(old, metadata)
            self.control('daemon-reload')
            if restarted:
                self.control('restart', UNIT)
            self.healthy(previous)
            raise

    def replace_dropin(self, data, metadata):
        with NamedTemporaryFile(dir=self.dropin.parent, prefix='.yh-release-', delete=False) as output:
            temporary = Path(output.name)
            try:
                output.write(data)
                output.flush()
                os.fchmod(output.fileno(), stat.S_IMODE(metadata.st_mode))
                if os.geteuid() == 0:
                    os.fchown(output.fileno(), metadata.st_uid, metadata.st_gid)
                os.fsync(output.fileno())
                os.replace(temporary, self.dropin)
            finally:
                temporary.unlink(missing_ok=True)


def systemd_control(*args):
    """Call the systemd user manager for the dedicated Cloud account."""
    account = pwd.getpwnam('yharness-cloud')
    run = f'/run/user/{account.pw_uid}'
    result = subprocess.run(['/usr/bin/sudo', '-n', '-u', account.pw_name, '/usr/bin/env',
                             f'XDG_RUNTIME_DIR={run}', f'DBUS_SESSION_BUS_ADDRESS=unix:path={run}/bus',
                             '/usr/bin/systemctl', '--user', *args],
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=35, check=True)
    return result.stdout.strip()


def wait_until_healthy(path):
    """Require the expected process and its private HTTP listener before returning success."""
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        pid = systemd_control('show', UNIT, '--property=MainPID', '--value')
        command = Path(f'/proc/{os.fsdecode(pid)}/cmdline') if pid.isdigit() and pid != b'0' else None
        try:
            if command is not None and entry(path) in command.read_bytes().split(b'\0'):
                connection = http.client.HTTPConnection('127.0.0.1', 3080, timeout=2)
                try:
                    connection.request('GET', '/')
                    if connection.getresponse().status == 401:
                        return
                finally:
                    connection.close()
        except (OSError, http.client.HTTPException):
            pass
        time.sleep(1)
    raise TimeoutError('Cloud did not return its expected authenticated response')


def main():
    """Accept a single approved desktop request when invoked by the Cloud owner."""
    if sys.argv[1:] != ['desktop-client'] or os.geteuid() != 0:
        return 1
    try:
        response = Deployment(ROOT, DROPIN, 0, systemd_control, wait_until_healthy).dispatch(read_request(sys.stdin.buffer))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError, tarfile.TarError):
        # Never return environment settings, credentials, or full service output to the desktop.
        print('Cloud release operation failed', file=sys.stderr)
        return 1
    print(json.dumps(response))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
