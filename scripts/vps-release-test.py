"""Exercise the desktop release protocol against a temporary deployment layout."""

from contextlib import ExitStack
import base64
import hashlib
import http.client
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import signal
import socket
import tarfile
from tempfile import TemporaryDirectory
import threading
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
import unittest
from unittest.mock import Mock, call, patch


spec = importlib.util.spec_from_file_location('vps_release', Path(__file__).with_name('vps-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class AuthenticatedHealthTests(unittest.TestCase):
    def setUp(self):
        self.launch_path = '/?token=' + 't' * 43
        self.cookie = 'dsh-auth-' + 'n' * 43 + '=v1.body.signature'

    def response(self, status, *, cookie=None, location='./', body=None):
        result = Mock(status=status)
        result.getheader.side_effect = {'Set-Cookie': cookie, 'Location': location}.get
        result.read.return_value = b'' if body is None else json.dumps(body).encode()
        return result

    def test_listener_without_sign_in_does_not_count_as_healthy(self):
        with patch.object(release.http.client, 'HTTPConnection') as connection:
            connection.return_value.getresponse.return_value = self.response(401)
            self.assertFalse(release.authenticated_workspace_healthy(self.launch_path, 2))
            connection.return_value.request.assert_called_once_with('GET', self.launch_path)

    def test_rejects_malformed_login_cookie_and_foreign_redirect(self):
        for cookie, destination in [('dsh-auth-short=v1.body.signature', './'), (self.cookie, 'https://example.invalid/')]:
            with self.subTest(cookie=cookie, destination=destination), patch.object(release.http.client, 'HTTPConnection') as connect:
                connect.return_value.getresponse.return_value = self.response(303, cookie=cookie, location=destination)
                self.assertFalse(release.authenticated_workspace_healthy(self.launch_path, 2))
                connect.assert_called_once()

    def test_requires_an_authenticated_session_list_response(self):
        expected = {'result': {'ok': True, 'value': {'items': []}}}
        outcomes = ((404, expected, False), (200, {'result': {'ok': False}}, False),
                    (200, {'result': {'ok': True, 'value': {}}}, False), (200, expected, True))
        for status, body, healthy in outcomes:
            with self.subTest(status=status, body=body), patch.object(release.http.client, 'HTTPConnection') as connect:
                login, rpc = Mock(), Mock()
                login.getresponse.return_value = self.response(303, cookie=self.cookie + '; Path=/; HttpOnly')
                rpc.getresponse.return_value = self.response(status, body=body)
                connect.side_effect = [login, rpc]
                self.assertEqual(release.authenticated_workspace_healthy(self.launch_path, 2), healthy)
                self.assertEqual(connect.call_args_list, [call('127.0.0.1', 3080, timeout=2)] * 2)
                login.request.assert_called_once_with('GET', self.launch_path)
                method, path = rpc.request.call_args.args
                self.assertEqual((method, path), ('POST', '/api/session/list'))
                self.assertEqual(rpc.request.call_args.kwargs['headers']['Cookie'], self.cookie)
                self.assertEqual(json.loads(rpc.request.call_args.kwargs['body'])['payload'], {'args': {'_request': {}}})
                login.close.assert_called_once()
                rpc.close.assert_called_once()

    def test_rejects_invalid_or_oversized_list_before_promotion(self):
        for raw in (b'not json', b'x' * 81):
            with self.subTest(raw=raw), patch.object(release.http.client, 'HTTPConnection') as connect:
                login, rpc = Mock(), Mock()
                login.getresponse.return_value = self.response(303, cookie=self.cookie)
                response = self.response(200)
                response.read.return_value = raw
                rpc.getresponse.return_value = response
                connect.side_effect = [login, rpc]
                with patch.object(release, 'MAX_HEALTH_RESPONSE', 80):
                    self.assertFalse(release.authenticated_workspace_healthy(self.launch_path, 2))
                response.read.assert_called_once_with(81)

    def test_health_fences_response_to_the_selected_process(self):
        release_dir = Path('/opt/yharness-cloud/release-fixture')
        first = (500, '483', 'a' * 32)
        replacement = (500, '491', 'b' * 32)
        with (patch.object(release, 'cloud_process_identity', side_effect=[first, replacement, replacement, replacement]) as identity,
              patch.object(release, 'private_launch_path', return_value=self.launch_path) as link,
              patch.object(release, 'authenticated_workspace_healthy', return_value=True) as healthy,
              patch.object(release.time, 'sleep') as sleep):
            release.wait_until_healthy(release_dir)
        self.assertEqual([item.args[0] for item in identity.call_args_list], [release_dir] * 4)
        self.assertEqual([item.args[0] for item in link.call_args_list], [first, replacement])
        self.assertEqual(healthy.call_count, 2)
        sleep.assert_called_once()

    def test_activation_signal_exits_the_authenticated_health_retry(self):
        def interrupt(*_args):
            signal.raise_signal(signal.SIGHUP)

        with (release.ActivationSignalGuard(),
              patch.object(release, 'cloud_process_identity', side_effect=interrupt),
              patch.object(release.time, 'sleep') as sleep):
            with self.assertRaises(release.ActivationInterrupted):
                release.wait_until_healthy(Path('/opt/yharness-cloud/release-fixture'), 0.05)
        sleep.assert_not_called()

    def test_quiescent_unit_state_requires_a_coherent_systemd_observation(self):
        cases = (
            (b'Id=yharness-cloud.service\nActiveState=inactive\nSubState=dead\nMainPID=0\nJob=0\n', True),
            (b'Id=yharness-cloud.service\nActiveState=failed\nSubState=failed\nMainPID=0\nJob=0\n', True),
            (b'Id=yharness-cloud.service\nActiveState=inactive\nSubState=dead\nMainPID=0\nJob=\n', True),
            (b'Id=foreign.service\nActiveState=inactive\nSubState=dead\nMainPID=0\nJob=0\n', False),
            (b'Id=yharness-cloud.service\nActiveState=active\nSubState=running\nMainPID=12\nJob=0\n', False),
            (b'Id=yharness-cloud.service\nActiveState=inactive\nSubState=dead\nMainPID=0\nJob=7\n', False),
            (b'Id=yharness-cloud.service\nActiveState=deactivating\nSubState=stop\nMainPID=12\nJob=7\n', False),
            (b'Id=yharness-cloud.service\nActiveState=inactive\nSubState=dead\nMainPID=0\n', False),
        )
        for raw, expected in cases:
            with self.subTest(raw=raw), patch.object(release, 'systemd_control', return_value=raw):
                self.assertEqual(release.cloud_unit_quiescent(5), expected)

    def test_reads_only_the_running_invocations_loopback_launch_link(self):
        token = 't' * 43
        invocation = (500, '483', 'a' * 32)
        stdout = '\n'.join([f'yharness web: http://127.0.0.1:3080/?token={token}',
                            f'yharness web: http://127.0.0.1:3081/?token={"w" * 43}',
                            f'yharness web: http://192.0.2.8:3080/?token={"w" * 43}'])
        with patch.object(release.subprocess, 'run', return_value=Mock(stdout=stdout)) as run:
            self.assertEqual(release.private_launch_path(invocation, 2), self.launch_path)
        arguments = run.call_args.args[0]
        self.assertIn('--lines=1', arguments)
        self.assertIn('--grep=' + release.LAUNCH_PATH.pattern, arguments)
        self.assertIn('_SYSTEMD_USER_UNIT=yharness-cloud.service', arguments)
        self.assertIn('_SYSTEMD_INVOCATION_ID=' + invocation[2], arguments)
        self.assertIn('_PID=483', arguments)
        self.assertIn('_UID=500', arguments)
        self.assertEqual(run.call_args.kwargs['timeout'], 2)

    def test_health_does_not_accept_success_after_the_deadline(self):
        release_dir = Path('/opt/yharness-cloud/release-fixture')
        identity = (500, '483', 'a' * 32)
        with (patch.object(release, 'cloud_process_identity', return_value=identity) as process,
              patch.object(release, 'private_launch_path', return_value=self.launch_path),
              patch.object(release, 'authenticated_workspace_healthy', return_value=True),
              patch.object(release.time, 'monotonic', side_effect=[0, 0, 0, 0, 0, 36, 36])):
            with self.assertRaisesRegex(TimeoutError, 'ready to sign in'):
                release.wait_until_healthy(release_dir, 35)
        process.assert_called_once()


class EntryPointTests(unittest.TestCase):
    """Keep the owner-invoked helper bound to the framed admission controller."""

    def test_desktop_entry_point_installs_socket_quiescence_controller(self):
        deployment = Mock()
        deployment.dispatch.return_value = {'state': 'active'}
        with (patch.object(release.os, 'geteuid', return_value=0),
              patch.object(release.sys, 'argv', ['vps-release.py', 'desktop-client']),
              patch.object(release, 'read_request', return_value={'action': 'inspect'}),
              patch.object(release, 'Deployment', return_value=deployment) as constructor,
              patch('sys.stdout', new_callable=io.StringIO)):
            self.assertEqual(release.main(), 0)
        self.assertIsInstance(constructor.call_args.kwargs['quiescence'],
                              release.UnixSocketQuiescenceController)


class SocketQuiescenceFixture(release.UnixSocketQuiescenceController):
    """Use a local socket pair to model the root-owned admission worker."""

    def __init__(self, response):
        super().__init__(path='fixture', timeout=1)
        self.response = response
        self.requests = []
        self.threads = []

    def _open_connection(self):
        server, client = socket.socketpair()

        def serve():
            with server:
                header = server.recv(4)
                size = int.from_bytes(header, 'big')
                self.requests.append(json.loads(server.recv(size)))
                payload = json.dumps({
                    'version': release.QUIESCENCE_PROTOCOL_VERSION,
                    **self.response,
                }).encode('utf-8')
                server.sendall(len(payload).to_bytes(4, 'big') + payload)

        thread = threading.Thread(target=serve)
        thread.start()
        self.threads.append(thread)
        return client


class QuiescenceControllerTests(unittest.TestCase):
    """Exercise the bounded owner/offer/process socket handshake."""

    def setUp(self):
        self.offer = {'base': 'release-old', 'release': 'release-new', 'sha256': 'a' * 64}
        self.process = (500, '4242', 'b' * 32)

    def test_socket_handshake_binds_owner_offer_and_process_on_release(self):
        controller = SocketQuiescenceFixture({'state': 'reserved', 'lease': 'l' * 16})
        lease = controller.acquire(0, self.offer, self.process)
        self.assertIsInstance(lease, release.QuiescenceLease)
        self.assertEqual(controller.requests, [{
            'version': release.QUIESCENCE_PROTOCOL_VERSION, 'kind': 'control',
            'action': 'acquire', 'ownerUid': 0, 'offer': self.offer,
            'baseProcess': {'uid': 500, 'pid': '4242', 'invocation': 'b' * 32},
        }])

        controller.response = {'state': 'held', 'lease': lease.token}
        controller.confirm(0, self.offer, lease.token, self.process)
        self.assertEqual(controller.requests[1], {
            'version': release.QUIESCENCE_PROTOCOL_VERSION, 'kind': 'control',
            'action': 'confirm', 'ownerUid': 0, 'offer': self.offer, 'lease': lease.token,
            'baseProcess': {'uid': 500, 'pid': '4242', 'invocation': 'b' * 32},
        })

        controller.response = {'state': 'released'}
        lease.release(Path(self.offer['release']), self.process)
        self.assertEqual(controller.requests[2], {
            'version': release.QUIESCENCE_PROTOCOL_VERSION, 'kind': 'control',
            'action': 'release', 'ownerUid': 0, 'offer': self.offer,
            'lease': 'l' * 16, 'activeRelease': self.offer['release'],
            'process': {'uid': 500, 'pid': '4242', 'invocation': 'b' * 32},
        })
        for thread in controller.threads:
            thread.join(1)
            self.assertFalse(thread.is_alive())

    def test_socket_refusal_never_returns_a_lease(self):
        controller = SocketQuiescenceFixture({'state': 'busy'})
        with self.assertRaisesRegex(ValueError, 'refused activation'):
            controller.acquire(0, self.offer, self.process)
        self.assertEqual(controller.requests[0]['baseProcess'], {
            'uid': 500, 'pid': '4242', 'invocation': 'b' * 32,
        })
        for thread in controller.threads:
            thread.join(1)
            self.assertFalse(thread.is_alive())

    def test_socket_rejects_an_unbound_process_identity_before_connecting(self):
        controller = SocketQuiescenceFixture({'state': 'reserved', 'lease': 'l' * 16})
        with self.assertRaisesRegex(ValueError, 'process identity is invalid'):
            controller.acquire(0, self.offer, (500, '0', 'b' * 32))
        self.assertEqual(controller.requests, [])


class DeploymentTests(unittest.TestCase):
    class QuiescenceController:
        """Provide the bounded injected controller used by deployment tests."""

        def __init__(self):
            self.acquired = []
            self.released = []
            self.released_tokens = []
            self.busy = False
            self.confirm_error = False
            self.release_error = False
            self.token = 'l' * 16

        def acquire(self, owner, offer, process):
            if self.busy:
                raise ValueError('Cloud work-admission control is busy')
            self.acquired.append((owner, dict(offer), process))
            return release.QuiescenceLease(self.release, owner, offer, self.token)

        def confirm(self, owner, offer, token, process):
            if self.confirm_error or token != self.token or (owner, offer, process) not in self.acquired:
                raise ValueError('Cloud work-admission control lost its hold')

        def release(self, owner, offer, token, active, process):
            if self.release_error:
                raise OSError('fixture release reply lost')
            self.released.append((owner, offer, active, process))
            self.released_tokens.append(token)

    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.base = 'release-previous'
        self.candidate = 'release-code-map'
        self.artifact = b'export const test = true\n'
        self.bundle = io.BytesIO()
        with tarfile.open(fileobj=self.bundle, mode='w:gz') as archive:
            item = tarfile.TarInfo('apps/cli/lib/bin.js')
            item.size = len(self.artifact)
            archive.addfile(item, io.BytesIO(self.artifact))
        self.digest = hashlib.sha256(self.bundle.getvalue()).hexdigest()
        self.dropin = self.root / 'service.conf'
        self.old = b'[Service]\nExecStart=\nExecStart=/opt/bin/node ' + self.entry(self.base) + b' web\n'
        self.dropin.write_bytes(self.old)
        self.pointer = self.root / release.PENDING
        self.pointer.write_text(json.dumps({'base': self.base, 'release': self.candidate, 'sha256': self.digest}))
        self.pointer.chmod(0o600)
        for name in (self.base, self.candidate):
            path = self.root / name / 'apps/cli/lib/bin.js'
            path.parent.mkdir(parents=True)
            path.write_bytes(self.artifact)
        (self.root / self.candidate / release.MANIFEST).write_bytes(self.pointer.read_bytes())
        (self.root / self.candidate / '.desktop-release.tar.gz').write_bytes(self.bundle.getvalue())
        self.active_path = self.root / self.base
        self.quiescence = DeploymentTests.QuiescenceController()
        self.deploy = release.Deployment(
            self.root, self.dropin, self.root.stat().st_uid, self.control, self.healthy,
            getattr(self, 'process_identity', None), quiescence=self.quiescence)
        self.calls = []
        self.fail_candidate = False

    def process_identity(self, path, _timeout):
        """Return a deterministic process identity for the fixture's active release."""
        return (self.root.stat().st_uid, '4242', 'a' * 32) if path == self.active_path else None

    def entry(self, name):
        return str(self.root / name / 'apps/cli/lib/bin.js').encode()

    def control(self, *args):
        self.calls.append(args)
        if args[0] == 'cat':
            return self.dropin.read_bytes()
        if args[0] == 'show':
            return str(self.dropin).encode() if '--property=DropInPaths' in args else self.dropin.read_bytes()
        if args[0] == 'restart':
            self.active_path = (self.root / self.candidate
                                if self.entry(self.candidate) in self.dropin.read_bytes()
                                else self.root / self.base)
        return b''

    def healthy(self, path, _timeout):
        if path.name == self.candidate and self.fail_candidate:
            raise TimeoutError('fixture failed health checks')

    def install_bundle(self, entries=None, *, removed=None, removed_payload=None, removed_type=None,
                       duplicate_removed=False):
        """Replace the candidate archive and bind its digest into both records."""
        if entries is None:
            entries = [('apps/cli/lib/bin.js', self.artifact)]
        if removed is not None and removed_payload is not None:
            raise AssertionError('choose removed paths or a raw deletion payload')
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode='w:gz') as archive:
            for name, content in entries:
                item = tarfile.TarInfo(name)
                item.size = len(content)
                archive.addfile(item, io.BytesIO(content))
            if removed is not None or removed_payload is not None or removed_type is not None:
                item = tarfile.TarInfo(release.REMOVAL_MANIFEST)
                if removed_type is None:
                    content = (json.dumps(removed).encode('utf-8')
                               if removed_payload is None else removed_payload)
                    item.size = len(content)
                    archive.addfile(item, io.BytesIO(content))
                    if duplicate_removed:
                        archive.addfile(item, io.BytesIO(content))
                else:
                    item.type = removed_type
                    item.linkname = 'target'
                    archive.addfile(item)
        data = bundle.getvalue()
        self.digest = hashlib.sha256(data).hexdigest()
        record = {'base': self.base, 'release': self.candidate, 'sha256': self.digest}
        self.pointer.write_text(json.dumps(record))
        for name, content in entries:
            target = self.root / self.candidate / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        (self.root / self.candidate / release.MANIFEST).write_bytes(self.pointer.read_bytes())
        (self.root / self.candidate / release.ARCHIVE).write_bytes(data)

    def activation_record(self, state='prepared', action='activate'):
        """Publish the durable state left by a process that stopped mid-activation."""
        old = self.old
        new = old.replace(self.entry(self.base), self.entry(self.candidate))
        record = {
            'version': 1,
            'state': state,
            'action': action,
            'base': self.base,
            'release': self.candidate,
            'sha256': self.digest,
            'oldDropin': base64.b64encode(old).decode('ascii'),
            'oldDigest': hashlib.sha256(old).hexdigest(),
            'newDigest': hashlib.sha256(new).hexdigest(),
        }
        self.deploy.write_activation_record(record)
        return record, new

    def consume_with_activation_record(self, state='prepared', action='activate'):
        """Simulate process loss after the journal and approval move are durable."""
        record, new = self.activation_record(state, action)
        os.replace(self.pointer, self.root / self.candidate / '.desktop-release-approved.json')
        return record, new

    def test_ready_only_for_root_owned_regular_pointer(self):
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'}), {
            'state': 'ready', 'release': self.candidate, 'sha256': self.digest,
        })
        pointer = self.pointer.with_name('replacement')
        self.pointer.rename(pointer)
        self.pointer.symlink_to(pointer)
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

    def test_only_exact_candidate_can_be_activated(self):
        for changed in ({'release': 'release-other'}, {'sha256': 'a' * 64}):
            with self.assertRaises(ValueError):
                self.deploy.dispatch({'action': 'activate', 'release': self.candidate, 'sha256': self.digest, **changed})
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_inspect_stage_projects_only_trusted_retry_status(self):
        inspect = {'action': 'inspect-stage'}
        status = self.root / '.desktop-release-staging-status.json'
        empty = {'state': 'empty'}
        self.assertEqual(self.deploy.dispatch(inspect), empty)
        waiting = {'state': 'waiting', 'reason': 'github-rate-limit', 'retryAt': 2_000_000_000}
        record = {'version': 1, **waiting}
        status.write_text(json.dumps(record))
        self.assertEqual(self.deploy.dispatch(inspect), waiting)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'})['state'], 'ready')
        for changes in ({'version': True}, {'retryAt': True}, {'retryAt': 0},
                        {'retryAt': 10**100}, {'reason': 'other'}, {'detail': 'not public'}):
            status.write_text(json.dumps(record | changes))
            self.assertEqual(self.deploy.dispatch(inspect), empty)
        status.write_text(json.dumps(record))
        status.chmod(0o666)
        self.assertEqual(self.deploy.dispatch(inspect), empty)
        status.chmod(0o600)
        target = status.rename(self.root / 'status-target')
        status.symlink_to(target)
        self.assertEqual(self.deploy.dispatch(inspect), empty)

    def test_inspect_stage_projects_only_trusted_deployment_rejection(self):
        inspect = {'action': 'inspect-stage'}
        status = self.root / '.desktop-release-staging-status.json'
        empty = {'state': 'empty'}
        rejected = {'state': 'rejected', 'reason': 'deployment-owned-package'}
        record = {'version': 1, **rejected}
        status.write_text(json.dumps(record))
        self.assertEqual(self.deploy.dispatch(inspect), rejected)
        for changes in ({'version': True}, {'reason': 'other'}, {'detail': 'not public'},
                        {'retryAt': 2_000_000_000}):
            status.write_text(json.dumps(record | changes))
            self.assertEqual(self.deploy.dispatch(inspect), empty)
        status.write_text(json.dumps(record))
        status.chmod(0o666)
        self.assertEqual(self.deploy.dispatch(inspect), empty)

    def test_staging_status_does_not_make_an_offer_eligible_for_automatic_activation(self):
        status = self.root / '.desktop-release-staging-status.json'
        status.write_text(json.dumps({'version': 1, 'state': 'waiting', 'reason': 'github-rate-limit',
                                      'retryAt': 2_000_000_000}))
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest})
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_successful_activation_records_its_own_duration(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with patch.object(release.time, 'monotonic', side_effect=[5.0, 6.25]):
            self.assertEqual(self.deploy.dispatch(action)['state'], 'active')
        timing = self.root / self.candidate / '.desktop-release-activation-timing.json'
        self.assertEqual(json.loads(timing.read_text()), {'version': 1, 'durationMs': 1250})

    def test_unwritable_timing_does_not_report_a_failed_activation(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        timing = self.root / self.candidate / '.desktop-release-activation-timing.json'
        timing.mkdir()
        with patch.object(release.sys, 'stderr', io.StringIO()) as stderr:
            self.assertEqual(self.deploy.dispatch(action)['state'], 'active')
        self.assertIn('could not record its timing', stderr.getvalue())
        self.assertIn(self.entry(self.candidate), self.dropin.read_bytes())
        self.assertEqual(list(timing.parent.glob('.yh-timing-*')), [])

    def test_bytes_changed_after_staging_are_rejected(self):
        (self.root / self.candidate / 'apps/cli/lib/bin.js').write_text('changed')
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'activate', 'release': self.candidate, 'sha256': self.digest})
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_legacy_two_argument_artifact_verifier_accepts_ordinary_archive(self):
        self.deploy.verify_artifacts(self.root / self.candidate, self.digest)

    def test_signed_removal_delta_requires_a_trusted_base_file_and_absent_candidate(self):
        removed = 'apps/web/lib/runtime-12345678.js'
        base_target = self.root / self.base / removed
        base_target.parent.mkdir(parents=True)
        base_target.write_bytes(b'old generated chunk')
        self.install_bundle(removed=[removed])

        self.assertEqual(self.deploy.dispatch({'action': 'inspect'}), {
            'state': 'ready', 'release': self.candidate, 'sha256': self.digest,
        })

        candidate_target = self.root / self.candidate / removed
        candidate_target.parent.mkdir(parents=True)
        candidate_target.write_bytes(b'still present')
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

    def test_signed_removal_delta_rejects_duplicate_overlap_and_non_generated_paths(self):
        generated = 'apps/web/lib/runtime-12345678.js'
        cases = (
            [generated, generated],
            [generated.replace('12345678', '1234567')],
            ['apps/web/lib/./runtime-12345678.js'],
        )
        for paths in cases:
            with self.subTest(paths=paths):
                self.install_bundle(removed=paths)
                with self.assertRaises(ValueError):
                    self.deploy.dispatch({'action': 'inspect'})

        self.install_bundle(entries=[(generated, self.artifact)], removed=[generated])
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

    def test_signed_removal_delta_rejects_symlink_traversal_and_untrusted_base(self):
        removed = 'packages/group/pkg/lib/chunk-abcdef12.js'
        base_target = self.root / self.base / removed
        base_target.parent.mkdir(parents=True)
        base_target.write_bytes(b'old generated chunk')
        self.install_bundle(removed=[removed])

        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'chunk-abcdef12.js').write_bytes(b'outside')
        base_target.unlink()
        base_target.symlink_to(outside / 'chunk-abcdef12.js')
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

        base_target.unlink()
        base_target.write_bytes(b'old generated chunk')
        candidate_packages = self.root / self.candidate / 'packages'
        candidate_packages.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

    def test_signed_removal_delta_requires_bounded_utf8_json_and_regular_marker(self):
        for payload in (b'[]', b'\xff', b'[' + b' ' * release.MAX_REMOVAL_MANIFEST_BYTES + b']'):
            with self.subTest(payload=payload[:8]):
                self.install_bundle(removed_payload=payload)
                with self.assertRaises(ValueError):
                    self.deploy.dispatch({'action': 'inspect'})

        self.install_bundle(removed_type=tarfile.SYMTYPE)
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

        self.install_bundle(removed=[], duplicate_removed=True)
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})

        entries = [f'apps/web/lib/chunk-{index:08x}.js' for index in range(release.MAX_FILES + 1)]
        with self.assertRaises(ValueError):
            release.removed_paths(json.dumps(entries).encode('utf-8'))

    def test_activation_consumes_the_approval_candidate(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch(action), {'state': 'active', 'release': self.candidate, 'sha256': self.digest})
        self.assertIn(self.entry(self.candidate), self.dropin.read_bytes())
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'}), {'state': 'empty'})
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        with self.assertRaises(ValueError):
            self.deploy.dispatch(action)

    def test_activation_refuses_without_work_admission_before_writing_state(self):
        self.deploy.quiescence = None
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with self.assertRaisesRegex(ValueError, 'work-admission control is unavailable'):
            self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual([name for (name, *_) in self.calls if name in ('daemon-reload', 'restart')], [])

    def test_activation_requires_durable_confirmation_before_consuming_approval(self):
        self.quiescence.confirm_error = True
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with self.assertRaisesRegex(ValueError, 'lost its hold'):
            self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual([name for (name, *_) in self.calls if name in ('daemon-reload', 'restart')], [])
        self.assertEqual(self.quiescence.released[0][2], self.root / self.base)

    def test_busy_work_admission_refuses_before_writing_state(self):
        self.quiescence.busy = True
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with self.assertRaisesRegex(ValueError, 'work-admission control is busy'):
            self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_work_admission_binds_exact_owner_offer_and_process(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch(action)['state'], 'active')
        self.assertEqual(self.quiescence.acquired, [(
            self.root.stat().st_uid,
            {'base': self.base, 'release': self.candidate, 'sha256': self.digest},
            (self.root.stat().st_uid, '4242', 'a' * 32),
        )])
        self.assertEqual(self.quiescence.released, [(
            self.root.stat().st_uid,
            {'base': self.base, 'release': self.candidate, 'sha256': self.digest},
            self.root / self.candidate,
            (self.root.stat().st_uid, '4242', 'a' * 32),
        )])

    def test_work_admission_releases_the_base_when_approval_consumption_aborts(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with patch.object(self.deploy, 'consume_approval', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.deploy.dispatch(action)
        self.assertEqual(len(self.quiescence.released), 1)
        self.assertEqual(self.quiescence.released[0][2], self.root / self.base)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())

    def test_work_admission_stays_held_when_rollback_cannot_authenticate(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        self.fail_candidate = True
        original = self.deploy.replace_dropin

        def fail_rollback(data, metadata):
            if data == self.old:
                raise OSError('fixture rollback failure')
            return original(data, metadata)

        with patch.object(self.deploy, 'replace_dropin', side_effect=fail_rollback):
            with self.assertRaises(OSError):
                self.deploy.dispatch(action)
        self.assertEqual(self.quiescence.released, [])
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_release_failure_keeps_the_activation_journal_for_recovery(self):
        self.quiescence.release_error = True
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with self.assertRaises(OSError):
            self.deploy.dispatch(action)
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertIn(self.entry(self.candidate), self.dropin.read_bytes())

    def test_abrupt_loss_after_consuming_approval_restores_pending_on_inspect(self):
        self.consume_with_activation_record()
        expected = {'state': 'recovery', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'}), expected)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), expected)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'ready')
        self.assertTrue(self.pointer.is_file())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_abrupt_loss_after_dropin_switch_restores_base_and_pending(self):
        _, new = self.consume_with_activation_record()
        self.dropin.write_bytes(new)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'})['state'], 'recovery')
        self.assertEqual(self.dropin.read_bytes(), new)
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'ready')
        self.assertTrue(self.pointer.is_file())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_recovery_uses_running_base_identity_before_restarting(self):
        _, new = self.consume_with_activation_record()
        self.dropin.write_bytes(new)
        with patch.object(self.deploy, 'healthy') as healthy:
            self.assertEqual(self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })['state'], 'ready')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        healthy.assert_called_once_with(self.root / self.base, release.RUNNING_HEALTH_TIMEOUT)
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_recovery_restarts_only_the_identity_that_is_running(self):
        self.consume_with_activation_record()
        self.active_path = self.root / self.candidate
        with patch.object(self.deploy, 'healthy') as healthy:
            self.assertEqual(self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })['state'], 'ready')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 1)
        healthy.assert_called_once_with(self.root / self.base, release.HEALTH_TIMEOUT)
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_recovery_starts_previous_from_a_proven_quiescent_unit(self):
        self.consume_with_activation_record()
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        with patch.object(self.deploy, 'healthy') as healthy:
            self.assertEqual(self.deploy.dispatch({
                'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
            })['state'], 'ready')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 1)
        healthy.assert_called_once_with(self.root / self.base, release.HEALTH_TIMEOUT)

    def test_normal_recovery_does_not_start_a_quiescent_unit(self):
        self.consume_with_activation_record()
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_quiescent_recovery_inspection_is_read_only_and_exact(self):
        self.consume_with_activation_record()
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        expected = {'state': 'recovery', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-quiescent-recovery'}), expected)
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())

    def test_quiescent_recovery_inspection_hides_known_running_units(self):
        self.consume_with_activation_record()
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-quiescent-recovery'}), {'state': 'empty'})
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())

    def test_quiescent_recovery_inspection_hides_unknown_unit_state(self):
        self.consume_with_activation_record()
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: False
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-quiescent-recovery'}), {'state': 'empty'})
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())

    def test_quiescent_recovery_rechecks_activity_after_inspection(self):
        self.consume_with_activation_record()
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        expected = {'state': 'recovery', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-quiescent-recovery'}), expected)
        self.deploy.process_identity = self.process_identity
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())

    def test_quiescent_inspection_requires_a_trusted_dropin(self):
        self.consume_with_activation_record()
        self.active_path = None
        self.deploy.unit_quiescent = lambda _timeout: True
        original = self.dropin.rename(self.root / 'same-content.conf')
        self.dropin.symlink_to(original)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-quiescent-recovery'}), {'state': 'empty'})

    def test_quiescent_recovery_requires_a_quiescent_process_observation(self):
        self.consume_with_activation_record()
        self.active_path = self.root / self.base
        self.deploy.unit_quiescent = lambda _timeout: True
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_quiescent_recovery_restarts_after_committed_old_dropin_write(self):
        self.consume_with_activation_record(state='committed')
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'ready')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 1)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_recovery_refuses_an_unproven_inactive_unit(self):
        self.consume_with_activation_record()
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: False
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_prepared_authenticated_candidate_is_finalized_without_restart(self):
        _, new = self.consume_with_activation_record()
        self.dropin.write_bytes(new)
        self.active_path = self.root / self.candidate
        with patch.object(self.deploy, 'healthy') as healthy:
            self.assertEqual(self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })['state'], 'active')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        healthy.assert_called_once_with(self.root / self.candidate, release.HEALTH_TIMEOUT)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), new)

    def test_recovery_keeps_the_exact_lease_until_the_running_candidate_opens(self):
        record, new = self.consume_with_activation_record()
        record.update({'version': 2, 'workLease': 'l' * 16})
        self.deploy.write_activation_record(record)
        self.dropin.write_bytes(new)
        self.active_path = self.root / self.candidate
        action = {'action': 'recover', 'release': self.candidate, 'sha256': self.digest}
        self.quiescence.release_error = True
        with self.assertRaises(OSError):
            self.deploy.dispatch(action)
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).is_file())
        self.assertEqual(self.quiescence.released, [])

        self.quiescence.release_error = False
        self.assertEqual(self.deploy.dispatch(action)['state'], 'active')
        self.assertEqual(self.quiescence.released[0][2], self.root / self.candidate)
        self.assertEqual(self.quiescence.released_tokens, ['l' * 16])
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertNotIn(('restart', release.UNIT), self.calls)

    def test_committed_quiescent_auto_candidate_rolls_back_to_manual_only(self):
        self.verified_receipt()
        _, new = self.consume_with_activation_record(state='committed', action='activate-auto')
        self.dropin.write_bytes(new)
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        with patch.object(self.deploy, 'healthy') as healthy:
            self.assertEqual(self.deploy.dispatch({
                'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
            })['state'], 'ready')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 1)
        healthy.assert_called_once_with(self.root / self.base, release.HEALTH_TIMEOUT)
        self.assertTrue(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / release.FAILED_AUTO).exists())
        self.assertFalse((self.root / self.candidate / release.VERIFIED).exists())
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_committed_active_unhealthy_candidate_is_left_untouched(self):
        self.verified_receipt()
        _, new = self.consume_with_activation_record(state='committed', action='activate-auto')
        self.dropin.write_bytes(new)
        self.active_path = self.root / self.candidate
        self.fail_candidate = True
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 0)
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), new)
        self.assertTrue((self.root / self.candidate / release.VERIFIED).exists())
        self.assertFalse((self.root / self.candidate / release.FAILED_AUTO).exists())

    def test_committed_auto_rollback_journal_failure_remains_recoverable(self):
        self.verified_receipt()
        _, new = self.consume_with_activation_record(state='committed', action='activate-auto')
        self.dropin.write_bytes(new)
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        with patch.object(self.deploy, 'clear_activation_record', side_effect=OSError('fixture clear failure')):
            with self.assertRaises(OSError):
                self.deploy.dispatch({
                    'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
                })
        self.assertEqual(json.loads((self.root / release.ACTIVATION_JOURNAL).read_text())['state'], 'failed')
        self.assertTrue(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / release.FAILED_AUTO).exists())
        self.assertFalse((self.root / self.candidate / release.VERIFIED).exists())
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'ready')
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_committed_manual_rollback_journal_failure_remains_recoverable(self):
        _, new = self.consume_with_activation_record(state='committed')
        self.dropin.write_bytes(new)
        self.deploy.process_identity = lambda _path, _timeout: None
        self.deploy.unit_quiescent = lambda _timeout: True
        with patch.object(self.deploy, 'clear_activation_record', side_effect=OSError('fixture clear failure')):
            with self.assertRaises(OSError):
                self.deploy.dispatch({
                    'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
                })
        self.assertEqual(json.loads((self.root / release.ACTIVATION_JOURNAL).read_text())['state'], 'failed')
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover-quiescent', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'ready')
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_recovery_reconciles_an_exact_duplicate_approval(self):
        self.activation_record()
        consumed = self.root / self.candidate / '.desktop-release-approved.json'
        consumed.write_bytes(self.pointer.read_bytes())
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'ready')
        self.assertTrue(self.pointer.exists())
        self.assertFalse(consumed.exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_recovery_rejects_missing_approval_without_mutation(self):
        self.consume_with_activation_record()
        (self.root / self.candidate / '.desktop-release-approved.json').unlink()
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_recovery_rejects_a_mismatched_duplicate_approval_without_mutation(self):
        self.activation_record()
        consumed = self.root / self.candidate / '.desktop-release-approved.json'
        consumed.write_text(json.dumps({
            'base': self.base, 'release': 'release-other', 'sha256': self.digest,
        }))
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
            })
        self.assertTrue(self.pointer.exists())
        self.assertTrue(consumed.exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_durable_commit_after_process_loss_keeps_candidate_active(self):
        _, new = self.consume_with_activation_record(state='committed')
        self.dropin.write_bytes(new)
        self.active_path = self.root / self.candidate
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'}), {
            'state': 'recovery', 'release': self.candidate, 'sha256': self.digest,
        })
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'active')
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertFalse((self.root / release.ACTIVATION_JOURNAL).exists())
        self.assertEqual(self.dropin.read_bytes(), new)

    def test_untrusted_activation_journal_fails_closed(self):
        self.consume_with_activation_record()
        journal = self.root / release.ACTIVATION_JOURNAL
        journal.write_text('{"version": 1}')
        with self.assertRaises(ValueError):
            self.deploy.dispatch({'action': 'inspect'})
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue(journal.exists())

    def test_recovery_requires_the_exact_journaled_candidate(self):
        self.consume_with_activation_record()
        with self.assertRaises(ValueError):
            self.deploy.dispatch({
                'action': 'recover', 'release': 'release-other', 'sha256': self.digest,
            })
        self.assertFalse(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_keyboard_interrupt_restores_the_pending_approval(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with patch.object(self.deploy, 'activate', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_interrupt_before_consuming_the_approval_keeps_it_pending(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        with patch.object(release.os, 'replace', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_interrupt_during_atomic_approval_move_restores_it(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        original = self.deploy.sync_root

        def interrupt_after_copy():
            original()
            if (self.root / self.candidate / '.desktop-release-approved.json').exists():
                signal.raise_signal(signal.SIGTERM)

        approval = self.pointer.read_bytes()
        with patch.object(self.deploy, 'sync_root', side_effect=interrupt_after_copy):
            with self.assertRaises(release.ActivationInterrupted):
                self.deploy.dispatch(action)
        self.assertEqual(self.pointer.read_bytes(), approval)
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_interrupted_dropin_switch_rolls_back_and_restores_the_pending_approval(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        original = self.deploy.replace_dropin
        calls = 0

        def interrupt_after_replace(data, metadata):
            nonlocal calls
            original(data, metadata)
            calls += 1
            if calls == 1:
                raise KeyboardInterrupt

        with patch.object(self.deploy, 'replace_dropin', side_effect=interrupt_after_replace):
            with self.assertRaises(KeyboardInterrupt):
                self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_sigterm_after_dropin_switch_rolls_back_and_restores_the_pending_approval(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        original = self.deploy.replace_dropin
        calls = 0

        def terminate_after_replace(data, metadata):
            nonlocal calls
            original(data, metadata)
            calls += 1
            if calls == 1:
                signal.raise_signal(signal.SIGTERM)

        with patch.object(self.deploy, 'replace_dropin', side_effect=terminate_after_replace):
            with self.assertRaises(release.ActivationInterrupted):
                self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_owner_signals_restore_the_pending_approval(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        for signum in release.ACTIVATION_SIGNALS:
            with self.subTest(signum=signum):
                def interrupt(_offer, signum=signum, **_kwargs):
                    signal.raise_signal(signum)

                with patch.object(self.deploy, 'activate', side_effect=interrupt):
                    with self.assertRaises(release.ActivationInterrupted):
                        self.deploy.dispatch(action)
                self.assertTrue(self.pointer.exists())
                self.assertFalse((self.root / self.candidate / '.desktop-release-approved.json').exists())
                self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_owner_cancellation_keeps_an_automatic_offer_retryable(self):
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        with patch.object(self.deploy, 'activate', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.deploy.dispatch(action)
        candidate = self.root / self.candidate
        self.assertTrue(self.pointer.exists())
        self.assertTrue((candidate / release.VERIFIED).exists())
        self.assertFalse((candidate / release.FAILED_AUTO).exists())
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'})['state'], 'ready')

    def test_rolls_back_after_health_failure(self):
        self.fail_candidate = True
        with self.assertRaises(TimeoutError):
            self.deploy.dispatch({'action': 'activate', 'release': self.candidate, 'sha256': self.digest})
        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual([action[0] for action in self.calls].count('restart'), 2)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'})['state'], 'ready')
        self.assertFalse((self.root / self.candidate / '.desktop-release-activation-timing.json').exists())

    def test_rollback_failure_keeps_journal_and_consumed_approval(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        self.fail_candidate = True
        original = self.deploy.replace_dropin

        def fail_rollback(data, metadata):
            if data == self.old:
                raise OSError('fixture rollback failure')
            return original(data, metadata)

        with patch.object(self.deploy, 'replace_dropin', side_effect=fail_rollback):
            with self.assertRaises(OSError):
                self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / release.ACTIVATION_JOURNAL).exists())

    def test_failed_journal_write_does_not_suppress_verified_receipt(self):
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        original = self.deploy.write_activation_record

        def fail_failed_record(record, **kwargs):
            if record['state'] == 'failed':
                raise OSError('fixture failed journal fsync')
            return original(record, **kwargs)

        self.fail_candidate = True
        with patch.object(self.deploy, 'write_activation_record', side_effect=fail_failed_record), \
             patch.object(self.deploy, 'clear_activation_record', side_effect=OSError('fixture clear failure')):
            with self.assertRaises(TimeoutError):
                self.deploy.dispatch(action)
        candidate = self.root / self.candidate
        self.assertTrue(self.pointer.exists())
        self.assertTrue((candidate / release.VERIFIED).exists())
        self.assertFalse((candidate / release.FAILED_AUTO).exists())
        self.assertEqual(json.loads((self.root / release.ACTIVATION_JOURNAL).read_text())['state'], 'prepared')

    def test_uncertain_failed_journal_fsync_keeps_verified_receipt(self):
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        original = self.deploy.sync_root
        calls = 0

        def fail_failed_journal_fsync():
            nonlocal calls
            calls += 1
            if calls >= 3:
                raise OSError('fixture root fsync failure')
            return original()

        self.fail_candidate = True
        with patch.object(self.deploy, 'sync_root', side_effect=fail_failed_journal_fsync), \
             patch.object(self.deploy, 'clear_activation_record', side_effect=OSError('fixture clear failure')):
            with self.assertRaises(TimeoutError):
                self.deploy.dispatch(action)
        candidate = self.root / self.candidate
        self.assertTrue(self.pointer.exists())
        self.assertTrue((candidate / release.VERIFIED).exists())
        self.assertFalse((candidate / release.FAILED_AUTO).exists())
        self.assertEqual(json.loads((self.root / release.ACTIVATION_JOURNAL).read_text())['state'], 'failed')

    def test_uncertain_commit_keeps_the_running_candidate_journaled(self):
        action = {'action': 'activate', 'release': self.candidate, 'sha256': self.digest}
        original = self.deploy.sync_root

        def fail_after_committed_replace():
            journal = self.root / release.ACTIVATION_JOURNAL
            if journal.exists() and json.loads(journal.read_text())['state'] == 'committed':
                raise OSError('fixture commit fsync failure')
            return original()

        with patch.object(self.deploy, 'sync_root', side_effect=fail_after_committed_replace):
            with self.assertRaises(release.ActivationCommitUncertain):
                self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').exists())
        self.assertIn(self.entry(self.candidate), self.dropin.read_bytes())
        self.assertEqual(json.loads((self.root / release.ACTIVATION_JOURNAL).read_text())['state'], 'committed')
        self.active_path = self.root / self.candidate
        self.assertEqual(self.deploy.dispatch({
            'action': 'recover', 'release': self.candidate, 'sha256': self.digest,
        })['state'], 'active')

    def verified_receipt(self, **changes):
        commit = 'a' * 40
        directory = self.root / self.candidate
        (directory / '.release-source-commit').write_text(commit + '\n')
        receipt = directory / '.desktop-release-verified.json'
        record = dict(json.loads(self.pointer.read_text()), version=1, commit=commit,
                      repository='acme/y-harness', ref='refs/heads/reviewed-cloud')
        record.update(changes)
        receipt.write_text(json.dumps(record))
        receipt.chmod(0o600)
        return receipt

    def test_manual_candidate_requires_review(self):
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        with self.assertRaises(ValueError):
            self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect'})['state'], 'ready')

    def test_stale_or_untrusted_verification_cannot_authorize_activation(self):
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        for changed in ({'release': 'release-other'}, {'sha256': 'b' * 64}, {'commit': 'b' * 40},
                        {'version': True}, {'repository': '../foreign'}, {'ref': 'refs/tags/v1'}):
            self.verified_receipt(**changed)
            self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
            with self.assertRaises(ValueError):
                self.deploy.dispatch(action)
        receipt = self.verified_receipt()
        receipt.chmod(0o666)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        receipt.unlink()
        receipt.symlink_to(self.root / self.candidate / release.MANIFEST)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        self.assertEqual(self.dropin.read_bytes(), self.old)

    def test_verified_automatic_activation_is_single_use(self):
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch(action)['state'], 'active')
        self.assertTrue((self.root / self.candidate / '.desktop-release-approved.json').is_file())
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        with self.assertRaises(ValueError):
            self.deploy.dispatch(action)

    def test_verified_automatic_activation_checks_exact_candidate_and_rolls_back(self):
        removed = 'apps/cli/lib/profile-boot-BxKDkKZX.js'
        base_chunk = self.root / self.base / removed
        base_chunk.write_bytes(b'previous generated chunk')
        self.install_bundle(removed=[removed])
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}),
                         self.deploy.dispatch({'action': 'inspect'}))
        with self.assertRaises(ValueError):
            self.deploy.dispatch(dict(action, sha256='b' * 64))
        self.fail_candidate = True
        with self.assertRaises(TimeoutError):
            self.deploy.dispatch(action)
        self.assertTrue(self.pointer.exists())
        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual(base_chunk.read_bytes(), b'previous generated chunk')
        self.assertEqual([name for (name, *_) in self.calls].count('restart'), 2)
        self.assertEqual(self.deploy.dispatch({'action': 'inspect-auto'}), {'state': 'empty'})
        self.assertTrue((self.root / self.candidate / release.FAILED_AUTO).is_file())
        self.fail_candidate = False
        with self.assertRaises(ValueError):
            self.deploy.dispatch(action)
        self.assertEqual(self.deploy.dispatch(dict(action, action='activate'))['state'], 'active')

    def test_protocol_rejects_multiple_requests_or_unknown_fields(self):
        for request in (b'{"action":"inspect"}\n{}\n', b'{"action":"inspect","shell":"x"}\n', b'\0', b'x' * 5000):
            with self.assertRaises(ValueError):
                self.deploy.dispatch(release.read_request(io.BytesIO(request)))


class LoopbackReadinessServer:
    """Serve the sign-in and session-list responses used by Cloud readiness."""

    def __init__(self):
        self.cookie = 'dsh-auth-' + 'n' * 43 + '=v1.body.signature'
        self.token = 't' * 43
        self.active_path = lambda: None
        self.broken_path = None
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), self.handler())
        self.server.daemon_threads = True
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()
        if not self.ready.wait(1):
            self.close()
            raise RuntimeError('the readiness fixture did not start')

    @property
    def port(self):
        """Return the atomically assigned loopback port."""
        return self.server.server_address[1]

    def serve(self):
        """Run the fixture server until its owner closes it."""
        self.ready.set()
        self.server.serve_forever()

    def handler(self):
        """Build a handler that distinguishes unauthenticated and broken sessions."""
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def send_body(self, status, body=b''):
                self.send_response(status)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                if body:
                    self.wfile.write(body)

            def do_GET(self):
                query = parse_qs(urlsplit(self.path).query)
                if urlsplit(self.path).path != '/' or query.get('token') != [fixture.token]:
                    self.send_body(401)
                    return
                self.send_response(303)
                self.send_header('Location', '/')
                self.send_header('Set-Cookie', fixture.cookie + '; Path=/; HttpOnly')
                self.send_header('Content-Length', '0')
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                self.rfile.read(length)
                if self.path != '/api/session/list' or self.headers.get('Cookie') != fixture.cookie:
                    self.send_body(401)
                    return
                if fixture.active_path() == fixture.broken_path:
                    self.send_body(401)
                    return
                body = json.dumps({'result': {'ok': True, 'value': {'items': []}}}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        return Handler

    def status(self, path):
        """Return one status from the real loopback listener."""
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=2)
        try:
            connection.request('GET', path)
            return connection.getresponse().status
        finally:
            connection.close()

    def close(self):
        """Stop the listener and wait for its serving thread."""
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class FakeClock:
    """Advance deterministic time whenever the readiness loop observes or sleeps."""

    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        """Return a bounded, advancing monotonic sample."""
        self.now += 0.01
        return self.now

    def sleep(self, seconds):
        """Advance time without slowing the test process."""
        self.now += max(0, seconds)


class FakeSystemd:
    """Model the drop-in, restart, process identity, and journal at the boundary."""

    def __init__(self, root, base, candidate, dropin, readiness):
        self.root = root
        self.base = root / base
        self.candidate = root / candidate
        self.dropin = dropin
        self.readiness = readiness
        self.active_path = self.base
        self.identity = (root.stat().st_uid, '4242', 'a' * 32)
        self.calls = []
        self.journal_calls = []
        readiness.active_path = lambda: self.active_path

    def control(self, *args):
        """Implement only the systemd reads and mutations used by Deployment."""
        self.calls.append(args)
        if args[0] == 'cat':
            return self.dropin.read_bytes()
        if args[0] == 'show':
            if '--property=DropInPaths' in args:
                return str(self.dropin).encode()
            return self.dropin.read_bytes()
        if args[0] == 'restart':
            data = self.dropin.read_bytes()
            self.active_path = self.candidate if release.entry(self.candidate) in data else self.base
        return b''

    def process_identity(self, path, timeout):
        """Return the fake active invocation only for the selected release."""
        return self.identity if path == self.active_path else None

    def journal(self, arguments, **kwargs):
        """Return the selected invocation's private loopback launch line."""
        self.journal_calls.append((arguments, kwargs))
        return SimpleNamespace(
            stdout=f'yharness web: http://127.0.0.1:{self.readiness.port}/?token={self.readiness.token}\n')


class AuthenticatedDeploymentTests(unittest.TestCase):
    """Exercise activation with the production readiness flow and a real listener."""

    def control(self, *args):
        """Reuse the deployment fixture's baseline control callback during setup."""
        return DeploymentTests.control(self, *args)

    def healthy(self, path, timeout):
        """Reuse the deployment fixture's baseline health callback during setup."""
        return DeploymentTests.healthy(self, path, timeout)

    def setUp(self):
        DeploymentTests.setUp(self)
        self.readiness = LoopbackReadinessServer()
        self.addCleanup(self.readiness.close)
        self.systemd = FakeSystemd(self.root, self.base, self.candidate, self.dropin, self.readiness)
        self.clock = FakeClock()
        patches = ExitStack()
        self.addCleanup(patches.close)
        port = self.readiness.port
        patches.enter_context(patch.object(release, 'CLOUD_PORT', port))
        patches.enter_context(patch.object(release, 'CLOUD_WEB_ROOT', f'http://127.0.0.1:{port}/'))
        patches.enter_context(patch.object(
            release, 'LAUNCH_PATH',
            re.compile(rf'^yharness web: http://127\.0\.0\.1:{port}(/\?token=[A-Za-z0-9_-]{{43}})(?:\s|$)')))
        patches.enter_context(patch.object(release, 'HEALTH_TIMEOUT', 0.1))
        patches.enter_context(patch.object(release, 'cloud_process_identity', self.systemd.process_identity))
        patches.enter_context(patch.object(release.subprocess, 'run', self.systemd.journal))
        patches.enter_context(patch.object(release.time, 'monotonic', self.clock.monotonic))
        patches.enter_context(patch.object(release.time, 'sleep', self.clock.sleep))
        self.deploy = release.Deployment(
            self.root, self.dropin, self.root.stat().st_uid, self.systemd.control, release.wait_until_healthy,
            self.systemd.process_identity, quiescence=self.quiescence)

    def test_activation_uses_a_short_base_check_and_allows_cold_start(self):
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}
        with patch.object(self.deploy, 'healthy') as healthy:
            self.assertEqual(self.deploy.dispatch(action)['state'], 'active')
        self.assertEqual(healthy.call_args_list[0].args, (self.root / self.base, 10))
        self.assertEqual(healthy.call_args_list[1].args, (self.root / self.candidate, release.HEALTH_TIMEOUT))

    def entry(self, name):
        """Reuse the deployment fixture's exact binary path helper."""
        return DeploymentTests.entry(self, name)

    def verified_receipt(self, **changes):
        """Reuse the deployment fixture's attested candidate helper."""
        return DeploymentTests.verified_receipt(self, **changes)

    def test_healthy_activation_uses_authenticated_loopback_readiness(self):
        self.assertEqual(self.readiness.status('/'), 401)
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}

        self.assertEqual(self.deploy.dispatch(action)['state'], 'active')

        self.assertIn(self.entry(self.candidate), self.dropin.read_bytes())
        self.assertEqual(self.systemd.active_path, self.root / self.candidate)
        self.assertGreaterEqual(len(self.systemd.journal_calls), 2)
        self.assertTrue((self.root / self.candidate / '.desktop-release-activation-timing.json').is_file())

    def test_broken_authenticated_readiness_rolls_back_and_marks_auto_failure(self):
        self.assertEqual(self.readiness.status('/'), 401)
        self.readiness.broken_path = self.root / self.candidate
        self.verified_receipt()
        action = {'action': 'activate-auto', 'release': self.candidate, 'sha256': self.digest}

        with self.assertRaises(TimeoutError):
            self.deploy.dispatch(action)

        self.assertEqual(self.dropin.read_bytes(), self.old)
        self.assertEqual(self.systemd.active_path, self.root / self.base)
        self.assertEqual([call[0] for call in self.systemd.calls].count('restart'), 2)
        self.assertTrue(self.pointer.exists())
        self.assertTrue((self.root / self.candidate / release.FAILED_AUTO).is_file())
        self.assertFalse((self.root / self.candidate / release.VERIFIED).exists())
        self.assertFalse((self.root / self.candidate / release.ACTIVATION_TIMING).exists())


if __name__ == '__main__':
    unittest.main()
