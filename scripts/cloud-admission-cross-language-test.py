#!/usr/bin/python3 -I
"""Exercise the Python broker with the real TypeScript Cloud Host client."""

import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
from tempfile import TemporaryDirectory
import threading
import time
import unittest


ROOT = Path(__file__).resolve().parent.parent
BROKER_PATH = ROOT / 'scripts/vps-admission-broker.py'
NODE_HOST_PATH = ROOT / 'scripts/cloud-admission-node-host.ts'
BROKER_SPEC = importlib.util.spec_from_file_location('vps_admission_broker_fixture', BROKER_PATH)
assert BROKER_SPEC is not None and BROKER_SPEC.loader is not None
broker = importlib.util.module_from_spec(BROKER_SPEC)
BROKER_SPEC.loader.exec_module(broker)


def connect(path):
    """Connect to one temporary Unix listener."""
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.settimeout(5)
    connection.connect(str(path))
    return connection


def control_request(path, request):
    """Send one control request and return its bounded response."""
    connection = connect(path)
    try:
        broker.send_frame(connection, request)
        return broker.read_frame(connection)
    finally:
        connection.close()


def wait_for_events(path, expected):
    """Wait for the Node fixture to record a protocol milestone."""
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        actual = path.read_text(encoding='utf-8').splitlines() if path.exists() else []
        if actual[-len(expected):] == expected:
            return
        time.sleep(0.01)
    actual = path.read_text(encoding='utf-8').splitlines() if path.exists() else []
    raise AssertionError(f'Node Cloud Host did not reach {expected!r}: {actual!r}')


class CloudAdmissionCrossLanguageTest(unittest.TestCase):
    """Keep the Python broker and TypeScript Host framing in one runnable test."""

    @unittest.skipIf(os.getuid() == 0, 'requires a non-root Node Host')
    def test_register_quiesce_confirm_open_over_real_unix_sockets(self):
        with TemporaryDirectory(prefix='yh-admission-x-') as directory:
            root = Path(directory)
            control_path = root / 'control.sock'
            host_path = root / 'host.sock'
            state_path = root / 'state.json'
            journal_path = root / 'journal.json'
            events_path = root / 'events.log'
            uid = os.getuid()
            invocation = 'a' * 32
            offer = {'base': 'release-old', 'release': 'release-new', 'sha256': 'c' * 64}

            control_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            host_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            control_listener.bind(str(control_path))
            host_listener.bind(str(host_path))
            control_listener.listen(4)
            host_listener.listen(2)
            node = None
            server = None
            server_thread = None
            try:
                def fixture_peer_credentials(connection):
                    local = connection.getsockname()
                    if isinstance(local, bytes):
                        local = os.fsdecode(local)
                    if local == str(host_path):
                        if node is None:
                            raise AssertionError('Node fixture has not started')
                        return {'pid': node.pid, 'uid': uid, 'gid': uid}
                    return {'pid': os.getpid(), 'uid': uid, 'gid': uid}

                peer_credentials = (broker.peer_credentials
                                    if getattr(socket, 'SO_PEERCRED', None) is not None
                                    else fixture_peer_credentials)

                admission = broker.AdmissionBroker(
                    state_path=state_path,
                    journal_path=journal_path,
                    cloud_uid=uid,
                    control_uid=uid,
                    peer_credentials_fn=peer_credentials,
                    host_identity_fn=lambda *_args: True,
                )
                server = broker.AdmissionServer(admission, {
                    'control': control_listener,
                    'host': host_listener,
                })
                server_thread = threading.Thread(target=server.serve_forever, daemon=True)
                server_thread.start()

                environment = {
                    'PATH': os.environ.get('PATH', os.defpath),
                    'HOME': str(root),
                    'YH_CLOUD_ADMISSION_TEST_SOCKET': str(host_path),
                    'YH_CLOUD_ADMISSION_TEST_EVENTS': str(events_path),
                    'YH_CLOUD_ADMISSION_TEST_RELEASE': offer['base'],
                    'YH_CLOUD_ADMISSION_TEST_INVOCATION': invocation,
                    'YH_CLOUD_ADMISSION_TEST_UID': str(uid),
                }
                node = subprocess.Popen(
                    ['node', '--import', 'tsx/esm', str(NODE_HOST_PATH)],
                    cwd=ROOT,
                    env=environment,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                base_process = {'uid': uid, 'pid': str(node.pid), 'invocation': invocation}
                wait_for_events(events_path, ['registered'])

                acquire = control_request(control_path, {
                    'version': 1, 'kind': 'control', 'action': 'acquire', 'ownerUid': uid,
                    'offer': offer, 'baseProcess': base_process,
                })
                self.assertEqual(acquire['state'], 'reserved')
                lease = acquire['lease']

                journal_path.write_text(json.dumps({
                    'version': 2, 'state': 'prepared', 'action': 'activate',
                    **offer, 'workLease': lease,
                }), encoding='utf-8')
                journal_path.chmod(0o600)
                with journal_path.open('rb') as journal:
                    os.fsync(journal.fileno())

                confirmed = control_request(control_path, {
                    'version': 1, 'kind': 'control', 'action': 'confirm', 'ownerUid': uid,
                    'offer': offer, 'baseProcess': base_process, 'lease': lease,
                })
                self.assertEqual(confirmed, {'version': 1, 'state': 'held', 'lease': lease})

                released = control_request(control_path, {
                    'version': 1, 'kind': 'control', 'action': 'release', 'ownerUid': uid,
                    'offer': offer, 'lease': lease, 'activeRelease': offer['base'],
                    'process': base_process,
                })
                self.assertEqual(released, {'version': 1, 'state': 'released'})
                wait_for_events(events_path, ['registered', 'held', 'opened', 'released'])
                state = json.loads(state_path.read_text(encoding='utf-8'))
                self.assertEqual(state['phase'], 'released')
            finally:
                if node is not None and node.poll() is None:
                    node.send_signal(signal.SIGTERM)
                    try:
                        node.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        node.kill()
                        node.wait(timeout=5)
                if server is not None:
                    server.stop()
                if server_thread is not None:
                    server_thread.join(timeout=5)
                for listener in (control_listener, host_listener):
                    try:
                        listener.close()
                    except OSError:
                        pass
                if node is not None:
                    stdout, stderr = node.communicate(timeout=1)
                    if node.returncode != 0:
                        self.fail(f'Node fixture failed ({node.returncode}): {stderr or stdout}')


if __name__ == '__main__':
    unittest.main()
