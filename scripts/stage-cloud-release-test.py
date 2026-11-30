#!/usr/bin/python3 -I
"""Exercise the Cloud release staging helper against temporary fixtures."""

import fcntl
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / 'stage-cloud-release.py'
VERIFIER = HERE / 'vps-release.py'
COMMIT = 'a' * 40
BASE = 'release-base-aaa111'
RELEASE = 'release-next-bbb222'
CONFIG = """    - id: skill-compound
      name: '@yharness/skill-compound'
      config:
        mapWorkspaceRoot: /var/lib/yharness-cloud/Y Harness Projects
        mapRepository: /var/lib/yharness-cloud/Y Harness Projects/y-harness-source
"""


def build_base(root):
    """Create a minimal release tree with the deployment Code Map row."""
    base = root / BASE
    (base / 'packages/bundle/base').mkdir(parents=True)
    (base / 'packages/bundle/base/cordis.patch.yml').write_text(CONFIG, encoding='utf-8')
    (base / 'apps/cli/lib').mkdir(parents=True)
    (base / 'apps/cli/lib/bin.js').write_text('console.log("base")\n', encoding='utf-8')
    (base / 'packages/keep').mkdir(parents=True)
    (base / 'packages/keep/index.js').write_text('export default 1\n', encoding='utf-8')
    (base / '.release-source-commit').write_text('b' * 40 + '\n', encoding='utf-8')
    return base


def build_source(base, computer):
    """Copy the base and apply one reviewed change plus the commit marker."""
    source = computer / 'build'
    shutil.copytree(base, source)
    (source / '.release-source-commit').write_text(COMMIT + '\n', encoding='utf-8')
    (source / 'apps/cli/lib/bin.js').write_text('console.log("next")\n', encoding='utf-8')
    return source


def invoke(*args):
    """Run the helper as a user would."""
    return subprocess.run(
        [sys.executable, '-B', str(SCRIPT), *args],
        capture_output=True, text=True, timeout=60, check=False,
    )


def stage(root, source, release=RELEASE, commit=COMMIT, dry_run=False):
    """Invoke the helper with the fixture root."""
    return invoke(
        '--source', str(source), '--base', BASE, '--release', release,
        '--reviewed-commit', commit, '--root', str(root),
        *(['--dry-run'] if dry_run else []),
    )


def verifier():
    """Load the real activation helper."""
    spec = importlib.util.spec_from_file_location('vps_release', VERIFIER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def deployment(root, dropin, healthy):
    """Build a real Deployment with a fake systemd control seam."""
    old = dropin.read_bytes()

    def control(*args):
        if args[0] == 'cat':
            return dropin.read_bytes()
        if args[0] == 'show':
            return str(dropin).encode() if '--property=DropInPaths' in args else dropin.read_bytes()
        return b''

    return verifier().Deployment(root, dropin, os.getuid(), control, healthy)


class StagingTest(unittest.TestCase):
    """The helper stages only reviewed, complete, Code-Map-configured builds."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yh-stage-test-')
        self.addCleanup(self.temp.cleanup)
        self.scratch = Path(self.temp.name)
        self.root = self.scratch / 'opt'
        self.root.mkdir()
        self.base = build_base(self.root)
        self.source = build_source(self.base, self.scratch)

    def test_dry_run_reports_without_writing(self):
        result = stage(self.root, self.source, dry_run=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        plan = json.loads(result.stdout)
        self.assertEqual(plan['state'], 'dry-run')
        self.assertRegex(plan['sha256'], r'^[0-9a-f]{64}$')
        self.assertEqual(plan['files'], 1)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertFalse((self.root / '.desktop-release-pending.json').exists())

    def test_stage_writes_candidate_records_and_digest(self):
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 0, result.stderr)
        plan = json.loads(result.stdout)
        candidate = self.root / RELEASE
        self.assertTrue((candidate / 'apps/cli/lib/bin.js').is_file())
        self.assertEqual((candidate / 'apps/cli/lib/bin.js').read_text(), 'console.log("next")\n')
        # The untouched base file survives in the candidate.
        self.assertTrue((candidate / 'packages/keep/index.js').is_file())
        record = json.loads((self.root / '.desktop-release-pending.json').read_text())
        self.assertEqual(record, {'base': BASE, 'release': RELEASE, 'sha256': plan['sha256']})
        self.assertEqual(json.loads((candidate / '.desktop-release.json').read_text()), record)
        archive = candidate / '.desktop-release.tar.gz'
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), plan['sha256'])
        with tarfile.open(archive, 'r:gz') as bundle:
            self.assertEqual(bundle.getnames(), ['apps/cli/lib/bin.js'])

    def test_activation_verifier_accepts_the_staged_fixture(self):
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 0, result.stderr)
        spec = importlib.util.spec_from_file_location('vps_release', VERIFIER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        deployment = module.Deployment(self.root, self.scratch / 'dropin', os.getuid(), None, None)
        deployment.verify_artifacts(self.root / RELEASE, json.loads(result.stdout)['sha256'])

    def test_a_removed_base_file_is_refused(self):
        (self.source / 'packages/keep/index.js').unlink()
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1)
        self.assertIn('cannot verify removed files', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertFalse((self.root / '.desktop-release-pending.json').exists())

    def test_missing_code_map_configuration_is_rejected(self):
        config = self.source / 'packages/bundle/base/cordis.patch.yml'
        config.write_text(CONFIG.replace('        mapRepository: /var/lib/yharness-cloud/Y Harness Projects/y-harness-source\n', ''))
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1)
        self.assertIn('mapRepository', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())

    def test_a_build_for_another_commit_is_rejected(self):
        result = stage(self.root, self.source, commit='b' * 40)
        self.assertEqual(result.returncode, 1)
        self.assertIn('not the reviewed', result.stderr)

    def test_verified_apple_double_sidecars_do_not_count_as_removals(self):
        (self.base / 'packages/keep/lib').mkdir(parents=True)
        (self.base / 'packages/keep/lib/._index.js').write_bytes(
            b'\x00\x05\x16\x07' + b'mac metadata')
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / RELEASE / 'packages/keep/lib/._index.js').is_file())

    def test_a_symlinked_parent_cannot_redirect_a_write(self):
        live = self.root / 'live'
        live.mkdir()
        (self.base / 'packages/link').symlink_to('../../live')
        link = self.source / 'packages/link'
        if link.exists() or link.is_symlink():
            link.unlink()
        link.mkdir()
        (link / 'new.js').write_text('escape\n')
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1)
        self.assertIn('parent is a symlink', result.stderr)
        self.assertFalse((live / 'new.js').exists())
        self.assertFalse((self.root / RELEASE).exists())

    def test_an_occupied_pending_slot_is_not_replaced(self):
        pending = self.root / '.desktop-release-pending.json'
        pending.write_text('{"base":"release-old-aaa111","release":"release-old-bbb222","sha256":"' + '0' * 64 + '"}')
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1)
        self.assertIn('already waiting for approval', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertIn('release-old-bbb222', pending.read_text())

    def test_a_changed_running_base_is_refused_under_the_lock(self):
        result = invoke(
            '--source', str(self.source), '--base', BASE, '--release', RELEASE,
            '--reviewed-commit', COMMIT, '--root', str(self.root),
            '--lock-held', '--expected-commit', 'd' * 40,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('running base changed', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())

    def test_publication_uses_the_activation_lock(self):
        lock = self.root / '.desktop-release.lock'
        with lock.open('wb') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                result = stage(self.root, self.source)
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)
        self.assertEqual(result.returncode, 1)
        self.assertIn('another release operation', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())

    def test_an_unchanged_build_is_rejected(self):
        (self.source / 'apps/cli/lib/bin.js').write_text('console.log("base")\n', encoding='utf-8')
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1)
        self.assertIn('does not differ', result.stderr)

    def test_an_oversized_review_set_never_reaches_the_root(self):
        payload = self.source / 'packages/keep/big.bin'
        payload.write_bytes(os.urandom(9 * 1024 * 1024))
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('archive is', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertFalse((self.root / '.desktop-release-pending.json').exists())

    def test_a_failed_stage_leaves_no_candidate(self):
        payload = self.source / 'packages/keep/unreadable.bin'
        payload.write_bytes(b'data')
        os.chmod(payload, 0o000)
        try:
            result = stage(self.root, self.source)
        finally:
            os.chmod(payload, 0o644)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertFalse((self.root / '.desktop-release-pending.json').exists())

    def test_activation_ignores_an_inherited_approval_receipt(self):
        receipt = self.base / '.desktop-release-approved.json'
        receipt.write_text('{"base":"release-old-aaa111","release":"release-old-bbb222","sha256":"' + '0' * 64 + '"}')
        inode = receipt.stat().st_ino
        self.assertEqual(stage(self.root, self.source).returncode, 0)
        candidate = self.root / RELEASE
        self.assertFalse((candidate / '.desktop-release-approved.json').exists())
        self.assertEqual(receipt.stat().st_ino, inode)
        self.assertIn('release-old-bbb222', receipt.read_text())
        dropin = self.scratch / 'service.conf'
        dropin.write_text(
            '[Service]\nExecStart=\nExecStart=/opt/bin/node '
            + str(self.base / 'apps/cli/lib/bin.js') + ' web\n')
        digest = json.loads((candidate / '.desktop-release.json').read_text())['sha256']
        result = deployment(self.root, dropin, lambda path: None).dispatch({
            'action': 'activate', 'release': RELEASE, 'sha256': digest,
        })
        self.assertEqual(result['state'], 'active')
        self.assertIn(str(candidate / 'apps/cli/lib/bin.js'), dropin.read_text())

    def test_activation_rollback_keeps_the_old_receipt(self):
        receipt = self.base / '.desktop-release-approved.json'
        receipt.write_text('old receipt\n')
        self.assertEqual(stage(self.root, self.source).returncode, 0)
        dropin = self.scratch / 'service.conf'
        old = ('[Service]\nExecStart=\nExecStart=/opt/bin/node '
               + str(self.base / 'apps/cli/lib/bin.js') + ' web\n')
        dropin.write_text(old)
        digest = json.loads((self.root / RELEASE / '.desktop-release.json').read_text())['sha256']

        def healthy(path):
            if path.name == RELEASE:
                raise TimeoutError('fixture failed health checks')

        with self.assertRaises(TimeoutError):
            deployment(self.root, dropin, healthy).dispatch({
                'action': 'activate', 'release': RELEASE, 'sha256': digest,
            })
        self.assertEqual(dropin.read_text(), old)
        self.assertEqual(receipt.read_text(), 'old receipt\n')
        self.assertFalse((self.root / RELEASE / '.desktop-release-approved.json').exists())
        self.assertTrue((self.root / '.desktop-release-pending.json').exists())

    def test_an_existing_candidate_is_not_overwritten(self):
        self.assertEqual(stage(self.root, self.source).returncode, 0)
        (self.root / '.desktop-release-pending.json').unlink()
        second = stage(self.root, self.source)
        self.assertEqual(second.returncode, 1)
        self.assertIn('already exists', second.stderr)


if __name__ == '__main__':
    unittest.main()
