#!/usr/bin/python3 -I
"""Activate a staged Y Harness Cloud release from the owner's desktop approval."""

import base64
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
import socket
import stat
import subprocess
import sys
import tarfile
from contextlib import contextmanager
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
ACTIVATION_JOURNAL = '.desktop-release-activation.json'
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
MAX_ACTIVATION_RECORD = 64 * 1024
MAX_ACTIVATION_DROPIN = 16 * 1024
INVOCATION = re.compile(r'[a-f0-9]{32}')
LAUNCH_PATH = re.compile(rf'^yharness web: http://127\.0\.0\.1:{CLOUD_PORT}(/\?token=[A-Za-z0-9_-]{{43}})(?:\s|$)')
AUTH_COOKIE = re.compile(r'dsh-auth-[A-Za-z0-9_-]{43}=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+')
GENERATED_RUNTIME_PATH = re.compile(
    r'(?:apps/[a-z0-9-]+|packages/[a-z0-9-]+/[a-z0-9-]+)/lib/'
    r'[A-Za-z0-9_][A-Za-z0-9._-]*-[A-Za-z0-9_-]{8}[.]js')
RUNTIME_ROOTS = ('apps', 'packages', 'vendor', 'native')
ACTIVATION_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
QUIESCENCE_SOCKET = '/run/yharness-cloud-admission.sock'
MAX_QUIESCENCE_RESPONSE = MAX_REQUEST
QUIESCENCE_LEASE = re.compile(r'[A-Za-z0-9_-]{16,128}')
QUIESCENCE_PROTOCOL_VERSION = 1


class ActivationInterrupted(Exception):
    """Report an owner cancellation without exposing deployment diagnostics."""


class ActivationCommitUncertain(Exception):
    """Keep the committed candidate journaled when durable commit reporting fails."""


class QuiescenceLease:
    """Bind one admitted release operation to its controller-owned lease."""

    def __init__(self, release, owner, offer, token):
        self._release = release
        self.owner = owner
        self.offer = dict(offer)
        self.token = token
        self.released = False

    def release(self, active, process):
        """Release the lease only after the exact active process is ready."""
        if self.released:
            return
        result = self._release(self.owner, self.offer, self.token, active, process)
        if result is False:
            raise ValueError('Cloud work-admission lease refused release')
        self.released = True


class UnixSocketQuiescenceController:
    """Use one bounded root-owned local socket for work-admission handshakes."""

    def __init__(self, path=QUIESCENCE_SOCKET, timeout=12):
        self.path = path
        self.timeout = timeout

    def _open_connection(self):
        """Open the short-lived local stream used by one handshake message."""
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.settimeout(self.timeout)
            connection.connect(self.path)
        except BaseException:
            connection.close()
            raise
        return connection

    @staticmethod
    def _process(process):
        if (not isinstance(process, tuple) or len(process) != 3
                or type(process[0]) is not int or process[0] < 0
                or re.fullmatch(r'[1-9][0-9]{0,9}', str(process[1])) is None
                or INVOCATION.fullmatch(str(process[2])) is None):
            raise ValueError('Cloud work-admission process identity is invalid')
        return {'uid': process[0], 'pid': str(process[1]), 'invocation': str(process[2])}

    @staticmethod
    def _offer(offer):
        if (not isinstance(offer, dict) or set(offer) != {'base', 'release', 'sha256'}
                or any(not isinstance(offer[key], str) for key in offer)
                or RELEASE.fullmatch(offer['base']) is None
                or RELEASE.fullmatch(offer['release']) is None
                or DIGEST.fullmatch(offer['sha256']) is None
                or offer['base'] == offer['release']):
            raise ValueError('Cloud work-admission offer is invalid')
        return dict(offer)

    def _request(self, request):
        try:
            payload = json.dumps(request, separators=(',', ':'), sort_keys=True).encode('utf-8')
        except (TypeError, ValueError, RecursionError) as error:
            raise ValueError('Cloud work-admission request is invalid') from error
        if not payload or len(payload) > MAX_REQUEST:
            raise ValueError('Cloud work-admission request is oversized')
        try:
            with self._open_connection() as connection:
                connection.sendall(len(payload).to_bytes(4, 'big') + payload)
                connection.shutdown(socket.SHUT_WR)
                header = self._read_exact(connection, 4)
                size = int.from_bytes(header, 'big')
                if not 0 < size <= MAX_QUIESCENCE_RESPONSE:
                    raise ValueError('Cloud work-admission response is invalid')
                data = self._read_exact(connection, size)
        except (OSError, TimeoutError) as error:
            raise ValueError('Cloud work-admission control is unavailable') from error
        try:
            response = json.loads(data)
        except (ValueError, RecursionError) as error:
            raise ValueError('Cloud work-admission response is invalid') from error
        if not isinstance(response, dict):
            raise ValueError('Cloud work-admission response is invalid')
        return response

    @staticmethod
    def _read_exact(connection, size):
        """Read one exact bounded frame segment from the control socket."""
        data = bytearray()
        while len(data) < size:
            chunk = connection.recv(size - len(data))
            if not chunk:
                raise ValueError('Cloud work-admission response is invalid')
            data.extend(chunk)
        return bytes(data)

    def acquire(self, owner, offer, process):
        """Ask the owner-only endpoint to close work for one exact base process."""
        if type(owner) is not int or owner < 0:
            raise ValueError('Cloud work-admission owner is invalid')
        offer = self._offer(offer)
        process = self._process(process)
        response = self._request({'version': QUIESCENCE_PROTOCOL_VERSION, 'kind': 'control',
                                  'action': 'acquire', 'ownerUid': owner,
                                  'offer': offer, 'baseProcess': process})
        if (set(response) != {'version', 'state', 'lease'}
                or response['version'] != QUIESCENCE_PROTOCOL_VERSION
                or response['state'] not in ('reserved', 'held')
                or not isinstance(response['lease'], str)
                or QUIESCENCE_LEASE.fullmatch(response['lease']) is None):
            raise ValueError('Cloud work-admission control refused activation')
        return QuiescenceLease(self.release, owner, offer, response['lease'])

    def confirm(self, owner, offer, token, process):
        """Verify the exact reservation is held after the activation journal reaches disk."""
        if type(owner) is not int or owner < 0:
            raise ValueError('Cloud work-admission owner is invalid')
        if not isinstance(token, str) or QUIESCENCE_LEASE.fullmatch(token) is None:
            raise ValueError('Cloud work-admission lease is invalid')
        response = self._request({'version': QUIESCENCE_PROTOCOL_VERSION, 'kind': 'control',
                                  'action': 'confirm', 'ownerUid': owner, 'offer': self._offer(offer),
                                  'lease': token, 'baseProcess': self._process(process)})
        if response != {'version': QUIESCENCE_PROTOCOL_VERSION, 'state': 'held', 'lease': token}:
            raise ValueError('Cloud work-admission control lost its hold')

    def release(self, owner, offer, token, active, process):
        """Tell the owner-only endpoint which exact process now owns the held work."""
        if type(owner) is not int or owner < 0:
            raise ValueError('Cloud work-admission owner is invalid')
        offer = self._offer(offer)
        if (not isinstance(token, str) or QUIESCENCE_LEASE.fullmatch(token) is None):
            raise ValueError('Cloud work-admission lease is invalid')
        if isinstance(active, Path):
            active = active.name
        if (not isinstance(active, str) or active not in (offer['base'], offer['release'])):
            raise ValueError('Cloud work-admission active release is invalid')
        process = self._process(process)
        response = self._request({'version': QUIESCENCE_PROTOCOL_VERSION, 'kind': 'control',
                                  'action': 'release', 'ownerUid': owner, 'offer': offer,
                                  'lease': token, 'activeRelease': active, 'process': process})
        if response != {'version': QUIESCENCE_PROTOCOL_VERSION, 'state': 'released'}:
            raise ValueError('Cloud work-admission control refused release')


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

    def __init__(self, root, dropin, owner, control, healthy, process_identity=None, unit_quiescent=None,
                 quiescence=None):
        self.root = root
        self.dropin = dropin
        self.owner = owner
        self.control = control
        self.healthy = healthy
        self.process_identity = (cloud_process_identity
                                 if process_identity is None else process_identity)
        self.unit_quiescent = (cloud_unit_quiescent
                               if unit_quiescent is None else unit_quiescent)
        self.quiescence = quiescence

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

    @contextmanager
    def release_lock(self):
        """Serialize activation and recovery with the staging helpers."""
        self.trusted(self.root, stat.S_ISDIR)
        path = self.root / '.desktop-release.lock'
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            self.trusted(path, stat.S_ISREG)
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise ValueError('another Cloud release operation is in progress') from error
            yield
        finally:
            os.close(descriptor)

    def sync_root(self):
        """Persist a release-root directory rename before reporting recovery state."""
        self.sync_directory(self.root)

    @staticmethod
    def sync_directory(path):
        """Persist one directory's namespace changes."""
        descriptor = os.open(path, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def write_activation_record(self, record, *, committed=False):
        """Publish one bounded activation journal record atomically and durably."""
        path = self.root / ACTIVATION_JOURNAL
        payload = json.dumps(record, sort_keys=True) + '\n'
        if len(payload.encode('utf-8')) > MAX_ACTIVATION_RECORD:
            raise ValueError('Cloud activation record is oversized')
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=self.root,
                                prefix='.yh-activation-', delete=False) as output:
            temporary = Path(output.name)
            replaced = False
            try:
                output.write(payload)
                output.flush()
                os.fchmod(output.fileno(), 0o600)
                os.fsync(output.fileno())
                os.replace(temporary, path)
                replaced = True
                self.sync_root()
            except BaseException as error:
                if committed and replaced:
                    raise ActivationCommitUncertain('Cloud activation commit durability is uncertain') from error
                raise
            finally:
                temporary.unlink(missing_ok=True)

    def write_failed_activation_record(self, record):
        """Persist failure state before any automatic receipt is suppressed."""
        try:
            self.write_activation_record(record | {'state': 'failed'})
            return True
        except OSError:
            try:
                self.sync_root()
                return (self.read_activation_record() or {}).get('state') == 'failed'
            except (OSError, ValueError, KeyError):
                return False

    def read_activation_record(self):
        """Read and validate the durable activation journal without granting approval."""
        path = self.root / ACTIVATION_JOURNAL
        try:
            info = self.trusted(path, stat.S_ISREG)
        except FileNotFoundError:
            return None
        if info.st_size > MAX_ACTIVATION_RECORD:
            raise ValueError('Oversized Cloud activation record')
        try:
            record = json.loads(path.read_bytes())
        except (ValueError, RecursionError) as error:
            raise ValueError('Invalid Cloud activation record') from error
        keys = {'version', 'state', 'action', 'base', 'release', 'sha256',
                'oldDropin', 'oldDigest', 'newDigest'}
        if not isinstance(record, dict):
            raise ValueError('Invalid Cloud activation record')
        version = record.get('version')
        if type(version) is not int or version not in (1, 2):
            raise ValueError('Invalid Cloud activation record version')
        if version == 2:
            keys.add('workLease')
            token = record.get('workLease')
            if not isinstance(token, str) or QUIESCENCE_LEASE.fullmatch(token) is None:
                raise ValueError('Invalid Cloud activation work hold')
        if set(record) != keys:
            raise ValueError('Invalid Cloud activation record')
        if record['state'] not in ('prepared', 'committed', 'failed'):
            raise ValueError('Invalid Cloud activation record state')
        if record['action'] not in ('activate', 'activate-auto'):
            raise ValueError('Invalid Cloud activation record action')
        for key, pattern in (('base', RELEASE), ('release', RELEASE), ('sha256', DIGEST),
                             ('oldDigest', DIGEST), ('newDigest', DIGEST)):
            if not isinstance(record[key], str) or pattern.fullmatch(record[key]) is None:
                raise ValueError('Invalid Cloud activation record field')
        encoded = record['oldDropin']
        if not isinstance(encoded, str) or len(encoded) > ((MAX_ACTIVATION_DROPIN + 2) // 3) * 4:
            raise ValueError('Invalid Cloud activation drop-in')
        try:
            old = base64.b64decode(encoded.encode('ascii'), validate=True)
        except (UnicodeError, ValueError) as error:
            raise ValueError('Invalid Cloud activation drop-in') from error
        if (not old or len(old) > MAX_ACTIVATION_DROPIN
                or hashlib.sha256(old).hexdigest() != record['oldDigest']):
            raise ValueError('Invalid Cloud activation drop-in')
        return record

    def activation_dropins(self, record):
        """Decode the journal's exact old drop-in and derive its reviewed replacement."""
        try:
            old = base64.b64decode(record['oldDropin'].encode('ascii'), validate=True)
        except (UnicodeError, ValueError) as error:
            raise ValueError('Invalid Cloud activation drop-in') from error
        candidate = self.root / record['release']
        previous = self.root / record['base']
        previous_bytes = os.fsencode(previous)
        if previous_bytes not in old:
            raise ValueError('Cloud activation journal lost its base drop-in')
        new = old.replace(previous_bytes, os.fsencode(candidate))
        if hashlib.sha256(new).hexdigest() != record['newDigest']:
            raise ValueError('Cloud activation drop-in does not match its journal')
        return old, new

    def clear_activation_record(self):
        """Remove a completed activation journal and persist the namespace change."""
        path = self.root / ACTIVATION_JOURNAL
        if not path.exists() and not path.is_symlink():
            return
        self.trusted(path, stat.S_ISREG)
        path.unlink()
        self.sync_root()

    def activation_offer(self, record):
        """Validate the journal's exact staged candidate and return its release record."""
        offer = {key: record[key] for key in ('base', 'release', 'sha256')}
        if offer['base'] == offer['release']:
            raise ValueError('Cloud activation record changes its base')
        self.validate_candidate(offer)
        if record['action'] == 'activate-auto':
            if record['state'] == 'failed':
                failed = self.root / offer['release'] / FAILED_AUTO
                if failed.exists() or failed.is_symlink():
                    self.trusted(failed, stat.S_ISREG)
                elif not self.verified_for_automatic_update(offer):
                    raise ValueError('Cloud activation record lost automatic attestation')
            elif not self.verified_for_automatic_update(offer):
                raise ValueError('Cloud activation record lost automatic attestation')
        return offer

    def candidate(self):
        """Read the operator-owned release pointer and its corresponding manifest."""
        self.trusted(self.root, stat.S_ISDIR)
        try:
            offer = self.record(self.root / PENDING)
        except FileNotFoundError:
            return None
        return self.validate_candidate(offer)

    def validate_candidate(self, offer):
        """Validate one exact release record without reading the pending pointer."""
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

    def activation_plan(self, offer):
        """Capture the running drop-in that a journaled activation is allowed to replace."""
        previous = self.root / offer['base']
        candidate = self.root / offer['release']
        metadata = self.trusted(self.dropin, stat.S_ISREG)
        old = self.dropin.read_bytes()
        self.validate_active_dropin(previous, old)
        new = old.replace(os.fsencode(previous), os.fsencode(candidate))
        if len(old) > MAX_ACTIVATION_DROPIN:
            raise ValueError('Cloud activation drop-in is oversized')
        return previous, candidate, metadata, old, new

    def acquire_quiescence(self, previous, offer):
        """Acquire work admission before publishing activation state or consuming approval."""
        if self.quiescence is None or not callable(getattr(self.quiescence, 'acquire', None)):
            raise ValueError('Cloud work-admission control is unavailable')
        try:
            process = self.process_identity(previous, SYSTEMD_CONTROL_TIMEOUT)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise ValueError('Cloud work-admission process identity is unavailable') from error
        if process is None:
            raise ValueError('Cloud work-admission process identity is unavailable')
        try:
            lease = self.quiescence.acquire(self.owner, dict(offer), process)
        except (OSError, TimeoutError) as error:
            raise ValueError('Cloud work-admission control is unavailable') from error
        if (lease is None or not callable(getattr(lease, 'release', None))
                or not isinstance(getattr(lease, 'token', None), str) or QUIESCENCE_LEASE.fullmatch(lease.token) is None):
            raise ValueError('Cloud work-admission control returned an invalid lease')
        return lease, process

    def release_quiescence(self, lease, active):
        """Release work admission only after the selected process is authenticated."""
        try:
            process = self.process_identity(active, SYSTEMD_CONTROL_TIMEOUT)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise ValueError('Cloud work-admission process identity is unavailable') from error
        if process is None:
            raise ValueError('Cloud work-admission process identity is unavailable')
        lease.release(active, process)

    def validate_active_dropin(self, previous, old):
        """Require the unit to still serve the approved base release."""
        previous_bytes = os.fsencode(previous)
        if (os.fsencode(self.dropin) not in self.control('show', UNIT, '--property=DropInPaths', '--value').split()
                or entry(previous) not in self.control('show', UNIT, '--property=ExecStart', '--value')
                or entry(previous) not in old
                or self.control('cat', UNIT).count(previous_bytes) != old.count(previous_bytes)):
            raise ValueError('The active Cloud release changed')

    def approval_bytes(self, path, offer):
        """Read one trusted approval file and bind its bytes to the staged offer."""
        info = self.trusted(path, stat.S_ISREG)
        if info.st_size > MAX_REQUEST:
            raise ValueError('Oversized Cloud activation approval')
        data = path.read_bytes()
        if self.record(path) != offer:
            raise ValueError('Cloud activation approval does not match its offer')
        return data

    def approval_state(self, offer):
        """Read pending and consumed approvals for exact duplicate reconciliation."""
        pending = self.root / PENDING
        consumed = self.root / offer['release'] / '.desktop-release-approved.json'
        pending_data = (self.approval_bytes(pending, offer)
                        if pending.exists() or pending.is_symlink() else None)
        consumed_data = (self.approval_bytes(consumed, offer)
                         if consumed.exists() or consumed.is_symlink() else None)
        if pending_data is None and consumed_data is None:
            raise ValueError('Cloud activation approval was lost')
        if pending_data is not None and consumed_data is not None and pending_data != consumed_data:
            raise ValueError('Cloud activation approvals are not exact duplicates')
        return pending_data, consumed_data

    def write_approval_copy(self, destination, data, metadata):
        """Durably create one exact approval copy before changing its source."""
        with NamedTemporaryFile(mode='wb', dir=destination.parent, prefix='.yh-approval-', delete=False) as output:
            temporary = Path(output.name)
            try:
                output.write(data)
                output.flush()
                os.fchmod(output.fileno(), stat.S_IMODE(metadata.st_mode))
                if os.geteuid() == 0:
                    os.fchown(output.fileno(), metadata.st_uid, metadata.st_gid)
                os.fsync(output.fileno())
                os.replace(temporary, destination)
                self.sync_directory(destination.parent)
            finally:
                temporary.unlink(missing_ok=True)

    def consume_approval(self, offer):
        """Create a durable consumed copy while retaining the pending source for recovery."""
        pending = self.root / PENDING
        consumed = self.root / offer['release'] / '.desktop-release-approved.json'
        if consumed.exists() or consumed.is_symlink():
            raise ValueError('This release approval has already been used')
        metadata = self.trusted(pending, stat.S_ISREG)
        data = self.approval_bytes(pending, offer)
        self.write_approval_copy(consumed, data, metadata)
        self.sync_root()

    def restore_pending(self, offer):
        """Restore one exact approval copy and reconcile any durable duplicate."""
        pending = self.root / PENDING
        consumed = self.root / offer['release'] / '.desktop-release-approved.json'
        pending_exists = pending.exists() or pending.is_symlink()
        consumed_exists = consumed.exists() or consumed.is_symlink()
        if pending_exists:
            pending_data = self.approval_bytes(pending, offer)
            if consumed_exists:
                if self.approval_bytes(consumed, offer) != pending_data:
                    raise ValueError('Cloud activation approvals are not exact duplicates')
                consumed.unlink()
                self.sync_directory(consumed.parent)
            return
        if not consumed_exists:
            raise ValueError('Cloud activation approval was lost')
        metadata = self.trusted(consumed, stat.S_ISREG)
        data = self.approval_bytes(consumed, offer)
        self.write_approval_copy(pending, data, metadata)
        consumed.unlink()
        self.sync_directory(consumed.parent)

    def finalize_approval(self, offer):
        """Remove only a verified pending duplicate after the committed switch."""
        pending_data, consumed_data = self.approval_state(offer)
        if consumed_data is None:
            raise ValueError('Cloud activation consumed approval is missing')
        if pending_data is not None:
            (self.root / PENDING).unlink()
            self.sync_root()

    def mark_automatic_failure(self, offer):
        """Convert a failed automatic receipt without changing its candidate bytes."""
        candidate = self.root / offer['release']
        verified = candidate / VERIFIED
        failed = candidate / FAILED_AUTO
        if failed.exists() or failed.is_symlink():
            self.trusted(failed, stat.S_ISREG)
            return
        self.trusted(verified, stat.S_ISREG)
        os.replace(verified, failed)
        self.sync_directory(candidate)

    def restore_previous_service(self, previous, candidate, metadata, old, current, running):
        """Restore and authenticate the journaled base after an incomplete switch."""
        if current != old:
            self.replace_dropin(old, metadata)
        self.control('daemon-reload')
        if running is None or running == candidate:
            self.control('restart', UNIT)
            self.healthy(previous, HEALTH_TIMEOUT)
            return
        self.healthy(previous, RUNNING_HEALTH_TIMEOUT)

    def running_release(self, previous, candidate):
        """Identify the one reviewed release in the running process command line."""
        running = []
        for release in (previous, candidate):
            try:
                identity = self.process_identity(release, SYSTEMD_CONTROL_TIMEOUT)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                raise ValueError('Cloud activation recovery could not identify the running release') from error
            if identity is not None:
                running.append(release)
        if len(running) == 0:
            try:
                if self.unit_quiescent(SYSTEMD_CONTROL_TIMEOUT):
                    return None
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                raise ValueError('Cloud activation recovery could not inspect the unit state') from error
        if len(running) != 1:
            raise ValueError('Cloud activation recovery found no unique running release')
        return running[0]

    def previous_service_authenticated(self, previous, old):
        """Require the exact previous process to be authenticated before releasing state."""
        if self.dropin.read_bytes() != old:
            return False
        try:
            self.healthy(previous, RUNNING_HEALTH_TIMEOUT)
        except Exception:
            # Any readiness error leaves the journal and consumed approval for supervised recovery.
            return False
        return True

    def finish_recovery(self, record, active):
        """Release the journaled work hold after authenticated recovery and before clearing it."""
        token = record.get('workLease')
        if token is not None:
            reopen = getattr(self.quiescence, 'release', None)
            if not callable(reopen):
                raise ValueError('Cloud work-admission control is unavailable')
            offer = {key: record[key] for key in ('base', 'release', 'sha256')}
            self.release_quiescence(QuiescenceLease(reopen, self.owner, offer, token), active)
        self.clear_activation_record()

    def recover_activation(self, *, allow_quiescent=False, require_quiescent=False):
        """Reconcile one interrupted activation without using its journal as approval."""
        record = self.read_activation_record()
        if record is None:
            return
        offer = self.activation_offer(record)
        old, new = self.activation_dropins(record)
        metadata = self.trusted(self.dropin, stat.S_ISREG)
        current = self.dropin.read_bytes()
        if current not in (old, new):
            raise ValueError('Cloud activation recovery found an unknown drop-in')
        pending_data, consumed_data = self.approval_state(offer)
        pending_exists = pending_data is not None
        consumed_exists = consumed_data is not None

        running = self.running_release(self.root / offer['base'], self.root / offer['release'])
        if require_quiescent and running is not None:
            raise ValueError('Cloud activation recovery requires a quiescent unit')
        if running is None and not allow_quiescent:
            raise ValueError('Cloud activation recovery requires explicit quiescent approval')
        if record['state'] == 'committed':
            if not consumed_exists:
                raise ValueError('Cloud activation commit lost its consumed approval')
            if current == new and running == self.root / offer['release']:
                try:
                    self.healthy(self.root / offer['release'], HEALTH_TIMEOUT)
                except Exception as error:
                    raise ValueError('Cloud activation commit lost candidate readiness') from error
                if pending_exists:
                    self.finalize_approval(offer)
                self.finish_recovery(record, self.root / offer['release'])
                return True
            if not ((current == new and running is None)
                    or (current == old and running == self.root / offer['base'])
                    or (current == old and running is None and allow_quiescent)):
                raise ValueError('Cloud activation commit is not durably observable')
            self.restore_previous_service(self.root / offer['base'], self.root / offer['release'], metadata,
                                          old, current, running)
            if not self.write_failed_activation_record(record):
                raise ValueError('Cloud activation failure could not be journaled')
            self.restore_pending(offer)
            if record['action'] == 'activate-auto':
                self.mark_automatic_failure(offer)
            self.finish_recovery(record, self.root / offer['base'])
            return False

        if (record['state'] == 'prepared' and current == new
                and running == self.root / offer['release']):
            if not consumed_exists:
                raise ValueError('Cloud activation recovery lost its consumed approval')
            try:
                self.healthy(self.root / offer['release'], HEALTH_TIMEOUT)
            except Exception as error:
                raise ValueError('Cloud activation recovery lost candidate readiness') from error
            if pending_exists:
                self.finalize_approval(offer)
            self.finish_recovery(record, self.root / offer['release'])
            return True

        self.restore_previous_service(self.root / offer['base'], self.root / offer['release'], metadata,
                                      old, current, running)

        if record['state'] == 'failed' and record['action'] == 'activate-auto':
            self.restore_pending(offer)
            self.mark_automatic_failure(offer)
        else:
            self.restore_pending(offer)
        self.finish_recovery(record, self.root / offer['base'])
        return False

    def dispatch(self, request):
        """Validate the desktop operation before reading or modifying the unit."""
        if request == {'action': 'inspect-stage'}:
            return self.staging_status()
        if request == {'action': 'inspect-quiescent-recovery'}:
            record = self.read_activation_record()
            if record is None:
                return {'state': 'empty'}
            offer = self.activation_offer(record)
            old, new = self.activation_dropins(record)
            try:
                metadata = self.trusted(self.dropin, stat.S_ISREG)
                if metadata.st_size > MAX_ACTIVATION_DROPIN or self.dropin.read_bytes() not in (old, new):
                    return {'state': 'empty'}
                running = self.running_release(self.root / offer['base'], self.root / offer['release'])
            except (OSError, ValueError):
                return {'state': 'empty'}
            if running is not None:
                return {'state': 'empty'}
            return self.status('recovery', offer)
        if request in ({'action': 'inspect'}, {'action': 'inspect-auto'}):
            record = self.read_activation_record()
            if record is not None:
                return self.status('recovery', self.activation_offer(record))
            offer = self.candidate()
            if offer is None or (request['action'] == 'inspect-auto'
                                 and not self.verified_for_automatic_update(offer)):
                return {'state': 'empty'}
            return self.status('ready', offer)
        if (not isinstance(request, dict) or set(request) != {'action', 'release', 'sha256'}
                or request['action'] not in ('activate', 'activate-auto', 'recover', 'recover-quiescent')):
            raise ValueError('Invalid desktop release action')
        if request['action'] in ('recover', 'recover-quiescent'):
            with self.release_lock():
                record = self.read_activation_record()
                if record is None:
                    raise ValueError('No Cloud activation recovery is pending')
                offer = self.activation_offer(record)
                if self.status('recover', offer) != {
                        'state': 'recover', 'release': request['release'], 'sha256': request['sha256']}:
                    raise ValueError('This Cloud activation recovery is no longer available')
                active = self.recover_activation(
                    allow_quiescent=request['action'] == 'recover-quiescent',
                    require_quiescent=request['action'] == 'recover-quiescent')
                if active:
                    return self.status('active', offer)
                pending = self.candidate()
                if pending is None:
                    raise ValueError('Cloud activation recovery did not restore its pending approval')
                return self.status('ready', pending)
        with self.release_lock():
            journal = self.root / ACTIVATION_JOURNAL
            if journal.exists() or journal.is_symlink():
                raise ValueError('Cloud activation recovery is pending')
            offer = self.candidate()
            if offer is None or self.status('activate', offer) != {'state': 'activate', 'release': request['release'], 'sha256': request['sha256']}:
                raise ValueError('This release is no longer available for approval')
            if request['action'] == 'activate-auto' and not self.verified_for_automatic_update(offer):
                raise ValueError('This release requires explicit review')
            consumed = self.root / offer['release'] / '.desktop-release-approved.json'
            if consumed.exists() or consumed.is_symlink():
                raise ValueError('This release approval has already been used')
            plan = self.activation_plan(offer)
            previous, candidate, metadata, old, new = plan
            lease, base_process = self.acquire_quiescence(previous, offer)
            release_target = previous
            try:
                record = {
                    'version': 2,
                    'state': 'prepared',
                    'workLease': lease.token,
                    'action': request['action'],
                    'base': offer['base'],
                    'release': offer['release'],
                    'sha256': offer['sha256'],
                    'oldDropin': base64.b64encode(old).decode('ascii'),
                    'oldDigest': hashlib.sha256(old).hexdigest(),
                    'newDigest': hashlib.sha256(new).hexdigest(),
                }
                self.write_activation_record(record)
                self.quiescence.confirm(self.owner, lease.offer, lease.token, base_process)
                with ActivationSignalGuard() as interruptions:
                    try:
                        self.consume_approval(offer)
                        started = time.monotonic()
                        self.activate(offer, interruptions=interruptions, plan=plan,
                                      commit=lambda: self.write_activation_record(
                                          record | {'state': 'committed'}, committed=True))
                        try:
                            self.finalize_approval(offer)
                        except Exception as error:
                            raise ActivationCommitUncertain(
                                'Cloud activation approval finalization is uncertain') from error
                    except BaseException as error:
                        interruptions.finish()
                        if isinstance(error, ActivationCommitUncertain):
                            release_target = None
                            raise
                        failed_record_written = False
                        if (request['action'] == 'activate-auto'
                                and not isinstance(error, (ActivationInterrupted, KeyboardInterrupt, SystemExit))):
                            failed_record_written = self.write_failed_activation_record(record)
                        if not self.previous_service_authenticated(previous, old):
                            release_target = None
                            raise
                        release_target = previous
                        _, consumed_data = self.approval_state(offer)
                        self.restore_pending(offer)
                        if (request['action'] == 'activate-auto'
                                and failed_record_written and consumed_data is not None):
                            receipt_dir = consumed.parent
                            os.replace(receipt_dir / VERIFIED, receipt_dir / FAILED_AUTO)
                            self.sync_directory(receipt_dir)
                        raise
                release_target = candidate
                self.record_activation_time(consumed.parent, started)
                self.release_quiescence(lease, candidate)
                lease = None
                try:
                    self.clear_activation_record()
                except OSError:
                    print('Cloud activated but its recovery journal could not be cleared', file=sys.stderr)
                return self.status('active', offer)
            except BaseException:
                if lease is not None and release_target is not None:
                    self.release_quiescence(lease, release_target)
                    lease = None
                    try:
                        self.clear_activation_record()
                    except OSError:
                        # The service is open; leave the durable journal for recovery.
                        pass
                raise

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

    def activate(self, offer, *, interruptions, plan, commit):
        """Switch the approved release with a running-base check and rollback."""
        previous, candidate, metadata, old, new = plan
        self.healthy(previous, RUNNING_HEALTH_TIMEOUT)
        self.validate_active_dropin(previous, old)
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
            commit()
        except ActivationCommitUncertain:
            interruptions.finish()
            raise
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
                self.sync_directory(self.dropin.parent)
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


def cloud_unit_quiescent(timeout):
    """Accept an inactive or failed unit with no process or queued job (`Job=0` or `Job=`)."""
    raw = systemd_control('show', UNIT, '--property=Id,ActiveState,SubState,MainPID,Job', timeout=timeout)
    fields = dict(line.split('=', 1) for line in raw.decode().splitlines() if '=' in line)
    return (fields.get('Id') == UNIT
            and fields.get('ActiveState') in ('inactive', 'failed')
            and fields.get('SubState') in ('dead', 'failed')
            and fields.get('MainPID') == '0'
            and 'Job' in fields and fields.get('Job') in ('', '0'))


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
        response = Deployment(
            ROOT, DROPIN, 0, systemd_control, wait_until_healthy,
            quiescence=UnixSocketQuiescenceController(),
        ).dispatch(read_request(sys.stdin.buffer))
    except (ActivationInterrupted, ActivationCommitUncertain, OSError, ValueError, KeyError,
            subprocess.SubprocessError, tarfile.TarError):
        # Never return environment settings, credentials, or full service output to the desktop.
        print('Cloud release operation failed', file=sys.stderr)
        return 1
    print(json.dumps(response))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
