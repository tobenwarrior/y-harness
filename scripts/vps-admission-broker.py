#!/usr/bin/python3 -I
"""Broker the root release helper's Cloud work-admission lease."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import pwd
import re
import secrets
import selectors
import socket
import stat
import struct
import subprocess
import sys
import threading
import time
from tempfile import NamedTemporaryFile


PROTOCOL_VERSION = 1
FRAME_MAX = 4096
MAX_JOURNAL = 64 * 1024
CONTROL_SOCKET = '/run/yharness-cloud-admission.sock'
HOST_SOCKET = '/run/yharness-cloud-admission-host.sock'
STATE_FILE = '/var/lib/yharness-cloud-admission/admission.json'
JOURNAL_FILE = '/opt/yharness-cloud/.desktop-release-activation.json'
INSTALLED_BROKER = '/usr/local/lib/yharness-cloud/vps-admission-broker.py'
RESERVATION_SECONDS = 30
HOST_READY_TIMEOUT = 5
RELEASE = re.compile(r'release-[a-z0-9][a-z0-9-]{0,95}')
DIGEST = re.compile(r'[0-9a-f]{64}')
INVOCATION = re.compile(r'[a-f0-9]{32}')
IDENTIFIER = re.compile(r'[A-Za-z0-9_-]{16,128}')
ACTIVE_PHASES = ('acquiring', 'reserved', 'held')


class AdmissionError(ValueError):
    """Report one bounded, fail-closed protocol or durable-state error."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def configured_cloud_uid(value=None):
    """Parse the dedicated Cloud UID supplied to the root socket worker."""
    raw = os.environ.get('YH_CLOUD_UID') if value is None else value
    if (not isinstance(raw, str) or re.fullmatch(r'[1-9][0-9]{0,9}', raw) is None
            or int(raw) > 2**31 - 1):
        raise AdmissionError('invalid-cloud-owner')
    return int(raw)


def configured_cloud_gid(value=None, *, fallback=None):
    """Parse the group owning the root-protected Host admission socket."""
    raw = os.environ.get('YH_CLOUD_GID') if value is None else value
    if raw is None and fallback is not None:
        raw = str(fallback)
    if (not isinstance(raw, str) or re.fullmatch(r'[1-9][0-9]{0,9}', raw) is None
            or int(raw) > 2**31 - 1):
        raise AdmissionError('invalid-cloud-group')
    return int(raw)


def admission_units(cloud_uid, cloud_gid=None):
    """Render two root-owned listeners activating one configured broker service."""
    cloud_uid = configured_cloud_uid(str(cloud_uid))
    if cloud_gid is None:
        cloud_gid = os.environ.get('YH_CLOUD_GID', str(cloud_uid))
    cloud_gid = configured_cloud_gid(str(cloud_gid))
    common = f'''User=root
Environment=YH_CLOUD_UID={cloud_uid}
Environment=YH_CLOUD_GID={cloud_gid}
StandardInput=null
StandardOutput=journal
StandardError=journal
NoNewPrivileges=yes
PrivateTmp=yes
PrivateNetwork=yes
ProtectSystem=strict
ProtectHome=read-only
StateDirectory=yharness-cloud-admission
StateDirectoryMode=0700
ReadWritePaths=/var/lib/yharness-cloud-admission
RestrictAddressFamilies=AF_UNIX
ProtectKernelTunables=yes
ProtectControlGroups=yes
ProtectKernelLogs=yes
ProtectKernelModules=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryMax=64M
TasksMax=16
LimitNOFILE=32
UMask=0077
TimeoutStartSec=10s
'''
    return {
        'yharness-cloud-admission-control.socket': f'''[Unit]
Description=Y Harness Cloud admission control socket

[Socket]
ListenStream={CONTROL_SOCKET}
FileDescriptorName=control
Service=yharness-cloud-admission.service
SocketUser=root
SocketGroup=root
SocketMode=0600
DirectoryMode=0755
Accept=no
Backlog=16
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
'''.encode(),
        'yharness-cloud-admission-host.socket': f'''[Unit]
Description=Y Harness Cloud Host admission socket

[Socket]
ListenStream={HOST_SOCKET}
FileDescriptorName=host
Service=yharness-cloud-admission.service
SocketUser=root
SocketGroup={cloud_gid}
SocketMode=0660
DirectoryMode=0755
Accept=no
Backlog=4
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
'''.encode(),
        'yharness-cloud-admission.service': f'''[Unit]
Description=Y Harness Cloud admission broker
Requires=yharness-cloud-admission-control.socket yharness-cloud-admission-host.socket

[Service]
Type=exec
Sockets=yharness-cloud-admission-control.socket yharness-cloud-admission-host.socket
ExecStart=/usr/bin/python3 -B -I {INSTALLED_BROKER} daemon
{common}
Restart=on-failure
RestartSec=1s
'''.encode(),
    }


def systemd_host_identity(release_name, process, *, timeout=2):
    """Verify a registered process against the Cloud user service invocation."""
    try:
        account = pwd.getpwnam('yharness-cloud')
        if process.get('uid') != account.pw_uid:
            return False
        result = subprocess.run([
            '/usr/bin/systemctl', '--user', '--no-pager', '--no-ask-password',
            '--machine=yharness-cloud@.host', 'show',
            '--property=Id,ActiveState,InvocationID,MainPID', '--', 'yharness-cloud.service',
        ], stdin=subprocess.DEVNULL, capture_output=True, text=True,
            timeout=timeout, check=True)
        fields = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        if (fields.get('Id') != 'yharness-cloud.service'
                or fields.get('ActiveState') != 'active'
                or fields.get('InvocationID') != process.get('invocation')
                or fields.get('MainPID') != process.get('pid')):
            return False
        running = Path('/proc') / process['pid']
        if running.stat().st_uid != account.pw_uid:
            return False
        command = running.joinpath('cmdline').read_bytes().split(b'\0')
        expected = os.fsencode(f'/opt/yharness-cloud/{release_name}/apps/cli/lib/bin.js')
        return expected in command
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        return False


def frame_bytes(message):
    """Encode one bounded JSON message with a four-byte network-order length."""
    if not isinstance(message, dict):
        raise AdmissionError('invalid-message')
    try:
        payload = json.dumps(message, separators=(',', ':'), sort_keys=True).encode('utf-8')
    except (TypeError, ValueError, RecursionError) as error:
        raise AdmissionError('invalid-message') from error
    if not payload or len(payload) > FRAME_MAX:
        raise AdmissionError('message-too-large')
    return struct.pack('!I', len(payload)) + payload


def read_exact(connection, size):
    """Read exactly one bounded frame segment or report a closed stream."""
    data = bytearray()
    while len(data) < size:
        chunk = connection.recv(size - len(data))
        if not chunk:
            raise AdmissionError('connection-closed')
        data.extend(chunk)
    return bytes(data)


def read_frame(connection):
    """Decode one bounded length-prefixed JSON message."""
    header = read_exact(connection, 4)
    size = struct.unpack('!I', header)[0]
    if not 0 < size <= FRAME_MAX:
        raise AdmissionError('message-too-large')
    try:
        message = json.loads(read_exact(connection, size))
    except (ValueError, RecursionError) as error:
        raise AdmissionError('invalid-message') from error
    if not isinstance(message, dict):
        raise AdmissionError('invalid-message')
    return message


def send_frame(connection, message):
    """Send one bounded length-prefixed JSON message."""
    connection.sendall(frame_bytes(message))


def identity(value):
    """Validate and copy one systemd process identity."""
    if (not isinstance(value, dict) or set(value) != {'uid', 'pid', 'invocation'}
            or type(value['uid']) is not int or value['uid'] < 0
            or not isinstance(value['pid'], str)
            or re.fullmatch(r'[1-9][0-9]{0,9}', value['pid']) is None
            or not isinstance(value['invocation'], str)
            or INVOCATION.fullmatch(value['invocation']) is None):
        raise AdmissionError('invalid-process')
    return {'uid': value['uid'], 'pid': value['pid'], 'invocation': value['invocation']}


def identity_key(value):
    """Return the immutable key used for an exact registered process."""
    checked = identity(value)
    return checked['uid'], checked['pid'], checked['invocation']


def offer(value):
    """Validate and copy one exact staged release offer."""
    if (not isinstance(value, dict) or set(value) != {'base', 'release', 'sha256'}
            or any(not isinstance(value[key], str) for key in value)
            or RELEASE.fullmatch(value['base']) is None
            or RELEASE.fullmatch(value['release']) is None
            or DIGEST.fullmatch(value['sha256']) is None
            or value['base'] == value['release']):
        raise AdmissionError('invalid-offer')
    return dict(value)


def peer_credentials(connection):
    """Return Linux kernel peer credentials for one accepted Unix socket."""
    credentials = struct.Struct('=iII')
    option = getattr(socket, 'SO_PEERCRED', None)
    if option is None:
        raise AdmissionError('peer-credentials-unavailable')
    try:
        raw = connection.getsockopt(socket.SOL_SOCKET, option, credentials.size)
        pid, uid, gid = credentials.unpack(raw)
    except (OSError, struct.error) as error:
        raise AdmissionError('peer-credentials-unavailable') from error
    if pid <= 0 or uid < 0 or gid < 0:
        raise AdmissionError('invalid-peer-credentials')
    return {'pid': pid, 'uid': uid, 'gid': gid}


class HostChannel:
    """Keep one registered Host stream and correlate bounded broker commands."""

    def __init__(self, broker, connection, release_name, process, timeout):
        self.broker = broker
        self.connection = connection
        self.release = release_name
        self.process = dict(process)
        self.timeout = timeout
        self._send_lock = threading.Lock()
        self._condition = threading.Condition()
        self._pending = set()
        self._responses = {}
        self._closed = False
        self._reader = None

    @property
    def key(self):
        """Return the release and exact process key for this registration."""
        return self.release, identity_key(self.process)

    def start(self):
        """Start reading Host replies without sharing a reader with control RPC."""
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self):
        try:
            while True:
                message = read_frame(self.connection)
                if (message.get('version') != PROTOCOL_VERSION
                        or message.get('kind') != 'host-reply'
                        or not isinstance(message.get('requestId'), str)
                        or IDENTIFIER.fullmatch(message['requestId']) is None):
                    raise AdmissionError('invalid-host-reply')
                with self._condition:
                    request_id = message['requestId']
                    if request_id in self._pending:
                        self._pending.remove(request_id)
                        self._responses[request_id] = message
                        self._condition.notify_all()
        except (AdmissionError, OSError):
            self.close()

    def close(self):
        """Close the Host stream and wake a waiting root command."""
        with self._condition:
            if self._closed:
                return
            self._closed = True
            self._pending.clear()
            self._responses.clear()
            self._condition.notify_all()
        try:
            self.connection.close()
        except OSError:
            pass
        self.broker.drop_channel(self)

    def request(self, action, payload):
        """Send one command and wait for its exact correlated Host reply."""
        request_id = self.broker.identifier()
        message = {'version': PROTOCOL_VERSION, 'kind': 'broker-command', 'action': action,
                   'requestId': request_id, **payload}
        with self._send_lock:
            with self._condition:
                if self._closed:
                    raise AdmissionError('host-unavailable')
                self._pending.add(request_id)
            try:
                send_frame(self.connection, message)
            except OSError as error:
                with self._condition:
                    self._pending.discard(request_id)
                self.close()
                raise AdmissionError('host-unavailable') from error
            deadline = time.monotonic() + self.timeout
            with self._condition:
                while request_id not in self._responses and not self._closed:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self._pending.discard(request_id)
                        raise AdmissionError('host-timeout')
                    self._condition.wait(remaining)
                if self._closed:
                    self._pending.discard(request_id)
                    raise AdmissionError('host-unavailable')
                return self._responses.pop(request_id)


class AdmissionBroker:
    """Persist and broker one root-owned Cloud admission hold."""

    def __init__(self, state_path=STATE_FILE, journal_path=JOURNAL_FILE, *, cloud_uid,
                 control_uid=0, state_uid=None, reservation_seconds=RESERVATION_SECONDS,
                 now=None, token_factory=None, peer_credentials_fn=None, command_timeout=5,
                 host_ready_timeout=HOST_READY_TIMEOUT, host_identity_fn=None):
        if type(cloud_uid) is not int or cloud_uid <= 0:
            raise AdmissionError('invalid-cloud-owner')
        if type(control_uid) is not int or control_uid < 0:
            raise AdmissionError('invalid-control-owner')
        self.state_path = Path(state_path)
        self.journal_path = Path(journal_path)
        self.cloud_uid = cloud_uid
        self.control_uid = control_uid
        self.state_uid = os.getuid() if state_uid is None else state_uid
        self.reservation_seconds = reservation_seconds
        self.now = time.time if now is None else now
        self._token_factory = secrets.token_urlsafe if token_factory is None else token_factory
        self._peer_credentials = (peer_credentials_fn
                                  if peer_credentials_fn is not None else peer_credentials)
        self.command_timeout = command_timeout
        self.host_ready_timeout = host_ready_timeout
        self.host_identity = host_identity_fn
        self._lock = threading.RLock()
        self._channels_changed = threading.Condition(self._lock)
        self._channels = {}

    def identifier(self):
        """Create one bounded correlation identifier."""
        value = self._token_factory(18)
        if not isinstance(value, str) or IDENTIFIER.fullmatch(value) is None:
            raise AdmissionError('invalid-generated-identifier')
        return value

    def lease_token(self):
        """Create one bounded durable lease token."""
        value = self._token_factory(24)
        if not isinstance(value, str) or IDENTIFIER.fullmatch(value) is None:
            raise AdmissionError('invalid-generated-lease')
        return value

    def _trusted_state(self):
        self._trusted_directory(self.state_path.parent)
        try:
            info = self.state_path.lstat()
        except FileNotFoundError:
            return None
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != self.state_uid or info.st_mode & 0o077
                or info.st_size > FRAME_MAX):
            raise AdmissionError('invalid-state-file')
        try:
            state = json.loads(self.state_path.read_bytes())
        except (OSError, ValueError, RecursionError) as error:
            raise AdmissionError('invalid-state-file') from error
        return self._validate_state(state)

    @staticmethod
    def _validate_state(state):
        keys = {'version', 'phase', 'ownerUid', 'offer', 'lease', 'baseProcess',
                'expiresAt', 'activeRelease', 'activeProcess'}
        if not isinstance(state, dict) or set(state) != keys or state.get('version') != PROTOCOL_VERSION:
            raise AdmissionError('invalid-state')
        if state['phase'] not in (*ACTIVE_PHASES, 'released'):
            raise AdmissionError('invalid-state')
        if type(state['ownerUid']) is not int or state['ownerUid'] < 0:
            raise AdmissionError('invalid-state')
        checked_offer = offer(state['offer'])
        if (not isinstance(state['lease'], str) or IDENTIFIER.fullmatch(state['lease']) is None):
            raise AdmissionError('invalid-state')
        if state['phase'] in ('acquiring', 'reserved'):
            if type(state['expiresAt']) is not int or state['expiresAt'] <= 0:
                raise AdmissionError('invalid-state')
        elif state['expiresAt'] is not None:
            raise AdmissionError('invalid-state')
        checked_process = identity(state['baseProcess'])
        if checked_process['uid'] <= 0:
            raise AdmissionError('invalid-state')
        active_release = state['activeRelease']
        active_process = state['activeProcess']
        if state['phase'] == 'released':
            if (not isinstance(active_release, str)
                    or active_release not in (checked_offer['base'], checked_offer['release'])
                    or active_process is None):
                raise AdmissionError('invalid-state')
            active_process = identity(active_process)
            if active_process['uid'] <= 0:
                raise AdmissionError('invalid-state')
        elif active_release is not None or active_process is not None:
            raise AdmissionError('invalid-state')
        return {'version': PROTOCOL_VERSION, 'phase': state['phase'],
                'ownerUid': state['ownerUid'], 'offer': checked_offer,
                'lease': state['lease'], 'baseProcess': checked_process,
                'expiresAt': state['expiresAt'], 'activeRelease': active_release,
                'activeProcess': active_process}

    def _write_state(self, state):
        """Atomically persist the hold before exposing its protocol result."""
        state = self._validate_state(state)
        self._trusted_directory(self.state_path.parent)
        payload = json.dumps(state, separators=(',', ':'), sort_keys=True).encode('utf-8') + b'\n'
        with NamedTemporaryFile(mode='wb', dir=self.state_path.parent,
                                prefix='.yh-admission-', delete=False) as output:
            temporary = Path(output.name)
            try:
                output.write(payload)
                output.flush()
                os.fchmod(output.fileno(), 0o600)
                if os.geteuid() == 0:
                    os.fchown(output.fileno(), self.state_uid, -1)
                os.fsync(output.fileno())
                os.replace(temporary, self.state_path)
                self._sync_directory(self.state_path.parent)
            finally:
                temporary.unlink(missing_ok=True)

    @staticmethod
    def _sync_directory(path):
        """Persist one state-directory namespace update."""
        descriptor = os.open(path, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def _trusted_directory(self, path):
        """Require the state directory to be a root-owned non-symlink directory."""
        try:
            info = path.lstat()
        except OSError as error:
            raise AdmissionError('invalid-state-directory') from error
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != self.state_uid or info.st_mode & 0o022:
            raise AdmissionError('invalid-state-directory')

    def _journal_matches(self, state):
        """Promote a reservation only when the v2 journal binds the lease exactly."""
        record = self._journal_record(state)
        return (record is not None and record.get('version') == 2
                and record.get('workLease') == state['lease'])

    def _journal_record(self, state):
        """Read one bounded journal for offer matching without authorizing it."""
        try:
            info = self.journal_path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != self.state_uid or info.st_mode & 0o077
                    or info.st_size > MAX_JOURNAL):
                return None
            record = json.loads(self.journal_path.read_bytes())
        except (FileNotFoundError, OSError, ValueError, RecursionError):
            return None
        if not isinstance(record, dict):
            return None
        if (record.get('base') != state['offer']['base']
                or record.get('release') != state['offer']['release']
                or record.get('sha256') != state['offer']['sha256']):
            return None
        return record

    def _reconcile_locked(self):
        state = self._trusted_state()
        if state is None:
            return None
        if state['phase'] in ('acquiring', 'reserved'):
            if state['expiresAt'] is not None and self.now() >= state['expiresAt']:
                state['phase'] = 'released'
                state['expiresAt'] = None
                state['activeRelease'] = state['offer']['base']
                state['activeProcess'] = state['baseProcess']
                self._write_state(state)
        return state

    def reconcile_expired(self):
        """Close an exact reserved Host after expiry so it reconnects as open."""
        with self._lock:
            before = self._trusted_state()
            if (before is None or before['phase'] not in ('acquiring', 'reserved')
                    or before['expiresAt'] is None or self.now() < before['expiresAt']):
                return
            state = self._reconcile_locked()
            if state is None or state['phase'] != 'released':
                return
            channel = self._find_channel_locked(before['offer']['base'], before['baseProcess'])
            if channel is not None:
                channel.close()

    @staticmethod
    def _offer_result(state, phase=None):
        """Project the bounded control reply for one durable state."""
        result = {'version': PROTOCOL_VERSION, 'state': state['phase'] if phase is None else phase,
                  'lease': state['lease']}
        return result

    def _check_control_peer(self, peer):
        if not isinstance(peer, dict) or peer.get('uid') != self.control_uid:
            raise AdmissionError('control-peer-refused')

    def _check_host_peer(self, peer, process):
        if (not isinstance(peer, dict) or peer.get('uid') != self.cloud_uid
                or peer.get('pid') != int(process['pid']) or process['uid'] != self.cloud_uid):
            raise AdmissionError('host-peer-refused')

    def _find_channel_locked(self, release_name, process):
        return self._channels.get((release_name, identity_key(process)))

    def drop_channel(self, channel):
        """Remove one disconnected Host registration without changing a durable hold."""
        with self._lock:
            if self._channels.get(channel.key) is channel:
                del self._channels[channel.key]
                self._channels_changed.notify_all()

    def register_host(self, peer, request, connection):
        """Validate a Host registration without publishing its command channel yet."""
        if (not isinstance(request, dict)
                or set(request) != {'version', 'kind', 'action', 'release', 'process'}
                or request.get('version') != PROTOCOL_VERSION
                or request.get('kind') != 'host'
                or request.get('action') != 'register'
                or not isinstance(request.get('release'), str)
                or RELEASE.fullmatch(request['release']) is None):
            raise AdmissionError('invalid-host-registration')
        process = identity(request['process'])
        self._check_host_peer(peer, process)
        if self.host_identity is not None and not self.host_identity(request['release'], process):
            raise AdmissionError('host-process-refused')
        with self._lock:
            state = self._reconcile_locked()
            if state is not None and state['phase'] in ACTIVE_PHASES:
                if request['release'] not in (state['offer']['base'], state['offer']['release']):
                    raise AdmissionError('host-release-refused')
            channel = HostChannel(self, connection, request['release'], process, self.command_timeout)
            hold = (state is not None and state['phase'] in ACTIVE_PHASES
                    and request['release'] in (state['offer']['base'], state['offer']['release']))
            response = {'version': PROTOCOL_VERSION, 'state': 'hold' if hold else 'open'}
            if hold:
                response.update({'lease': state['lease'], 'offer': dict(state['offer'])})
            return channel, response

    def activate_host(self, channel, response, ready):
        """Publish a Host channel only after it acknowledges its registration state."""
        process = channel.process
        expected_keys = {'version', 'kind', 'state', 'process'}
        if response['state'] == 'hold':
            expected_keys.add('lease')
        if (not isinstance(ready, dict) or set(ready) != expected_keys
                or ready.get('version') != PROTOCOL_VERSION
                or ready.get('kind') != 'host-ready'
                or ready.get('state') != response['state']
                or identity(ready.get('process')) != process):
            raise AdmissionError('invalid-host-ready')
        if response['state'] == 'hold' and ready['lease'] != response['lease']:
            raise AdmissionError('invalid-host-ready')
        with self._lock:
            state = self._reconcile_locked()
            if response['state'] == 'hold':
                if (state is None or state['phase'] not in ACTIVE_PHASES
                        or state['lease'] != response['lease']
                        or channel.release not in (state['offer']['base'], state['offer']['release'])):
                    raise AdmissionError('host-registration-changed')
            elif state is not None and state['phase'] in ACTIVE_PHASES:
                raise AdmissionError('host-registration-changed')
            send_frame(channel.connection, {'version': PROTOCOL_VERSION, 'state': 'registered'})
            old = self._channels.get(channel.key)
            self._channels[channel.key] = channel
            if old is not None:
                old.close()
            self._channels_changed.notify_all()

    def _validate_control_request(self, peer, request):
        if (not isinstance(request, dict) or request.get('version') != PROTOCOL_VERSION
                or request.get('kind') != 'control'
                or request.get('ownerUid') != peer.get('uid')):
            raise AdmissionError('invalid-control-request')
        action = request.get('action')
        if action == 'acquire':
            if set(request) != {'version', 'kind', 'action', 'ownerUid', 'offer', 'baseProcess'}:
                raise AdmissionError('invalid-control-request')
            checked_offer = offer(request['offer'])
            checked_process = identity(request['baseProcess'])
            if checked_process['uid'] != self.cloud_uid:
                raise AdmissionError('invalid-process')
            return action, checked_offer, checked_process
        if action == 'release':
            if set(request) != {'version', 'kind', 'action', 'ownerUid', 'offer', 'lease',
                                'activeRelease', 'process'}:
                raise AdmissionError('invalid-control-request')
            checked_offer = offer(request['offer'])
            if (not isinstance(request['lease'], str)
                    or IDENTIFIER.fullmatch(request['lease']) is None):
                raise AdmissionError('invalid-lease')
            if (not isinstance(request['activeRelease'], str)
                    or request['activeRelease'] not in (checked_offer['base'], checked_offer['release'])):
                raise AdmissionError('invalid-active-release')
            checked_process = identity(request['process'])
            if checked_process['uid'] != self.cloud_uid:
                raise AdmissionError('invalid-process')
            return action, checked_offer, checked_process
        if action == 'confirm':
            if set(request) != {'version', 'kind', 'action', 'ownerUid', 'offer',
                                'baseProcess', 'lease'}:
                raise AdmissionError('invalid-control-request')
            checked_offer = offer(request['offer'])
            checked_process = identity(request['baseProcess'])
            if checked_process['uid'] != self.cloud_uid:
                raise AdmissionError('invalid-process')
            if (not isinstance(request['lease'], str)
                    or IDENTIFIER.fullmatch(request['lease']) is None):
                raise AdmissionError('invalid-lease')
            return action, checked_offer, checked_process
        raise AdmissionError('unknown-action')

    def confirm(self, peer, request):
        """Promote the exact journaled reservation without creating a replacement."""
        self._check_control_peer(peer)
        action, checked_offer, checked_process = self._validate_control_request(peer, request)
        if action != 'confirm':
            raise AdmissionError('unknown-action')
        with self._lock:
            state = self._reconcile_locked()
            if (state is not None and state['phase'] == 'reserved'
                    and state['ownerUid'] == peer['uid']
                    and state['offer'] == checked_offer
                    and state['baseProcess'] == checked_process
                    and state['lease'] == request['lease']
                    and self._journal_matches(state)):
                state['phase'] = 'held'
                state['expiresAt'] = None
                self._write_state(state)
            if (state is None or state['phase'] != 'held'
                    or state['ownerUid'] != peer['uid']
                    or state['offer'] != checked_offer
                    or state['baseProcess'] != checked_process
                    or state['lease'] != request['lease']):
                raise AdmissionError('admission-mismatch')
            return {'version': PROTOCOL_VERSION, 'state': 'held', 'lease': state['lease']}

    def acquire(self, peer, request):
        """Close the exact registered base Host before returning a reservation."""
        self._check_control_peer(peer)
        action, checked_offer, checked_process = self._validate_control_request(peer, request)
        if action != 'acquire':
            raise AdmissionError('unknown-action')
        with self._lock:
            state = self._reconcile_locked()
            if state is not None:
                exact = (state['ownerUid'] == peer['uid']
                         and state['offer'] == checked_offer
                         and state['baseProcess'] == checked_process)
                if state['phase'] == 'released':
                    if (state['ownerUid'] == peer['uid'] and state['offer'] == checked_offer
                            and self._journal_record(state) is not None):
                        raise AdmissionError('lease-already-released')
                    state = None
                else:
                    if not exact:
                        raise AdmissionError('admission-busy')
                    if state['phase'] == 'held':
                        return self._offer_result(state, 'held')
                    if state['phase'] == 'reserved':
                        return self._offer_result(state, 'reserved')
                    raise AdmissionError('admission-busy')
            state = {'version': PROTOCOL_VERSION, 'phase': 'acquiring',
                     'ownerUid': peer['uid'], 'offer': checked_offer,
                     'lease': self.lease_token(), 'baseProcess': checked_process,
                     'expiresAt': int(self.now() + self.reservation_seconds),
                     'activeRelease': None, 'activeProcess': None}
            self._write_state(state)
            channel = self._find_channel_locked(checked_offer['base'], checked_process)
            if channel is None:
                deadline = time.monotonic() + self.host_ready_timeout
                while channel is None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self._channels_changed.wait(remaining)
                    channel = self._find_channel_locked(checked_offer['base'], checked_process)
            if channel is None:
                raise AdmissionError('host-unavailable')
            try:
                reply = channel.request('quiesce', {
                    'offer': checked_offer, 'lease': state['lease'],
                    'expiresAt': state['expiresAt'],
                })
                if (set(reply) != {'version', 'kind', 'action', 'requestId', 'lease', 'process'}
                        or reply.get('version') != PROTOCOL_VERSION
                        or reply.get('kind') != 'host-reply'
                        or reply.get('action') != 'quiesced'
                        or reply.get('lease') != state['lease']
                        or identity(reply.get('process')) != checked_process):
                    raise AdmissionError('host-refused')
            except AdmissionError:
                raise
            state['phase'] = 'reserved'
            self._write_state(state)
            return self._offer_result(state, 'reserved')

    def release(self, peer, request):
        """Persist release before asking the exact active Host to reopen work."""
        self._check_control_peer(peer)
        action, checked_offer, checked_process = self._validate_control_request(peer, request)
        if action != 'release':
            raise AdmissionError('unknown-action')
        with self._lock:
            state = self._reconcile_locked()
            if state is None:
                raise AdmissionError('no-admission-hold')
            exact = (state['ownerUid'] == peer['uid'] and state['offer'] == checked_offer
                     and state['lease'] == request['lease'])
            if state['phase'] == 'released' and exact:
                if request['activeRelease'] != state['activeRelease']:
                    raise AdmissionError('admission-mismatch')
                if checked_process != state['activeProcess']:
                    channel = self._find_channel_locked(request['activeRelease'], checked_process)
                    if channel is None or self.host_identity is None:
                        raise AdmissionError('admission-mismatch')
                    try:
                        trusted = self.host_identity(request['activeRelease'], checked_process)
                    except (OSError, ValueError, subprocess.SubprocessError):
                        trusted = False
                    if not trusted:
                        raise AdmissionError('admission-mismatch')
                    state['activeProcess'] = checked_process
                    self._write_state(state)
                return {'version': PROTOCOL_VERSION, 'state': 'released'}
            if state['phase'] not in ACTIVE_PHASES or not exact:
                raise AdmissionError('admission-mismatch')
            channel = self._find_channel_locked(request['activeRelease'], checked_process)
            if channel is None:
                raise AdmissionError('active-host-unavailable')
            state['phase'] = 'released'
            state['expiresAt'] = None
            state['activeRelease'] = request['activeRelease']
            state['activeProcess'] = checked_process
            self._write_state(state)
            try:
                reply = channel.request('open', {
                    'offer': checked_offer, 'lease': state['lease'],
                    'activeRelease': request['activeRelease'],
                })
                if (set(reply) != {'version', 'kind', 'action', 'requestId', 'lease', 'process'}
                        or reply.get('version') != PROTOCOL_VERSION
                        or reply.get('kind') != 'host-reply'
                        or reply.get('action') != 'opened'
                        or reply.get('lease') != state['lease']
                        or identity(reply.get('process')) != checked_process):
                    raise AdmissionError('host-refused')
            except AdmissionError:
                # The durable released tombstone makes retry idempotent and a reconnect opens work.
                pass
            return {'version': PROTOCOL_VERSION, 'state': 'released'}

    def handle_control(self, connection):
        """Serve one root control request and one framed reply."""
        peer = self._peer_credentials(connection)
        try:
            request = read_frame(connection)
            if request.get('action') == 'acquire':
                response = self.acquire(peer, request)
            elif request.get('action') == 'confirm':
                response = self.confirm(peer, request)
            else:
                response = self.release(peer, request)
        except (AdmissionError, OSError) as error:
            response = {'version': PROTOCOL_VERSION, 'state': 'error',
                        'code': error.code if isinstance(error, AdmissionError) else 'connection-error'}
        send_frame(connection, response)

    def handle_host(self, connection):
        """Register one Cloud Host stream after its framed ready acknowledgement."""
        peer = self._peer_credentials(connection)
        channel = None
        try:
            request = read_frame(connection)
            channel, response = self.register_host(peer, request, connection)
            send_frame(connection, response)
            connection.settimeout(self.host_ready_timeout)
            ready = read_frame(connection)
            connection.settimeout(None)
            self.activate_host(channel, response, ready)
            channel.start()
            if channel._reader is not None:
                channel._reader.join()
        except (AdmissionError, OSError) as error:
            try:
                send_frame(connection, {'version': PROTOCOL_VERSION, 'state': 'error',
                                        'code': error.code if isinstance(error, AdmissionError)
                                        else 'connection-error'})
            except OSError:
                pass
        finally:
            if channel is not None:
                channel.close()
            try:
                connection.close()
            except OSError:
                pass


def inherited_listeners(environ=None, *, fd_start=3):
    """Read the two named, non-accepting sockets passed by systemd."""
    environ = os.environ if environ is None else environ
    if environ.get('LISTEN_PID') != str(os.getpid()):
        raise AdmissionError('invalid-listener-owner')
    try:
        count = int(environ.get('LISTEN_FDS', ''))
    except ValueError as error:
        raise AdmissionError('invalid-listener-count') from error
    names = environ.get('LISTEN_FDNAMES', '').split(':')
    if count != 2 or names != ['control', 'host']:
        raise AdmissionError('invalid-listener-set')
    listeners = {}
    try:
        for index, name in enumerate(names):
            listener = socket.fromfd(fd_start + index, socket.AF_UNIX, socket.SOCK_STREAM)
            if listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM:
                listener.close()
                raise AdmissionError('invalid-listener-type')
            listener.setblocking(False)
            listeners[name] = listener
            try:
                os.close(fd_start + index)
            except OSError:
                pass
    except BaseException:
        for listener in listeners.values():
            listener.close()
        raise
    return listeners


class AdmissionServer:
    """Dispatch both inherited listeners through one broker and bounded workers."""

    def __init__(self, broker, listeners, *, control_limit=4, host_limit=2,
                 control_timeout=15):
        if set(listeners) != {'control', 'host'}:
            raise AdmissionError('invalid-listener-set')
        if (type(control_limit) is not int or control_limit <= 0
                or type(host_limit) is not int or host_limit <= 0):
            raise AdmissionError('invalid-dispatch-limit')
        self.broker = broker
        self.listeners = dict(listeners)
        self.control_timeout = control_timeout
        self._limits = {
            'control': threading.BoundedSemaphore(control_limit),
            'host': threading.BoundedSemaphore(host_limit),
        }
        self._selector = selectors.DefaultSelector()
        for name, listener in self.listeners.items():
            listener.setblocking(False)
            self._selector.register(listener, selectors.EVENT_READ, name)
        self._executor = ThreadPoolExecutor(
            max_workers=control_limit + host_limit,
            thread_name_prefix='yh-admission',
        )
        self._stopped = threading.Event()
        self._reconciler = threading.Thread(
            target=self._reconcile_loop, name='yh-admission-reconcile', daemon=True,
        )

    def stop(self):
        """Request a graceful loop stop after active channels close."""
        self._stopped.set()

    def _reconcile_loop(self):
        while not self._stopped.is_set():
            try:
                self.broker.reconcile_expired()
            except (AdmissionError, OSError):
                pass
            self._stopped.wait(0.25)

    def _busy(self, connection):
        """Reject one connection without admitting it to the broker."""
        try:
            connection.settimeout(1)
            send_frame(connection, {
                'version': PROTOCOL_VERSION, 'state': 'error', 'code': 'server-busy',
            })
        except OSError:
            pass
        finally:
            connection.close()

    def _dispatch(self, name, connection, limit):
        try:
            if name == 'control':
                connection.settimeout(self.control_timeout)
                self.broker.handle_control(connection)
            else:
                connection.settimeout(self.broker.host_ready_timeout)
                self.broker.handle_host(connection)
        finally:
            try:
                connection.close()
            except OSError:
                pass
            limit.release()

    def serve_forever(self):
        """Accept bounded control and persistent Host channels until stopped."""
        self._reconciler.start()
        try:
            while not self._stopped.is_set():
                for key, _mask in self._selector.select(0.25):
                    name = key.data
                    try:
                        connection, _address = key.fileobj.accept()
                    except (BlockingIOError, OSError):
                        continue
                    limit = self._limits[name]
                    if not limit.acquire(blocking=False):
                        self._busy(connection)
                        continue
                    try:
                        self._executor.submit(self._dispatch, name, connection, limit)
                    except RuntimeError:
                        limit.release()
                        connection.close()
        finally:
            self._stopped.set()
            self._reconciler.join()
            self._selector.close()
            for listener in self.listeners.values():
                try:
                    listener.close()
                except OSError:
                    pass
            self._executor.shutdown(wait=True)


def run_daemon(*, cloud_uid=None, control_uid=0, state_path=STATE_FILE,
               journal_path=JOURNAL_FILE, listeners=None, broker_factory=AdmissionBroker,
               server_factory=AdmissionServer, host_identity_fn=systemd_host_identity,
               peer_credentials_fn=None, require_root=True):
    """Run one broker process over both systemd-provided listener sockets."""
    if require_root and os.geteuid() != 0:
        raise AdmissionError('root-required')
    cloud_uid = configured_cloud_uid() if cloud_uid is None else configured_cloud_uid(str(cloud_uid))
    listeners = inherited_listeners() if listeners is None else listeners
    broker = broker_factory(state_path=state_path, journal_path=journal_path,
                            cloud_uid=cloud_uid, control_uid=control_uid,
                            host_identity_fn=host_identity_fn,
                            peer_credentials_fn=peer_credentials_fn)
    server = server_factory(broker, listeners)
    server.serve_forever()


def run_worker(channel, *, cloud_uid=None, fd=0, broker_factory=AdmissionBroker):
    """Serve one systemd socket-activated control or Host connection."""
    if channel == 'daemon':
        return run_daemon(cloud_uid=cloud_uid, broker_factory=broker_factory)
    if os.geteuid() != 0:
        raise AdmissionError('root-required')
    cloud_uid = configured_cloud_uid() if cloud_uid is None else configured_cloud_uid(str(cloud_uid))
    broker = broker_factory(cloud_uid=cloud_uid)
    connection = socket.fromfd(fd, socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        if channel == 'control':
            broker.handle_control(connection)
        elif channel == 'host':
            broker.handle_host(connection)
        else:
            raise AdmissionError('unknown-worker')
    finally:
        connection.close()


def main():
    """Serve one root-owned socket-activated admission request."""
    if sys.argv[1:] not in (['daemon'], ['control-worker'], ['host-worker']):
        return 1
    try:
        if sys.argv[1] == 'daemon':
            run_worker('daemon')
        else:
            run_worker(sys.argv[1][:-len('-worker')])
    except (AdmissionError, OSError, ValueError):
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
