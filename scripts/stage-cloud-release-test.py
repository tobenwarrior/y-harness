#!/usr/bin/python3 -I
"""Exercise the Cloud release staging helper against temporary fixtures."""

import fcntl
import hashlib
import io
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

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

STAGE_SPEC = importlib.util.spec_from_file_location('stage_cloud_release', SCRIPT)
STAGE = importlib.util.module_from_spec(STAGE_SPEC)
STAGE_SPEC.loader.exec_module(STAGE)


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

    def test_candidate_is_synchronized_before_pending_is_published(self):
        events = []
        original_sync_directory = STAGE.sync_directory
        original_sync_file = STAGE.sync_file
        original_write_record = STAGE.write_record

        def sync_directory(path):
            events.append(('directory', Path(path)))
            return original_sync_directory(path)

        def sync_file(path):
            events.append(('file', Path(path)))
            return original_sync_file(path)

        def write_record(path, record):
            events.append(('record', Path(path)))
            return original_write_record(path, record)

        with (patch.object(STAGE, 'sync_directory', side_effect=sync_directory),
              patch.object(STAGE, 'sync_file', side_effect=sync_file),
              patch.object(STAGE, 'write_record', side_effect=write_record),
              redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO())):
            self.assertEqual(STAGE.run([
                str(SCRIPT), '--source', str(self.source), '--base', BASE,
                '--release', RELEASE, '--reviewed-commit', COMMIT,
                '--root', str(self.root),
            ]), 0)

        published_root = self.root.resolve()
        pending_index = next(index for index, event in enumerate(events)
                             if event == ('record', published_root / STAGE.PENDING))
        self.assertTrue(any(kind == 'file' and path.name == 'bin.js'
                            for kind, path in events[:pending_index]))
        self.assertTrue(any(kind == 'directory' and path.name == f'.{RELEASE}.staging'
                            for kind, path in events[:pending_index]))
        self.assertFalse(any(kind == 'file' and path == published_root / RELEASE / 'packages/keep/index.js'
                             for kind, path in events))

    def test_fsync_failure_removes_candidate_before_pending_publication(self):
        calls = 0

        def fail_fsync(_descriptor):
            nonlocal calls
            calls += 1
            raise OSError('injected fsync failure')

        with (patch.object(STAGE.os, 'fsync', side_effect=fail_fsync),
              redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO())):
            with self.assertRaises(STAGE.StagingError):
                STAGE.run([
                    str(SCRIPT), '--source', str(self.source), '--base', BASE,
                    '--release', RELEASE, '--reviewed-commit', COMMIT,
                    '--root', str(self.root),
                ])

        self.assertGreater(calls, 0)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertFalse((self.root / f'.{RELEASE}.staging').exists())
        self.assertFalse((self.root / STAGE.PENDING).exists())

    def test_stage_keeps_base_receipts_out_of_the_candidate(self):
        receipts = ('.desktop-release-approved.json', '.desktop-release-verified.json',
                    '.desktop-release-auto-failed.json', '.desktop-release-activation-timing.json')
        for name in receipts:
            (self.root / BASE / name).write_text('previous release')
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in receipts:
            self.assertEqual((self.root / BASE / name).read_text(), 'previous release')
            self.assertFalse((self.root / RELEASE / name).exists())

    def test_link_tree_preserves_links_and_excludes_base_receipts(self):
        source = self.scratch / 'link-source'
        destination = self.scratch / 'link-destination'
        (source / 'nested').mkdir(parents=True)
        original = source / 'nested/original.js'
        original.write_text('base\n', encoding='utf-8')
        (source / 'nested/alias.js').hardlink_to(original)
        (source / 'file-link.js').symlink_to('nested/original.js')
        (source / 'directory-link').symlink_to('nested', target_is_directory=True)
        receipt_names = sorted(STAGE.RELEASE_RECEIPTS)
        directory_receipt, symlink_receipt, *file_receipts = receipt_names
        (source / directory_receipt).mkdir()
        (source / directory_receipt / 'inside.js').write_text('directory\n', encoding='utf-8')
        (source / symlink_receipt).symlink_to('nested', target_is_directory=True)
        for name in file_receipts:
            (source / name).write_text('receipt\n', encoding='utf-8')

        STAGE.link_tree(source, destination)

        self.assertEqual((destination / 'nested/original.js').read_text(), 'base\n')
        self.assertEqual((destination / 'nested/alias.js').read_text(), 'base\n')
        self.assertEqual((destination / 'nested/original.js').stat().st_ino, original.stat().st_ino)
        self.assertEqual((destination / 'nested/alias.js').stat().st_ino, original.stat().st_ino)
        self.assertTrue((destination / 'file-link.js').is_symlink())
        self.assertEqual((destination / 'file-link.js').readlink(), Path('nested/original.js'))
        self.assertTrue((destination / 'directory-link').is_symlink())
        self.assertEqual((destination / 'directory-link').readlink(), Path('nested'))
        self.assertTrue((destination / directory_receipt / 'inside.js').is_file())
        self.assertTrue((destination / symlink_receipt).is_symlink())
        self.assertEqual((destination / symlink_receipt).readlink(), Path('nested'))
        for name in file_receipts:
            self.assertFalse((destination / name).exists())

    def test_link_tree_copies_when_hardlinks_are_unavailable(self):
        source = self.scratch / 'copy-source'
        destination = self.scratch / 'copy-destination'
        source.mkdir()
        original = source / 'original.js'
        original.write_text('base\n', encoding='utf-8')

        with patch.object(STAGE.os, 'link', side_effect=OSError('cross-device')):
            STAGE.link_tree(source, destination)

        copied = destination / 'original.js'
        self.assertEqual(copied.read_text(), 'base\n')
        self.assertNotEqual(copied.stat().st_ino, original.stat().st_ino)
        original.write_text('changed\n', encoding='utf-8')
        self.assertEqual(copied.read_text(), 'base\n')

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

    def test_overlay_binds_generated_chunk_removal_to_approval(self):
        former = 'apps/cli/lib/profile-boot-BxKDkKZX.js'
        replacement = 'apps/cli/lib/profile-boot-G1WRqERH.js'
        (self.base / former).write_text('export default 1\n')
        (self.source / replacement).write_text('export default 2\n')
        removed = self.scratch / 'removed.json'
        removed.write_text(json.dumps([former]))
        result = invoke(
            '--source', str(self.source), '--base', BASE, '--release', RELEASE,
            '--reviewed-commit', COMMIT, '--root', str(self.root),
            '--overlay', '--removed', str(removed),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        plan = json.loads(result.stdout)
        self.assertEqual(plan['removed'], 1)
        self.assertEqual((self.base / former).read_text(), 'export default 1\n')
        candidate = self.root / RELEASE
        self.assertFalse((candidate / former).exists())
        self.assertEqual((candidate / replacement).read_text(), 'export default 2\n')
        archive = candidate / '.desktop-release.tar.gz'
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), plan['sha256'])
        with tarfile.open(archive) as delta:
            with delta.extractfile('.desktop-release-removed.json') as removals:
                self.assertEqual(json.load(removals), [former])

    def test_overlay_does_not_unlink_symlinked_chunks(self):
        path = 'apps/cli/lib/profile-boot-BxKDkKZX.js'
        trusted_file = self.base / 'apps/cli/lib/bin.js'
        (self.base / path).symlink_to(trusted_file)
        removed = self.scratch / 'removed.json'
        removed.write_text(json.dumps([path]))
        result = invoke(
            '--source', str(self.source), '--base', BASE, '--release', RELEASE,
            '--reviewed-commit', COMMIT, '--root', str(self.root),
            '--overlay', '--removed', str(removed),
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('untrusted release file', result.stderr)
        self.assertTrue((self.base / path).is_symlink())
        self.assertTrue(trusted_file.is_file())
        self.assertFalse((self.root / RELEASE).exists())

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

    def test_an_activation_recovery_journal_blocks_new_candidates(self):
        (self.root / STAGE.ACTIVATION_JOURNAL).write_text('{}')
        result = stage(self.root, self.source)
        self.assertEqual(result.returncode, 1)
        self.assertIn('activation recovery is pending', result.stderr)
        self.assertFalse((self.root / RELEASE).exists())
        self.assertFalse((self.root / STAGE.PENDING).exists())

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

    def test_verified_retry_rebuilds_an_unpublished_candidate(self):
        original = stage(self.root, self.source)
        self.assertEqual(original.returncode, 0, original.stderr)
        (self.root / STAGE.PENDING).unlink()
        candidate = self.root / RELEASE
        (candidate / 'apps/cli/lib/bin.js').write_text('unpublished bytes changed')
        with STAGE.release_lock(self.root):
            result = invoke('--source', str(self.source), '--base', BASE, '--release', RELEASE,
                            '--reviewed-commit', COMMIT, '--root', str(self.root),
                            '--expected-commit', 'b' * 40, '--overlay', '--lock-held', '--defer-pending')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / STAGE.PENDING).exists())
        self.assertEqual((candidate / 'apps/cli/lib/bin.js').read_text(), 'console.log("next")\n')

    def test_verified_retry_leaves_candidates_with_activation_receipts_alone(self):
        original = stage(self.root, self.source)
        self.assertEqual(original.returncode, 0, original.stderr)
        (self.root / STAGE.PENDING).unlink()
        receipt = self.root / RELEASE / '.desktop-release-auto-failed.json'
        receipt.write_text('owner review required')
        with STAGE.release_lock(self.root):
            result = invoke('--source', str(self.source), '--base', BASE, '--release', RELEASE,
                            '--reviewed-commit', COMMIT, '--root', str(self.root),
                            '--expected-commit', 'b' * 40, '--overlay', '--lock-held', '--defer-pending')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('carries an activation receipt', result.stderr)
        self.assertEqual(receipt.read_text(), 'owner review required')
        self.assertFalse((self.root / STAGE.PENDING).exists())

    def test_an_existing_candidate_is_not_overwritten(self):
        self.assertEqual(stage(self.root, self.source).returncode, 0)
        (self.root / '.desktop-release-pending.json').unlink()
        second = stage(self.root, self.source)
        self.assertEqual(second.returncode, 1)
        self.assertIn('already exists', second.stderr)


if __name__ == '__main__':
    unittest.main()
