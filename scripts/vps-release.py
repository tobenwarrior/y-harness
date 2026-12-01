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
import signal
import stat
import subprocess
import sys
import tarfile
from tempfile import NamedTemporaryFile
import time
from urllib.parse import urljoin


ROOT = Path('/opt/yharness-cloud')
UNIT = 'yharness-cloud.service'
DROPIN = Path('/etc/systemd/user/yharness-cloud.service.d/zz-yharness-release.conf')
PENDING = '.desktop-release-pending.json'
MANIFEST = '.desktop-release.json'
ARCHIVE = '.desktop-release.tar.gz'
REMOVAL_MANIFEST = '.desktop-release-removed.json'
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
MAX_REMOVAL_MANIFEST_BYTES = 64 * 1024
MAX_FILES = 1000
CLOUD_PORT = 3080
CLOUD_WEB_ROOT = f'http://127.0.0.1:{CLOUD_PORT}/'
RUNNING_HEALTH_TIMEOUT = 10
HEALTH_TIMEOUT = 180
SYSTEMD_CONTROL_TIMEOUT = 5
SYSTEMD_RESTART_TIMEOUT = 35
MAX_HEALTH_RESPONSE = 8 * 1024 * 1024
INVOCATION = re.compile(r'[a-f0-9]{32}')
LAUNCH_PATH = re.compile(rf'^yharness web: http://127\.0\.0\.1:{CLOUD_PORT}(/\?token=[A-Za-z0-9_-]{{43}})(?:\s|$)')
AUTH_COOKIE = re.compile(r'dsh-auth-[A-Za-z0-9_-]{43}=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+')
GENERATED_RUNTIME_PATH = re.compile(
    r'(?:apps/[a-z0-9-]+|packages/[a-z0-9-]+/[a-z0-9-]+)/lib/'
    r'[A-Za-z0-9_][A-Za-z0-9._-]*-[A-Za-z0-9_-]{8}[.]js')
RUNTIME_ROOTS = ('apps', 'packages', 'vendor', 'native')
ACTIVATION_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


class ActivationInterrupted(Exception):
    """Report an owner cancellation without exposing deployment diagnostics."""


class ActivationSignalGuard:
    """Temporarily turn owner termination into a rollback-safe exception."""

    def __init__(self):
        self.previous = {}
        self.interruptible = True

    def __enter__(self):
        def interrupt(signum, _frame):
            if self.interruptible:
                raise ActivationInterrupted(f'activation interrupted by signal {signum}')

        self.previous = {signum: signal.getsignal(signum) for signum in ACTIVATION_SIGNALS}
        for signum in ACTIVATION_SIGNALS:
            signal.signal(signum, interrupt)
        return self

    def finish(self):
        """Let the pending receipt and service rollback settle on subsequent signals."""
        self.interruptible = False

    def __exit__(self, _type, _value, _traceback):
        self.finish()
        for signum, handler in self.previous.items():
            signal.signal(signum, handler)
        return False


def runtime_path(name):
    """Return one strict, normalized runtime-relative POSIX path."""
    path = PurePosixPath(name)
    if (not name or path.as_posix() != name or path.is_absolute() or not path.parts
            or '..' in path.parts or len(path.parts) < 2 or path.parts[0] not in RUNTIME_ROOTS):
        raise ValueError('Invalid reviewed release artifact')
    return path


def removed_paths(raw):
    """Decode the signed deletion list and admit only generated runtime files."""
    try:
        entries = json.loads(raw.decode('utf-8'))
    except (ValueError, RecursionError) as error:
        raise ValueError('Invalid reviewed release deletion list') from error
    if not isinstance(entries, list) or not entries:
        raise ValueError('Invalid reviewed release deletion list')
    result = set()
    for entry in entries:
        if (not isinstance(entry, str) or GENERATED_RUNTIME_PATH.fullmatch(entry) is None):
            raise ValueError('Invalid reviewed release deletion path')
        path = runtime_path(entry)
        if path in result:
            raise ValueError('Duplicate reviewed release deletion path')
        result.add(path)
        if len(result) > MAX_FILES:
            raise ValueError('Reviewed release has too many files')
    return result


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
        self.verify_artifacts(self.root / offer['release'], offer['sha256'], base=self.root / offer['base'])
        return offer

    def verify_artifacts(self, candidate, digest, *, base=None):
        """Bind the installed artifact bytes to the digest in the approval dialog."""
        archive = candidate / ARCHIVE
        info = self.trusted(archive, stat.S_ISREG)
        if not 0 < info.st_size <= MAX_ARCHIVE:
            raise ValueError('Invalid reviewed artifact archive size')
        data = archive.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError('The reviewed artifact archive changed')
        seen = set()
        removed = set()
        removed_seen = False
        size = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode='r|gz') as bundle:
            for item in bundle:
                if item.name == REMOVAL_MANIFEST:
                    if not item.isfile() or removed_seen:
                        raise ValueError('Invalid reviewed release deletion list')
                    removed_seen = True
                    if item.size < 0 or item.size > MAX_REMOVAL_MANIFEST_BYTES:
                        raise ValueError('Invalid reviewed release deletion list size')
                    size += item.size
                    if size > MAX_ARTIFACT_BYTES:
                        raise ValueError('Reviewed release exceeds the unpacked artifact limit')
                    extracted = bundle.extractfile(item)
                    if extracted is None:
                        raise ValueError('Reviewed release deletion list is unreadable')
                    with extracted:
                        payload = extracted.read(MAX_REMOVAL_MANIFEST_BYTES + 1)
                    if len(payload) != item.size or len(payload) > MAX_REMOVAL_MANIFEST_BYTES:
                        raise ValueError('Invalid reviewed release deletion list size')
                    removed = removed_paths(payload)
                    continue
                if len(seen) >= MAX_FILES or not item.isfile() or item.size < 0:
                    raise ValueError('Invalid reviewed release artifact')
                path = runtime_path(item.name)
                if path in seen:
                    raise ValueError('Invalid reviewed release artifact')
                seen.add(path)
                size += item.size
                if size > MAX_ARTIFACT_BYTES:
                    raise ValueError('Reviewed release exceeds the unpacked artifact limit')
                target = self.trusted_runtime_target(candidate, path)
                if self.trusted(target, stat.S_ISREG).st_size != item.size:
                    raise ValueError('Installed release artifact size changed')
                extracted = bundle.extractfile(item)
                if extracted is None:
                    raise ValueError('Reviewed release artifact is unreadable')
                with extracted:
                    if target.read_bytes() != extracted.read():
                        raise ValueError('Installed release artifact bytes changed')
        if len(seen) + len(removed) > MAX_FILES:
            raise ValueError('Reviewed release has too many files')
        if seen & removed:
            raise ValueError('Reviewed release deletion overlaps a replacement')
        if removed_seen and base is None:
            raise ValueError('Reviewed release deletion has no trusted base')
        for path in removed:
            self.verify_removed_artifact(base, candidate, path)
        if not seen:
            raise ValueError('Reviewed release has no files')

    def trusted_runtime_target(self, root, path):
        """Resolve a runtime file after checking every parent without following links."""
        target = root
        for part in path.parts[:-1]:
            target /= part
            self.trusted(target, stat.S_ISDIR)
        return target / path.name

    def verify_removed_artifact(self, base, candidate, path):
        """Verify one signed generated file exists only in the trusted base."""
        base_target = self.trusted_runtime_target(base, path)
        self.trusted(base_target, stat.S_ISREG)
        target = candidate
        for part in path.parts[:-1]:
            target /= part
            try:
                self.trusted(target, stat.S_ISDIR)
            except FileNotFoundError:
                return
        target /= path.name
        try:
            target.lstat()
        except FileNotFoundError:
            return
        raise ValueError('Reviewed release deletion still exists in the candidate')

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
        if not isinstance(record, dict) or type(record.get('version')) is not int \
                or record['version'] != 1:
            return empty
        if (set(record) == {'version', 'state', 'reason', 'retryAt'}
                and record['state'] == 'waiting' and record['reason'] == 'github-rate-limit'
                and type(record['retryAt']) is int and 0 < record['retryAt'] < 2**53):
            return {'state': record['state'], 'reason': record['reason'], 'retryAt': record['retryAt']}
        if (set(record) == {'version', 'state', 'reason'}
                and record['state'] == 'rejected'
                and record['reason'] == 'deployment-owned-package'):
            return {'state': record['state'], 'reason': record['reason']}
        return empty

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
            with ActivationSignalGuard() as interruptions:
                try:
                    os.replace(pending, consumed)
                    started = time.monotonic()
                    self.activate(offer, interruptions=interruptions)
                except BaseException as error:
                    interruptions.finish()
                    if consumed.exists() and not pending.exists():
                        os.replace(consumed, pending)
                        if (request['action'] == 'activate-auto'
                                and not isinstance(error, (ActivationInterrupted, KeyboardInterrupt, SystemExit))):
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

    def activate(self, offer, *, interruptions):
        """Switch the approved release with a running-base check and rollback."""
        previous = self.root / offer['base']
        candidate = self.root / offer['release']
        self.healthy(previous, RUNNING_HEALTH_TIMEOUT)
        previous_bytes = os.fsencode(previous)
        metadata = self.trusted(self.dropin, stat.S_ISREG)
        old = self.dropin.read_bytes()
        if (os.fsencode(self.dropin) not in self.control('show', UNIT, '--property=DropInPaths', '--value').split()
                or entry(previous) not in self.control('show', UNIT, '--property=ExecStart', '--value')
                or entry(previous) not in old
                or self.control('cat', UNIT).count(previous_bytes) != old.count(previous_bytes)):
            raise ValueError('The active Cloud release changed')
        new = old.replace(previous_bytes, os.fsencode(candidate))
        restarted = False
        try:
            self.replace_dropin(new, metadata)
            self.control('daemon-reload')
            if entry(candidate) not in self.control('show', UNIT, '--property=ExecStart', '--value'):
                raise ValueError('Cloud did not load the reviewed release')
            restarted = True
            self.control('restart', UNIT)
            self.healthy(candidate, HEALTH_TIMEOUT)
            interruptions.finish()
        except BaseException:
            interruptions.finish()
            self.replace_dropin(old, metadata)
            self.control('daemon-reload')
            if restarted:
                self.control('restart', UNIT)
            self.healthy(previous, HEALTH_TIMEOUT)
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


def systemd_control(*args, timeout=None):
    """Call the systemd user manager for the dedicated Cloud account."""
    if timeout is None:
        timeout = SYSTEMD_RESTART_TIMEOUT if args[0] == 'restart' else SYSTEMD_CONTROL_TIMEOUT
    account = pwd.getpwnam('yharness-cloud')
    run = f'/run/user/{account.pw_uid}'
    result = subprocess.run(['/usr/bin/sudo', '-n', '-u', account.pw_name, '/usr/bin/env',
                             f'XDG_RUNTIME_DIR={run}', f'DBUS_SESSION_BUS_ADDRESS=unix:path={run}/bus',
                             '/usr/bin/systemctl', '--user', *args],
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, check=True)
    return result.stdout.strip()


def cloud_process_identity(path, timeout):
    """Identify the active account invocation running the selected release."""
    raw = systemd_control('show', UNIT, '--property=Id,ActiveState,InvocationID,MainPID', timeout=timeout)
    fields = dict(line.split('=', 1) for line in raw.decode().splitlines() if '=' in line)
    invocation = fields.get('InvocationID', '')
    pid = fields.get('MainPID', '')
    if (fields.get('Id') != UNIT or fields.get('ActiveState') != 'active'
            or INVOCATION.fullmatch(invocation) is None or invocation == '0' * 32
            or re.fullmatch(r'[1-9][0-9]{0,9}', pid) is None):
        return None
    account = pwd.getpwnam('yharness-cloud')
    process = Path('/proc') / pid
    if process.stat().st_uid != account.pw_uid or entry(path) not in (process / 'cmdline').read_bytes().split(b'\0'):
        return None
    return account.pw_uid, pid, invocation


def private_launch_path(identity, timeout):
    """Read the selected process's startup link without forwarding any journal output."""
    uid, pid, invocation = identity
    logs = subprocess.run([
        '/usr/bin/journalctl', '--no-pager', '--output=cat', '--lines=1', f'--grep={LAUNCH_PATH.pattern}',
        f'_SYSTEMD_USER_UNIT={UNIT}', f'_SYSTEMD_INVOCATION_ID={invocation}', f'_UID={uid}', f'_PID={pid}',
    ], stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace', timeout=timeout, check=True)
    for line in reversed(logs.stdout.splitlines()):
        match = LAUNCH_PATH.match(line)
        if match is not None:
            return match[1]
    return None


def authenticated_workspace_healthy(launch_path, timeout):
    """Use the app's loopback sign-in and verify the updater's session-list response."""
    login = http.client.HTTPConnection('127.0.0.1', CLOUD_PORT, timeout=timeout)
    try:
        login.request('GET', launch_path)
        response = login.getresponse()
        location = response.getheader('Location')
        cookie = (response.getheader('Set-Cookie') or '').partition(';')[0]
        if (response.status != 303 or not location or urljoin(CLOUD_WEB_ROOT, location) != CLOUD_WEB_ROOT
                or AUTH_COOKIE.fullmatch(cookie) is None):
            return False
    finally:
        login.close()
    connection = http.client.HTTPConnection('127.0.0.1', CLOUD_PORT, timeout=timeout)
    try:
        connection.request('POST', '/api/session/list', headers={'Content-Type': 'application/json', 'Cookie': cookie},
                           body=json.dumps({'type': 'client-request', 'rpcId': 'cloud-release-readiness',
                                            'method': 'session/list', 'payload': {'args': {'_request': {}}}}))
        response = connection.getresponse()
        if response.status != 200:
            return False
        body = response.read(MAX_HEALTH_RESPONSE + 1)
        if len(body) > MAX_HEALTH_RESPONSE:
            return False
        try:
            payload = json.loads(body)
        except (ValueError, RecursionError):
            return False
        result = payload.get('result') if isinstance(payload, dict) else None
        value = result.get('value') if isinstance(result, dict) and result.get('ok') is True else None
        return isinstance(value, dict) and isinstance(value.get('items'), list)
    finally:
        connection.close()


def wait_until_healthy(path, timeout=None):
    """Require the exact running release to sign in and return the session list."""
    deadline = time.monotonic() + (HEALTH_TIMEOUT if timeout is None else timeout)

    def remaining(maximum):
        budget = deadline - time.monotonic()
        if budget <= 0:
            raise TimeoutError('Cloud did not become ready to sign in and list sessions')
        return min(maximum, budget)

    while time.monotonic() < deadline:
        try:
            identity = cloud_process_identity(path, remaining(3))
            launch = None if identity is None else private_launch_path(identity, remaining(3))
            if (launch is not None and authenticated_workspace_healthy(launch, remaining(2))
                    and cloud_process_identity(path, remaining(3)) == identity and time.monotonic() < deadline):
                return
        except (OSError, ValueError, subprocess.SubprocessError, http.client.HTTPException) as error:
            # A new invocation may be binding or replacing its journal entry.
            if isinstance(error, TimeoutError) and time.monotonic() >= deadline:
                break
        time.sleep(max(0, min(1, deadline - time.monotonic())))
    raise TimeoutError('Cloud did not become ready to sign in and list sessions')


def main():
    """Accept a single approved desktop request when invoked by the Cloud owner."""
    if sys.argv[1:] != ['desktop-client'] or os.geteuid() != 0:
        return 1
    try:
        response = Deployment(ROOT, DROPIN, 0, systemd_control, wait_until_healthy).dispatch(read_request(sys.stdin.buffer))
    except (ActivationInterrupted, OSError, ValueError, KeyError, subprocess.SubprocessError, tarfile.TarError):
        # Never return environment settings, credentials, or full service output to the desktop.
        print('Cloud release operation failed', file=sys.stderr)
        return 1
    print(json.dumps(response))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
