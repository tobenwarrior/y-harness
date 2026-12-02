"""Exercise the offline Cloud admission broker state and framed protocol."""

import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest.mock import Mock, patch


SPEC = importlib.util.spec_from_file_location(
    'vps_admission_broker', Path(__file__).with_name('vps-admission-broker.py'))
broker_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(broker_module)


class FakeChannel:
    """Answer the broker's Host commands without opening a service socket."""

    def __init__(self, release, process):
        self.release = release
        self.process = process
        self.commands = []
        self.closed = False

    def request(self, action, payload):
        self.commands.append((action, payload))
        response_action = 'quiesced' if action == 'quiesce' else 'opened'
        return {
            'version': 1,
            'kind': 'host-reply',
            'action': response_action,
            'requestId': 'r' * 16,
            'lease': payload['lease'],
            'process': self.process,
        }

    @property
    def key(self):
        return self.release, broker_module.identity_key(self.process)

    def close(self):
        self.closed = True


class BrokerTests(unittest.TestCase):
    """Cover durable reservations, exact identity, and idempotent release."""

    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.state = root / 'admission.json'
        self.journal = root / 'activation.json'
        self.clock = [100]
        self.tokens = iter(('l' * 24, 'r' * 24, 's' * 24))
        self.broker = broker_module.AdmissionBroker(
            self.state, self.journal, cloud_uid=501, now=lambda: self.clock[0],
            token_factory=lambda _size: next(self.tokens))
        self.peer = {'pid': 10, 'uid': 0, 'gid': 0}
        self.host_peer = {'pid': 42, 'uid': 501, 'gid': 501}
        self.base = {'uid': 501, 'pid': '42', 'invocation': 'a' * 32}
        self.candidate = {'uid': 501, 'pid': '43', 'invocation': 'b' * 32}
        self.offer = {'base': 'release-old', 'release': 'release-new', 'sha256': 'c' * 64}
        self.acquire_request = {
            'version': 1, 'kind': 'control', 'action': 'acquire', 'ownerUid': 0,
            'offer': self.offer, 'baseProcess': self.base,
        }
        self.base_channel = FakeChannel(self.offer['base'], self.base)
        self.broker._channels[self.base_channel.key] = self.base_channel

    def write_journal(self):
        lease = json.loads(self.state.read_text())['lease']
        self.journal.write_text(json.dumps({
            'version': 2, 'state': 'prepared', 'action': 'activate',
            **self.offer, 'workLease': lease, 'oldDropin': 'old',
            'oldDigest': 'd' * 64, 'newDigest': 'e' * 64,
        }))
        self.journal.chmod(0o600)

    def reserve(self):
        response = self.broker.acquire(self.peer, self.acquire_request)
        self.assertEqual(response['state'], 'reserved')
        return response['lease']

    def test_acquire_quiesces_exact_registered_base_and_persists_reservation(self):
        lease = self.reserve()
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'reserved')
        self.assertEqual(self.base_channel.commands, [('quiesce', {
            'offer': self.offer, 'lease': lease, 'expiresAt': 130,
        })])

    def test_lost_acquire_reply_cannot_leave_an_unjournaled_hold(self):
        self.reserve()
        self.clock[0] = 131
        self.assertEqual(self.broker._reconcile_locked()['phase'], 'released')
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'released')
        self.assertEqual(self.base_channel.commands[0][1]['expiresAt'], 130)

    def test_expired_reservation_closes_the_exact_host_channel(self):
        self.reserve()
        self.clock[0] = 131
        self.broker.reconcile_expired()
        self.assertTrue(self.base_channel.closed)
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'released')

    def test_active_state_requires_bounded_reservation_or_indefinite_hold(self):
        raw = {
            'version': 1, 'phase': 'reserved', 'ownerUid': 0, 'offer': self.offer,
            'lease': 'l' * 24, 'baseProcess': self.base, 'expiresAt': None,
            'activeRelease': None, 'activeProcess': None,
        }
        self.state.write_text(json.dumps(raw))
        self.state.chmod(0o600)
        with self.assertRaisesRegex(broker_module.AdmissionError, 'invalid-state'):
            self.broker._trusted_state()

        raw['phase'] = 'held'
        raw['expiresAt'] = 130
        self.state.write_text(json.dumps(raw))
        with self.assertRaisesRegex(broker_module.AdmissionError, 'invalid-state'):
            self.broker._trusted_state()

    def test_exact_activation_journal_promotes_reservation_across_broker_restart(self):
        lease = self.reserve()
        self.write_journal()
        restarted = broker_module.AdmissionBroker(
            self.state, self.journal, cloud_uid=501, now=lambda: self.clock[0],
            token_factory=lambda _size: 's' * 24)
        self.assertEqual(restarted._reconcile_locked()['phase'], 'reserved')
        self.assertEqual(restarted.confirm(self.peer, {
            'version': 1, 'kind': 'control', 'action': 'confirm', 'ownerUid': 0,
            'offer': self.offer, 'baseProcess': self.base, 'lease': lease,
        })['state'], 'held')
        _channel, response = restarted.register_host(
            {'pid': 43, 'uid': 501, 'gid': 501}, {
                'version': 1, 'kind': 'host', 'action': 'register',
                'release': self.offer['release'], 'process': self.candidate,
            }, object())
        self.assertEqual(response['state'], 'hold')
        self.assertEqual(response['offer'], self.offer)
        self.assertEqual(lease, json.loads(self.state.read_text())['lease'])

    def test_confirm_promotes_only_the_exact_v2_journaled_reservation(self):
        lease = self.reserve()
        self.write_journal()
        response = self.broker.confirm(self.peer, {
            'version': 1, 'kind': 'control', 'action': 'confirm', 'ownerUid': 0,
            'offer': self.offer, 'baseProcess': self.base, 'lease': lease,
        })
        self.assertEqual(response, {'version': 1, 'state': 'held', 'lease': lease})
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'held')

    def test_confirm_cannot_replace_an_expired_reservation(self):
        lease = self.reserve()
        self.clock[0] = 131
        with self.assertRaisesRegex(broker_module.AdmissionError, 'admission-mismatch'):
            self.broker.confirm(self.peer, {
                'version': 1, 'kind': 'control', 'action': 'confirm', 'ownerUid': 0,
                'offer': self.offer, 'baseProcess': self.base, 'lease': lease,
            })

    def test_expired_or_released_offer_can_retry_only_without_old_journal(self):
        lease = self.reserve()
        self.write_journal()
        self.broker._reconcile_locked()
        candidate_channel = FakeChannel(self.offer['release'], self.candidate)
        self.broker._channels[candidate_channel.key] = candidate_channel
        self.broker.release(self.peer, {
            'version': 1, 'kind': 'control', 'action': 'release', 'ownerUid': 0,
            'offer': self.offer, 'lease': lease,
            'activeRelease': self.offer['release'], 'process': self.candidate,
        })
        with self.assertRaisesRegex(broker_module.AdmissionError, 'lease-already-released'):
            self.broker.acquire(self.peer, self.acquire_request)
        self.journal.unlink()
        response = self.broker.acquire(self.peer, self.acquire_request)
        self.assertEqual(response['state'], 'reserved')

    def test_host_registration_requires_kernel_pid_and_uid_match(self):
        request = {
            'version': 1, 'kind': 'host', 'action': 'register',
            'release': self.offer['base'], 'process': self.base,
        }
        with self.assertRaisesRegex(broker_module.AdmissionError, 'host-peer-refused'):
            self.broker.register_host({'pid': 99, 'uid': 501, 'gid': 501}, request, object())
        with self.assertRaisesRegex(broker_module.AdmissionError, 'host-peer-refused'):
            self.broker.register_host({'pid': 42, 'uid': 500, 'gid': 500}, request, object())

    def test_release_requires_exact_active_identity_and_is_idempotent_after_reply_loss(self):
        lease = self.reserve()
        self.write_journal()
        self.broker._reconcile_locked()
        candidate_channel = FakeChannel(self.offer['release'], self.candidate)
        self.broker._channels[candidate_channel.key] = candidate_channel
        request = {
            'version': 1, 'kind': 'control', 'action': 'release', 'ownerUid': 0,
            'offer': self.offer, 'lease': lease,
            'activeRelease': self.offer['release'], 'process': self.candidate,
        }
        self.assertEqual(self.broker.release(self.peer, request)['state'], 'released')
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'released')
        self.assertEqual(self.broker.release(self.peer, request)['state'], 'released')

        wrong = dict(request, offer=dict(self.offer, sha256='d' * 64))
        with self.assertRaisesRegex(broker_module.AdmissionError, 'admission-mismatch'):
            self.broker.release(self.peer, wrong)
        wrong_process = dict(request, process=dict(self.candidate, invocation='d' * 32))
        with self.assertRaisesRegex(broker_module.AdmissionError, 'admission-mismatch'):
            self.broker.release(self.peer, wrong_process)

        restarted = broker_module.AdmissionBroker(
            self.state, self.journal, cloud_uid=501, now=lambda: self.clock[0],
            token_factory=lambda _size: 's' * 24)
        response = restarted.register_host(
            {'pid': 43, 'uid': 501, 'gid': 501}, {
                'version': 1, 'kind': 'host', 'action': 'register',
                'release': self.offer['release'], 'process': self.candidate,
            }, object())[1]
        self.assertEqual(response, {'version': 1, 'state': 'open'})

    def test_release_refuses_unregistered_candidate_without_changing_hold(self):
        lease = self.reserve()
        self.write_journal()
        self.broker._reconcile_locked()
        request = {
            'version': 1, 'kind': 'control', 'action': 'release', 'ownerUid': 0,
            'offer': self.offer, 'lease': lease,
            'activeRelease': self.offer['release'], 'process': self.candidate,
        }
        with self.assertRaisesRegex(broker_module.AdmissionError, 'active-host-unavailable'):
            self.broker.release(self.peer, request)
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'reserved')


class FrameTests(unittest.TestCase):
    """Cover exact frame limits and kernel credential decoding."""

    def test_frame_round_trip_and_bound(self):
        left, right = socket.socketpair()
        self.addCleanup(left.close)
        self.addCleanup(right.close)
        message = {'version': 1, 'kind': 'control', 'action': 'inspect'}
        left.sendall(broker_module.frame_bytes(message))
        self.assertEqual(broker_module.read_frame(right), message)
        with self.assertRaisesRegex(broker_module.AdmissionError, 'message-too-large'):
            broker_module.frame_bytes({'data': 'x' * broker_module.FRAME_MAX})

    def test_peer_credentials_decode_and_reject_invalid_values(self):
        connection = Mock()
        connection.getsockopt.return_value = struct.pack('=iII', 42, 501, 501)
        with patch.object(broker_module.socket, 'SO_PEERCRED', 17, create=True):
            self.assertEqual(broker_module.peer_credentials(connection), {'pid': 42, 'uid': 501, 'gid': 501})
            connection.getsockopt.return_value = struct.pack('=iII', 0, 501, 501)
            with self.assertRaisesRegex(broker_module.AdmissionError, 'invalid-peer-credentials'):
                broker_module.peer_credentials(connection)
            connection.getsockopt.return_value = b'bad'
            with self.assertRaisesRegex(broker_module.AdmissionError, 'peer-credentials-unavailable'):
                broker_module.peer_credentials(connection)


class UnitTests(unittest.TestCase):
    """Keep generated socket units root-protected and UID-bound."""

    def test_units_bind_root_control_and_cloud_group_host_socket(self):
        units = broker_module.admission_units(501, 502)
        self.assertEqual(set(units), {
            'yharness-cloud-admission-control.socket',
            'yharness-cloud-admission-host.socket',
            'yharness-cloud-admission.service',
        })
        control = units['yharness-cloud-admission-control.socket'].decode()
        host = units['yharness-cloud-admission-host.socket'].decode()
        worker = units['yharness-cloud-admission.service'].decode()
        self.assertIn('ListenStream=/run/yharness-cloud-admission.sock\n', control)
        self.assertIn('FileDescriptorName=control\nService=yharness-cloud-admission.service\n', control)
        self.assertIn('SocketUser=root\nSocketGroup=root\nSocketMode=0600\n', control)
        self.assertIn('Accept=no\n', control)
        self.assertIn('ListenStream=/run/yharness-cloud-admission-host.sock\n', host)
        self.assertIn('FileDescriptorName=host\nService=yharness-cloud-admission.service\n', host)
        self.assertIn('SocketUser=root\nSocketGroup=502\nSocketMode=0660\n', host)
        self.assertIn('Accept=no\n', host)
        self.assertIn('Environment=YH_CLOUD_UID=501\nEnvironment=YH_CLOUD_GID=502\n', worker)
        self.assertIn('User=root\n', worker)
        self.assertIn('ProtectSystem=strict\nProtectHome=read-only\n', worker)
        self.assertIn('Sockets=yharness-cloud-admission-control.socket yharness-cloud-admission-host.socket\n', worker)
        self.assertIn('ReadWritePaths=/var/lib/yharness-cloud-admission\n', worker)
        self.assertIn('StateDirectory=yharness-cloud-admission\nStateDirectoryMode=0700\n', worker)
        self.assertIn('ExecStart=/usr/bin/python3 -B -I /usr/local/lib/yharness-cloud/vps-admission-broker.py daemon\n', worker)

    def test_unit_uid_and_gid_inputs_are_strict(self):
        for uid, gid, error in ((0, 502, 'invalid-cloud-owner'), (501, 0, 'invalid-cloud-group'),
                                ('501x', 502, 'invalid-cloud-owner'), (501, '502x', 'invalid-cloud-group')):
            with self.subTest(uid=uid, gid=gid), self.assertRaisesRegex(
                    broker_module.AdmissionError, error):
                broker_module.admission_units(uid, gid)

    @unittest.skipUnless(sys.platform == 'linux' and shutil.which('systemd-analyze'), 'requires systemd')
    def test_generated_admission_units_parse_together(self):
        with TemporaryDirectory() as directory:
            config = []
            for name, content in broker_module.admission_units(501, 502).items():
                path = Path(directory) / name
                path.write_bytes(content)
                config.append(str(path))
            checked = subprocess.run(['systemd-analyze', 'verify', '--man=no', *config],
                                     capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_systemd_identity_rejects_a_different_invocation(self):
        process = {'uid': 501, 'pid': '42', 'invocation': 'a' * 32}
        systemd = Mock(stdout='Id=yharness-cloud.service\nActiveState=active\n'
                             'InvocationID=' + 'b' * 32 + '\nMainPID=42\n')
        with (patch.object(broker_module.pwd, 'getpwnam', return_value=Mock(pw_uid=501)),
              patch.object(broker_module.subprocess, 'run', return_value=systemd)):
            self.assertFalse(broker_module.systemd_host_identity('release-old', process))

    def test_broker_can_refuse_a_same_uid_process_before_channel_publication(self):
        broker = broker_module.AdmissionBroker(
            cloud_uid=501, host_identity_fn=lambda _release, _process: False)
        request = {
            'version': 1, 'kind': 'host', 'action': 'register',
            'release': 'release-old',
            'process': {'uid': 501, 'pid': '42', 'invocation': 'a' * 32},
        }
        with self.assertRaisesRegex(broker_module.AdmissionError, 'host-process-refused'):
            broker.register_host({'pid': 42, 'uid': 501, 'gid': 501}, request, object())

    def test_entry_point_selects_only_the_shared_daemon(self):
        with patch.object(broker_module, 'run_daemon') as daemon:
            with patch.object(broker_module.sys, 'argv', ['broker.py', 'daemon']):
                self.assertEqual(broker_module.main(), 0)
            for action in ('control-worker', 'host-worker', 'units'):
                with patch.object(broker_module.sys, 'argv', ['broker.py', action]):
                    self.assertEqual(broker_module.main(), 1)
            daemon.assert_called_once_with()


class HostChannelTests(unittest.TestCase):
    """Bound Host replies to commands that are currently pending."""

    def test_unsolicited_reply_is_not_retained(self):
        left, right = socket.socketpair()
        broker = Mock()
        channel = broker_module.HostChannel(
            broker, left, 'release-old',
            {'uid': 501, 'pid': '42', 'invocation': 'a' * 32}, 1)
        channel.start()
        reply = {
            'version': 1, 'kind': 'host-reply', 'action': 'quiesced',
            'requestId': 'r' * 16, 'lease': 'l' * 16,
            'process': {'uid': 501, 'pid': '42', 'invocation': 'a' * 32},
        }
        broker_module.send_frame(right, reply)
        time.sleep(0.02)
        self.assertEqual(channel._responses, {})
        with channel._condition:
            channel._pending.add(reply['requestId'])
        broker_module.send_frame(right, reply)
        for _ in range(50):
            with channel._condition:
                if reply['requestId'] in channel._responses:
                    break
            time.sleep(0.01)
        with channel._condition:
            self.assertEqual(channel._responses[reply['requestId']], reply)
            self.assertNotIn(reply['requestId'], channel._pending)
        channel.close()
        right.close()


class HostSocketTests(unittest.TestCase):
    """Exercise registration peer checks and a real framed quiesce exchange."""

    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.offer = {'base': 'release-old', 'release': 'release-new', 'sha256': 'c' * 64}
        self.process = {'uid': 501, 'pid': '42', 'invocation': 'a' * 32}
        self.peer = {'pid': 42, 'uid': 501, 'gid': 501}
        self.control_peer = {'pid': 10, 'uid': 0, 'gid': 0}
        self.broker = broker_module.AdmissionBroker(
            root / 'admission.json', root / 'activation.json', cloud_uid=501,
            peer_credentials_fn=lambda _connection: dict(self.peer),
            token_factory=lambda _size: 'l' * 24)

    def test_registration_rejects_peer_pid_mismatch_over_the_socket(self):
        server, client = socket.socketpair()
        thread = threading.Thread(target=self.broker.handle_host, args=(server,))
        thread.start()
        request = {
            'version': 1, 'kind': 'host', 'action': 'register',
            'release': self.offer['base'],
            'process': dict(self.process, pid='43'),
        }
        broker_module.send_frame(client, request)
        self.assertEqual(broker_module.read_frame(client), {
            'version': 1, 'state': 'error', 'code': 'host-peer-refused',
        })
        client.close()
        thread.join(1)
        self.assertFalse(thread.is_alive())

    def test_registration_and_quiesce_command_use_correlated_frames(self):
        server, client = socket.socketpair()
        thread = threading.Thread(target=self.broker.handle_host, args=(server,))
        thread.start()
        broker_module.send_frame(client, {
            'version': 1, 'kind': 'host', 'action': 'register',
            'release': self.offer['base'], 'process': self.process,
        })
        self.assertEqual(broker_module.read_frame(client), {'version': 1, 'state': 'open'})
        self.assertNotIn((self.offer['base'], broker_module.identity_key(self.process)), self.broker._channels)
        broker_module.send_frame(client, {
            'version': 1, 'kind': 'host-ready', 'state': 'open',
            'process': self.process,
        })
        self.assertEqual(broker_module.read_frame(client), {
            'version': 1, 'state': 'registered',
        })
        for _ in range(50):
            if (self.offer['base'], broker_module.identity_key(self.process)) in self.broker._channels:
                break
            time.sleep(0.01)
        self.assertIn((self.offer['base'], broker_module.identity_key(self.process)), self.broker._channels)

        request = {
            'version': 1, 'kind': 'control', 'action': 'acquire', 'ownerUid': 0,
            'offer': self.offer, 'baseProcess': self.process,
        }
        result = {}

        def acquire():
            result['response'] = self.broker.acquire(self.control_peer, request)

        acquire_thread = threading.Thread(target=acquire)
        acquire_thread.start()
        command = broker_module.read_frame(client)
        self.assertEqual(command['action'], 'quiesce')
        broker_module.send_frame(client, {
            'version': 1, 'kind': 'host-reply', 'action': 'quiesced',
            'requestId': command['requestId'], 'lease': command['lease'],
            'process': self.process,
        })
        acquire_thread.join(1)
        self.assertFalse(acquire_thread.is_alive())
        self.assertEqual(result['response']['state'], 'reserved')
        client.close()
        thread.join(1)
        self.assertFalse(thread.is_alive())

    def test_hold_registration_publishes_only_after_matching_ready_ack(self):
        self.broker._write_state({
            'version': 1, 'phase': 'held', 'ownerUid': 0, 'offer': self.offer,
            'lease': 'l' * 24, 'baseProcess': self.process, 'expiresAt': None,
            'activeRelease': None, 'activeProcess': None,
        })
        server, client = socket.socketpair()
        thread = threading.Thread(target=self.broker.handle_host, args=(server,))
        thread.start()
        broker_module.send_frame(client, {
            'version': 1, 'kind': 'host', 'action': 'register',
            'release': self.offer['release'], 'process': self.process,
        })
        self.assertEqual(broker_module.read_frame(client), {
            'version': 1, 'state': 'hold', 'lease': 'l' * 24, 'offer': self.offer,
        })
        key = (self.offer['release'], broker_module.identity_key(self.process))
        self.assertNotIn(key, self.broker._channels)
        broker_module.send_frame(client, {
            'version': 1, 'kind': 'host-ready', 'state': 'hold',
            'lease': 'l' * 24, 'process': self.process,
        })
        self.assertEqual(broker_module.read_frame(client), {
            'version': 1, 'state': 'registered',
        })
        for _ in range(50):
            if key in self.broker._channels:
                break
            time.sleep(0.01)
        self.assertIn(key, self.broker._channels)
        client.close()
        thread.join(1)
        self.assertFalse(thread.is_alive())


class CloudDaemonIntegrationTests(unittest.TestCase):
    """Exercise one broker process serving control and Host sockets together."""

    def connect(self, path):
        deadline = time.monotonic() + 3
        while True:
            connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                connection.connect(str(path))
                connection.settimeout(5)
                return connection
            except OSError:
                connection.close()
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)

    @staticmethod
    def high_fd(fd):
        result = os.dup(fd)
        while result in (3, 4):
            os.close(result)
            result = os.dup(fd)
        return result

    def test_register_acquire_and_open_share_one_broker_process(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            control_path = root / 'control.sock'
            host_path = root / 'host.sock'
            control_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            host_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            control_listener.bind(str(control_path))
            host_listener.bind(str(host_path))
            control_listener.listen(8)
            host_listener.listen(8)
            control_fd = self.high_fd(control_listener.fileno())
            host_fd = self.high_fd(host_listener.fileno())
            script = str(Path(__file__).with_name('vps-admission-broker.py').resolve())
            uid = os.getuid()
            child = (
                "import os,runpy;"
                "os.environ['LISTEN_PID']=str(os.getpid());"
                f"m=runpy.run_path({script!r});"
                f"m['run_daemon'](cloud_uid={uid},control_uid={uid},"
                f"state_path={str(root / 'state.json')!r},"
                f"journal_path={str(root / 'journal.json')!r},"
                f"host_identity_fn=lambda *_args: True,"
                f"peer_credentials_fn=lambda _connection: {{'pid': {os.getpid()}, 'uid': {uid}, 'gid': {uid}}},"
                "require_root=False)"
            )

            def prepare_fds():
                os.dup2(host_fd, 3)
                os.dup2(control_fd, 4)
                os.close(control_fd)
                os.close(host_fd)

            process = subprocess.Popen(
                [sys.executable, '-I', '-c', child],
                env={'LISTEN_FDS': '2', 'LISTEN_FDNAMES': 'host:control', 'PYTHONUNBUFFERED': '1'},
                pass_fds=(control_fd, host_fd, 3, 4), preexec_fn=prepare_fds,
                stderr=subprocess.PIPE,
            )
            control_listener.close()
            host_listener.close()
            os.close(control_fd)
            os.close(host_fd)
            base_host = candidate_host = control = None
            try:
                offer = {'base': 'release-old', 'release': 'release-new', 'sha256': 'c' * 64}
                pid = str(os.getpid())
                base_process = {'uid': uid, 'pid': pid, 'invocation': 'a' * 32}
                candidate_process = {'uid': uid, 'pid': pid, 'invocation': 'b' * 32}
                base_host = self.connect(host_path)
                broker_module.send_frame(base_host, {
                    'version': 1, 'kind': 'host', 'action': 'register',
                    'release': offer['base'], 'process': base_process,
                })
                self.assertEqual(broker_module.read_frame(base_host), {'version': 1, 'state': 'open'})
                broker_module.send_frame(base_host, {
                    'version': 1, 'kind': 'host-ready', 'state': 'open',
                    'process': base_process,
                })
                self.assertEqual(broker_module.read_frame(base_host), {
                    'version': 1, 'state': 'registered',
                })

                control = self.connect(control_path)
                broker_module.send_frame(control, {
                    'version': 1, 'kind': 'control', 'action': 'acquire', 'ownerUid': uid,
                    'offer': offer, 'baseProcess': base_process,
                })
                command = broker_module.read_frame(base_host)
                self.assertEqual(command['action'], 'quiesce')
                broker_module.send_frame(base_host, {
                    'version': 1, 'kind': 'host-reply', 'action': 'quiesced',
                    'requestId': command['requestId'], 'lease': command['lease'],
                    'process': base_process,
                })
                reservation = broker_module.read_frame(control)
                self.assertEqual(reservation['state'], 'reserved')
                control.close()
                control = self.connect(control_path)

                candidate_host = self.connect(host_path)
                broker_module.send_frame(candidate_host, {
                    'version': 1, 'kind': 'host', 'action': 'register',
                    'release': offer['release'], 'process': candidate_process,
                })
                hold = broker_module.read_frame(candidate_host)
                self.assertEqual(hold, {
                    'version': 1, 'state': 'hold', 'lease': reservation['lease'], 'offer': offer,
                })
                broker_module.send_frame(candidate_host, {
                    'version': 1, 'kind': 'host-ready', 'state': 'hold',
                    'lease': reservation['lease'], 'process': candidate_process,
                })
                self.assertEqual(broker_module.read_frame(candidate_host), {
                    'version': 1, 'state': 'registered',
                })

                broker_module.send_frame(control, {
                    'version': 1, 'kind': 'control', 'action': 'release', 'ownerUid': uid,
                    'offer': offer, 'lease': reservation['lease'],
                    'activeRelease': offer['release'], 'process': candidate_process,
                })
                command = broker_module.read_frame(candidate_host)
                self.assertEqual(command['action'], 'open')
                broker_module.send_frame(candidate_host, {
                    'version': 1, 'kind': 'host-reply', 'action': 'opened',
                    'requestId': command['requestId'], 'lease': reservation['lease'],
                    'process': candidate_process,
                })
                self.assertEqual(broker_module.read_frame(control), {
                    'version': 1, 'state': 'released',
                })
            finally:
                for connection in (base_host, candidate_host, control):
                    if connection is not None:
                        connection.close()
                if process.poll() is None:
                    process.send_signal(signal.SIGTERM)
                process.wait(timeout=3)
                diagnostics = process.stderr.read().decode() if process.stderr is not None else ''
                if process.stderr is not None:
                    process.stderr.close()
                if process.returncode != -signal.SIGTERM and diagnostics:
                    print(diagnostics, end='')


if __name__ == '__main__':
    unittest.main()
