#!/usr/bin/python3 -I
"""Exercise the Cloud candidate discovery and staging job against fixtures."""

import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
JOB = HERE / 'cloud-release-candidate.py'
COMMIT = 'a' * 40
RUNNING = 'c' * 40
PUBLIC_BASE = 'b' * 40
REF = 'refs/heads/codex/cloud-migration-release-20261125'
LOCKFILE = b'lockfile: fixture\n'
BASE = 'release-base-aaa111'
RELEASE = 'release-aaaaaaaaaaaa-42'
CONFIG = """    - id: skill-compound
      name: '@yharness/skill-compound'
      config:
        mapWorkspaceRoot: /var/lib/yharness-cloud/Y Harness Projects
        mapRepository: /var/lib/yharness-cloud/Y Harness Projects/y-harness-source
"""


def load_job_module():
    """Load the candidate job without invoking its command-line entry point."""
    spec = importlib.util.spec_from_file_location('cloud_release_candidate_under_test', JOB)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fixture_lock():
    """Return the deployment lockfile bytes."""
    return LOCKFILE


class PublicDiscoveryTest(unittest.TestCase):
    def test_chooses_highest_reviewed_candidate_run_with_exact_tag_commit(self):
        job = load_job_module()
        listing = (f'{PUBLIC_BASE}\t{REF}\n'
                   f'{COMMIT}\trefs/tags/cloud-candidate-release-aaaaaaaaaaaa-99\n'
                   f'{PUBLIC_BASE}\trefs/tags/cloud-candidate-release-bbbbbbbbbbbb-101\n'
                   f'{COMMIT}\trefs/tags/cloud-candidate-release-bbbbbbbbbbbb-102\n'
                   f'{RUNNING}\trefs/tags/other-release-cccccccccccc-103\n').encode()
        with patch.object(job, 'run_public_git', return_value=listing, create=True):
            self.assertEqual(job.newest_public_tag('acme/y-harness', REF), (
                'cloud-candidate-release-bbbbbbbbbbbb-101', PUBLIC_BASE))
        without_branch = listing.split(b'\n', 1)[1]
        with (patch.object(job, 'run_public_git', return_value=without_branch, create=True),
              self.assertRaisesRegex(job.CandidateError, 'reviewed branch is missing')):
            job.newest_public_tag('acme/y-harness', REF)

    def test_public_git_requires_attestation_and_official_endpoints(self):
        job = load_job_module()
        base = ['job', '--repository', 'acme/y-harness', '--public-git']
        with self.assertRaises(job.CandidateError):
            job.parse_args(base)
        required = [*base, '--attestation', 'required']
        self.assertTrue(job.parse_args(required)['public_git'])
        for extra in (['--token-file', '/etc/token'], ['--github-api', 'https://other.test'],
                      ['--candidate-dir', '/tmp/candidate'], ['--tag-prefix', 'another-']):
            with self.subTest(extra=extra), self.assertRaises(job.CandidateError):
                job.parse_args([*required, *extra])

    def test_public_download_redirect_stays_on_github_asset_hosts(self):
        job = load_job_module()
        request = job.urllib.request.Request('https://github.com/acme/y-harness/releases/download/tag/file')
        headers = {}
        redirect = job.PublicReleaseRedirect()
        for target in ('http://release-assets.githubusercontent.com/file',
                       'https://127.0.0.1/file', 'https://release-assets.githubusercontent.com:5000/file'):
            with self.subTest(target=target), self.assertRaises(urllib.error.HTTPError) as error:
                redirect.redirect_request(request, io.BytesIO(), 302, 'redirect', headers, target)
            error.exception.close()
        accepted = 'https://release-assets.githubusercontent.com/file'
        self.assertEqual(redirect.redirect_request(request, None, 302, 'redirect', headers, accepted).full_url, accepted)

    def test_public_discovery_does_not_download_the_running_release(self):
        job = load_job_module()
        tag = 'cloud-candidate-' + RELEASE
        with (patch.object(job, 'newest_public_tag', return_value=(tag, COMMIT)),
              patch.object(job, 'download') as download):
            with self.assertRaisesRegex(job.StateError, 'already serves'):
                job.discover_public({'repository': 'acme/y-harness', 'reviewed_ref': REF}, '.', COMMIT)
        download.assert_not_called()


class RemovedFilesTest(unittest.TestCase):
    """Removal discovery visits only the runtime scopes under review."""

    def test_unrelated_runtime_directory_is_not_walked(self):
        job = load_job_module()
        with tempfile.TemporaryDirectory(prefix='yh-removed-files-test-') as directory:
            base = Path(directory)
            reviewed = base / 'packages/mcp/mcp-client/lib'
            reviewed.mkdir(parents=True)
            (reviewed / 'old.js').write_text('old\n', encoding='utf-8')
            unrelated = base / 'packages/unreviewed/lib'
            unrelated.mkdir(parents=True)
            (unrelated / 'secret.js').write_text('secret\n', encoding='utf-8')
            walked = []
            original_walk = job.os.walk

            def record_walk(root):
                walked.append(Path(root).relative_to(base).as_posix())
                return original_walk(root)

            with patch.object(job.os, 'walk', side_effect=record_walk):
                self.assertEqual(
                    job.removed_files(base, set(), ['packages/mcp/mcp-client']),
                    ['packages/mcp/mcp-client/lib/old.js'],
                )
            self.assertEqual(walked, ['packages/mcp/mcp-client'])


class Fixture:
    """Temporary staging root plus an in-process GitHub API double."""

    def __init__(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yh-candidate-test-')
        self.scratch = Path(self.temp.name)
        self.root = self.scratch / 'opt'
        self.root.mkdir()
        self.base = self.root / BASE
        (self.base / 'packages/bundle/base').mkdir(parents=True)
        (self.base / 'packages/bundle/base/cordis.patch.yml').write_text(CONFIG, encoding='utf-8')
        (self.base / 'apps/cli/lib').mkdir(parents=True)
        (self.base / 'apps/cli/lib/bin.js').write_text('console.log("base")\n', encoding='utf-8')
        (self.base / 'packages/keep').mkdir(parents=True)
        (self.base / 'packages/keep/index.js').write_text('export default 1\n', encoding='utf-8')
        (self.base / 'packages/client/ui-compound-update/lib').mkdir(parents=True)
        (self.base / 'packages/client/ui-compound-update/lib/client.js').write_text('client\n', encoding='utf-8')
        (self.base / 'packages/skill/skill-compound/lib').mkdir(parents=True)
        (self.base / 'packages/skill/skill-compound/lib/index.js').write_text('skill\n', encoding='utf-8')
        (self.base / 'pnpm-lock.yaml').write_bytes(LOCKFILE)
        (self.base / '.release-source-commit').write_text(RUNNING + '\n', encoding='utf-8')
        self.archive = self.build_archive()
        self.manifest = {
            'version': 1, 'commit': COMMIT, 'ref': REF, 'release': RELEASE,
            'sha256': hashlib.sha256(self.archive).hexdigest(),
            'repository': 'acme/y-harness', 'workflow': 'cloud-release.yml', 'run': '42',
            'lockfile': hashlib.sha256(LOCKFILE).hexdigest(),
        }
        self.compare = {'status': 'ahead', 'files': [{'filename': 'apps/cli/lib/bin.js'}]}
        self.newer = {'status': 'ahead', 'files': [{'filename': 'apps/cli/lib/bin.js'}]}
        self.rejected_compares = set()
        self.releases = []
        self.listing_requests = []
        self.api_requests = []
        self.cache_listings = False
        self.cached_releases = []
        self.seen_listing_queries = set()
        self.manifest_requests = 0
        self.archive_requests = 0
        self.rate_limit = None
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), self.handler())
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.api = f'http://127.0.0.1:{self.server.server_address[1]}'

    def published(self, tag, target=None, created='2026-11-30T00:00:00Z'):
        """Return one published release entry for the API double."""
        release = {
            'tag_name': tag, 'draft': False, 'prerelease': False, 'created_at': created,
            'assets': [
                {'name': 'candidate.json', 'url': self.api + '/assets/manifest'},
                {'name': 'candidate.tar.gz', 'url': self.api + '/assets/archive'},
            ],
        }
        if target is not None:
            release['target_commitish'] = target
        return release

    def build_archive(self, files=None, commit=COMMIT):
        files = files or {
            'apps/cli/lib/bin.js': b'console.log("next")\n',
            '.release-source-commit': (COMMIT + '\n').encode(),
            'packages/keep/index.js': b'export default 1\n',
            'packages/bundle/base/cordis.patch.yml': CONFIG.encode(),
        }
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as bundle:
            for name, data in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                bundle.addfile(info, io.BytesIO(data))
        return buffer.getvalue()

    def handler(self):
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # silence
                return

            def do_GET(self):
                fixture.api_requests.append(self.path)
                if '/compare/' in self.path:
                    target, _, base = self.path.split('/compare/', 1)[1].partition('...')
                    if target in fixture.rejected_compares:
                        self.send_error(404)
                        return
                    if base == REF.removeprefix('refs/heads/'):
                        return self.json(fixture.compare)
                    return self.json(fixture.newer)
                if self.path.startswith('/repos/acme/y-harness/contents/pnpm-lock.yaml'):
                    return self.bytes(fixture_lock(), 'application/octet-stream')
                if self.path.startswith('/repos/acme/y-harness/releases'):
                    fixture.listing_requests.append(self.path)
                    if fixture.rate_limit is not None:
                        status, headers = fixture.rate_limit
                        self.send_response(status)
                        for name, value in headers.items():
                            self.send_header(name, value)
                        self.end_headers()
                        return
                    query = urllib.parse.urlsplit(self.path).query
                    if fixture.cache_listings and query in fixture.seen_listing_queries:
                        return self.json(fixture.cached_releases)
                    fixture.seen_listing_queries.add(query)
                    fixture.cached_releases = fixture.releases
                    return self.json(fixture.releases)
                if self.path.startswith('/assets/manifest'):
                    fixture.manifest_requests += 1
                    return self.bytes(json.dumps(fixture.manifest).encode(), 'application/json')
                if self.path.startswith('/assets/archive'):
                    fixture.archive_requests += 1
                    return self.bytes(fixture.archive, 'application/octet-stream')
                self.send_error(404)

            def json(self, value):
                self.bytes(json.dumps(value).encode(), 'application/json')

            def bytes(self, data, kind):
                self.send_response(200)
                self.send_header('Content-Type', kind)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        return Handler

    def candidate_dir(self, manifest=None, archive=None, bundle=False):
        directory = self.scratch / 'candidate'
        if directory.exists():
            shutil.rmtree(directory)
        directory.mkdir()
        (directory / 'candidate.tar.gz').write_bytes(archive if archive is not None else self.archive)
        (directory / 'candidate.json').write_text(json.dumps(manifest or self.manifest), encoding='utf-8')
        if bundle:
            (directory / 'candidate.attestation.json').write_text('{}', encoding='utf-8')
        return directory

    def run(self, *args):
        return subprocess.run(
            [sys.executable, '-B', str(JOB), '--root', str(self.root),
             '--current-release', BASE, '--github-api', self.api, *args],
            capture_output=True, text=True, timeout=120, check=False,
        )

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.temp.cleanup()


class RedirectAssetFixture:
    """Two-origin asset server for stale redirect and credential tests."""

    def __init__(self, always_expired=False):
        self.temp = tempfile.TemporaryDirectory(prefix='yh-redirect-test-')
        self.payload = b'fresh release asset\n'
        self.always_expired = always_expired
        self.api_requests = 0
        self.api_auth = []
        self.signed_auth = []
        self.api_server = ThreadingHTTPServer(('127.0.0.1', 0), self.api_handler())
        self.signed_server = ThreadingHTTPServer(('127.0.0.1', 0), self.signed_handler())
        self.api = f'http://127.0.0.1:{self.api_server.server_address[1]}'
        self.signed = f'http://127.0.0.1:{self.signed_server.server_address[1]}'
        self.api_thread = threading.Thread(target=self.api_server.serve_forever, daemon=True)
        self.signed_thread = threading.Thread(target=self.signed_server.serve_forever, daemon=True)
        self.api_thread.start()
        self.signed_thread.start()

    def api_handler(self):
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # silence
                return

            def do_GET(self):
                fixture.api_requests += 1
                fixture.api_auth.append(self.headers.get('Authorization'))
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                target = f'{fixture.signed}/signed'
                target += '?fresh=1' if '_yharness_cache' in query else '?fresh=0'
                self.send_response(302)
                self.send_header('Location', target)
                self.end_headers()

        return Handler

    def signed_handler(self):
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # silence
                return

            def do_GET(self):
                fixture.signed_auth.append(self.headers.get('Authorization'))
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                if fixture.always_expired or query.get('fresh') != ['1']:
                    body = b'jwt:expired\n'
                    self.send_response(618)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                body = fixture.payload
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        return Handler

    def close(self):
        self.api_server.shutdown()
        self.signed_server.shutdown()
        self.api_server.server_close()
        self.signed_server.server_close()
        self.api_thread.join(timeout=5)
        self.signed_thread.join(timeout=5)
        self.temp.cleanup()


class CandidateJobTest(unittest.TestCase):
    """Only a verified candidate for the running base reaches the pending slot."""

    def setUp(self):
        self.fixture = Fixture()
        self.addCleanup(self.fixture.close)

    def record_lineage(self, **overrides):
        record = {
            'version': 1, 'release': BASE, 'installed': RUNNING, 'source': PUBLIC_BASE,
            'protected_scopes': ['packages/bundle/web-app'],
        } | overrides
        path = self.fixture.root / '.release-source-lineage.json'
        path.write_text(json.dumps(record), encoding='utf-8')
        return path

    def run_local_candidate(self):
        return self.fixture.run('--repository', 'acme/y-harness',
                                '--candidate-dir', str(self.fixture.candidate_dir()))

    def test_activation_recovery_journal_blocks_discovery(self):
        job = load_job_module()
        (self.fixture.root / job.ACTIVATION_JOURNAL).write_text('{}')
        result = self.run_local_candidate()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('activation recovery is pending', result.stderr)
        self.assertFalse((self.fixture.root / job.PENDING).exists())

    def test_public_staging_checks_reviewed_source_and_attestation_before_publishing(self):
        job = load_job_module()
        tag = 'cloud-candidate-' + RELEASE
        payloads = {
            'candidate.json': json.dumps(self.fixture.manifest).encode(),
            'candidate.tar.gz': self.fixture.archive,
            'candidate.attestation.json': b'verified by fixture',
        }

        def provide_asset(_options, asset, path):
            self.assertEqual(asset['url'], f'https://github.com/acme/y-harness/releases/download/{tag}/{path.name}')
            path.write_bytes(payloads[path.name])
            return path

        with (patch.object(job, 'newest_public_tag', return_value=(tag, COMMIT)),
              patch.object(job, 'download', side_effect=provide_asset),
              patch.object(job, 'PublicGitSource', create=True) as source,
              patch.object(job, 'api_request', side_effect=AssertionError('REST request')),
              patch.object(job, 'verify_attestation') as attestation,
              patch('sys.stdout', new_callable=io.StringIO)):
            source.return_value.newer_runtime_scopes.return_value = ['apps/cli']
            self.assertEqual(job.run([
                'job', '--public-git', '--repository', 'acme/y-harness', '--attestation', 'required',
                '--root', str(self.fixture.root), '--current-release', BASE,
            ]), 0)
        source.return_value.reviewed.assert_called_once_with(COMMIT)
        source.return_value.newer_runtime_scopes.assert_called_once_with(RUNNING, COMMIT)
        source.return_value.verify_dependencies.assert_called_once_with(self.fixture.manifest, RUNNING, self.fixture.base)
        attestation.assert_called_once()
        self.assertTrue((self.fixture.root / RELEASE / '.desktop-release-verified.json').is_file())

    def test_compares_from_public_base_without_rewriting_the_running_marker(self):
        self.record_lineage()
        self.fixture.rejected_compares.add(RUNNING)
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.fixture.base / '.release-source-commit').read_text().strip(), RUNNING)
        self.assertEqual((self.fixture.root / RELEASE / '.release-source-commit').read_text().strip(), COMMIT)

    def test_protects_locally_owned_package_after_the_first_signed_release(self):
        self.record_lineage(release='release-previous-private', installed='d' * 40)
        self.fixture.newer['files'].append({'filename': 'packages/bundle/web-app/src/index.ts'})
        result = self.run_local_candidate()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('deployment-owned package', result.stderr)
        self.assertFalse((self.fixture.root / '.desktop-release-pending.json').exists())

    def test_deployment_owned_rejection_records_only_a_sanitized_status(self):
        self.record_lineage(release='release-previous-private', installed='d' * 40)
        self.fixture.newer['files'].append({'filename': 'packages/bundle/web-app/src/index.ts'})
        result = self.run_local_candidate()
        self.assertNotEqual(result.returncode, 0)
        status_path = self.fixture.root / '.desktop-release-staging-status.json'
        self.assertEqual(json.loads(status_path.read_text()), {
            'reason': 'deployment-owned-package', 'state': 'rejected', 'version': 1,
        })

        self.fixture.newer['files'] = [{'filename': 'apps/cli/lib/bin.js'}]
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(status_path.exists())

    def test_rejects_writable_public_base_record(self):
        self.record_lineage().chmod(0o666)
        result = self.run_local_candidate()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('source lineage is not owner-controlled', result.stderr)

    def test_rejects_anchor_for_changed_source_marker(self):
        self.record_lineage(installed='d' * 40)
        result = self.run_local_candidate()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('source lineage does not match the running release', result.stderr)

    def test_ignores_mac_metadata_left_by_a_previous_deployment(self):
        sidecar = self.fixture.base / 'apps/cli/lib/._bin.js'
        sidecar.write_bytes(b'AppleDouble metadata')
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sidecar.read_bytes(), b'AppleDouble metadata')

    def test_stages_a_verified_candidate_and_preserves_deployment_config(self):
        # The artifact carries a foreign Code Map row; the deployment's row must win.
        foreign = self.fixture.build_archive({
            'apps/cli/lib/bin.js': b'console.log("next")\n',
            '.release-source-commit': (COMMIT + '\n').encode(),
            'packages/keep/index.js': b'export default 1\n',
            'packages/bundle/base/cordis.patch.yml': CONFIG.replace(
                'y-harness-source', 'somewhere-else').encode(),
        })
        manifest = dict(self.fixture.manifest)
        manifest['sha256'] = hashlib.sha256(foreign).hexdigest()
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest, foreign)))
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report['commit'], COMMIT)
        self.assertIsInstance(report['stage_duration_ms'], int)
        self.assertGreaterEqual(report['stage_duration_ms'], 0)
        phases = report['stage_phases_ms']
        self.assertEqual(set(phases), {'archive_overlay', 'preserve_overlays', 'stage_candidate'})
        for elapsed in phases.values():
            self.assertIs(type(elapsed), int)
            self.assertGreaterEqual(elapsed, 0)
        pending = json.loads((self.fixture.root / '.desktop-release-pending.json').read_text())
        self.assertEqual(pending['base'], BASE)
        self.assertEqual(pending['release'], RELEASE)
        staged = (self.fixture.root / RELEASE / 'packages/bundle/base/cordis.patch.yml').read_text()
        self.assertIn('y-harness-source', staged)
        self.assertNotIn('somewhere-else', staged)

    def test_verified_receipt_is_synced_before_pending_record(self):
        job = load_job_module()
        manifest = dict(self.fixture.manifest)
        report = {'base': BASE, 'release': RELEASE, 'sha256': 'f' * 64,
                  'commit': COMMIT}
        (self.fixture.root / RELEASE).mkdir()
        events = []
        original_write_record = job.write_release_record
        original_sync_directory = job.sync_directory

        def write_record(path, record, **kwargs):
            events.append(('write', Path(path)))
            return original_write_record(path, record, **kwargs)

        def sync_directory(path):
            events.append(('sync', Path(path)))
            return original_sync_directory(path)

        with (patch.object(job, 'write_release_record', side_effect=write_record),
              patch.object(job, 'sync_directory', side_effect=sync_directory),
              patch.object(job, 'discover', return_value=(
                  'cloud-candidate-release-aaaaaaaaaaaa-42', manifest, Path('archive'),
                  Path('bundle'), [], COMMIT, ['apps/cli'])),
              patch.object(job, 'source_lineage', return_value=(RUNNING, set())),
              patch.object(job, 'newer_runtime_scopes', return_value=['apps/cli']),
              patch.object(job, 'verify_manifest_metadata'),
              patch.object(job, 'verify_reviewed'),
              patch.object(job, 'verify_archive_digest'),
              patch.object(job, 'verify_dependencies'),
              patch.object(job, 'verify_attestation'),
              patch.object(job, 'prepare', return_value=report),
              patch('sys.stdout', new_callable=io.StringIO)):
            self.assertEqual(job.run([
                'job', '--root', str(self.fixture.root), '--current-release', BASE,
                '--repository', 'acme/y-harness', '--attestation', 'required',
            ]), 0)

        self.assertEqual(events, [
            ('write', self.fixture.root / RELEASE / job.VERIFIED),
            ('sync', self.fixture.root / RELEASE),
            ('write', self.fixture.root / job.PENDING),
            ('sync', self.fixture.root),
        ])

    def test_record_sync_failure_distinguishes_pre_and_post_replace(self):
        job = load_job_module()
        pre_replace = self.fixture.root / 'pre-replace.json'
        with patch.object(job.os, 'fsync', side_effect=OSError('injected file fsync failure')):
            with self.assertRaisesRegex(OSError, 'injected file fsync failure'):
                job.write_release_record(pre_replace, {'version': 1})
        self.assertFalse(pre_replace.exists())

        post_replace = self.fixture.root / 'post-replace.json'
        with patch.object(job, 'sync_directory', side_effect=OSError('injected directory fsync failure')):
            with self.assertRaisesRegex(job.RecordDurabilityError, 'durability is uncertain'):
                job.write_release_record(post_replace, {'version': 1})
        self.assertTrue(post_replace.is_file())
        self.assertFalse(list(self.fixture.root.glob('.yh-release-record-*')))

    def test_a_candidate_that_is_not_newer_is_skipped(self):
        self.fixture.newer = {'status': 'behind'}
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('not newer', result.stderr)
        self.assertFalse((self.fixture.root / '.desktop-release-pending.json').exists())

    def test_identical_runtime_is_not_staged_for_a_new_commit_marker(self):
        self.fixture.base.joinpath('apps/cli/lib/bin.js').write_bytes(b'console.log("next")\n')
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('the candidate has no runtime change', result.stderr)
        self.assertFalse((self.fixture.root / '.desktop-release-pending.json').exists())
        self.assertFalse((self.fixture.root / RELEASE).exists())

    def test_a_generated_chunk_removal_can_be_the_only_runtime_change(self):
        path = 'apps/cli/lib/profile-boot-BxKDkKZX.js'
        self.fixture.base.joinpath(path).write_bytes(b'export default 1\n')
        self.fixture.base.joinpath('apps/cli/lib/bin.js').write_bytes(b'console.log("next")\n')
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['removed'], 1)
        self.assertFalse((self.fixture.root / RELEASE / path).exists())
        self.assertTrue((self.fixture.root / '.desktop-release-pending.json').is_file())

    def test_a_reviewed_overlay_file_change_is_staged(self):
        path = 'apps/cli/lib/bin.js'
        original = (self.fixture.base / path).read_bytes()
        (self.fixture.root / '.release-overlays.json').write_text(json.dumps({
            'version': 1, 'files': {path: hashlib.sha256(original).hexdigest()},
        }))
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.fixture.root / RELEASE / path).read_bytes(), b'console.log("next")\n')

    def test_a_candidate_for_the_running_commit_is_skipped(self):
        self.fixture.newer = {'status': 'identical'}
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 2, result.stderr)

    def test_rate_limit_deferral_persists_until_retry_time(self):
        retry_at = int(time.time()) + 120
        self.fixture.rate_limit = (403, {
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': str(retry_at),
        })
        result = self.fixture.run('--repository', 'acme/y-harness')
        self.assertEqual(result.returncode, 2, result.stderr)
        status_path = self.fixture.root / '.desktop-release-staging-status.json'
        self.assertEqual(json.loads(status_path.read_text()), {
            'reason': 'github-rate-limit', 'retryAt': retry_at,
            'state': 'waiting', 'version': 1,
        })
        self.assertEqual(len(self.fixture.listing_requests), 1)

        result = self.fixture.run('--repository', 'acme/y-harness')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('waiting for GitHub rate limit', result.stderr)
        self.assertEqual(len(self.fixture.listing_requests), 1)

    def test_ordinary_forbidden_response_does_not_create_wait_status(self):
        self.fixture.rate_limit = (403, {'X-RateLimit-Remaining': '1'})
        result = self.fixture.run('--repository', 'acme/y-harness')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('HTTP 403', result.stderr)
        self.assertFalse((self.fixture.root / '.desktop-release-staging-status.json').exists())

    def test_retry_after_and_reset_use_the_longer_wait(self):
        job = load_job_module()
        now = 1_700_000_000
        error = urllib.error.HTTPError(
            'https://api.github.com/repos/acme/y-harness/releases', 403, 'forbidden',
            {'X-RateLimit-Remaining': '0', 'Retry-After': '20',
             'X-RateLimit-Reset': str(now + 10)}, None,
        )
        self.assertEqual(job.rate_limit_retry_at(error, now), now + 20)
        error.close()

    def test_retry_after_marks_a_secondary_forbidden_rate_limit(self):
        job = load_job_module()
        now = 1_700_000_000
        error = urllib.error.HTTPError(
            'https://api.github.com/repos/acme/y-harness/releases', 403, 'forbidden',
            {'Retry-After': '5', 'X-RateLimit-Remaining': '1', 'X-RateLimit-Reset': str(now + 900)}, None,
        )
        self.assertEqual(job.rate_limit_retry_at(error, now), now + 5)
        error.close()

    def test_secondary_limit_without_retry_header_uses_fallback(self):
        job = load_job_module()
        now = 1_700_000_000
        with urllib.error.HTTPError(
            'https://api.github.com/repos/acme/y-harness/releases', 403, 'forbidden',
            {'X-RateLimit-Remaining': '1', 'X-RateLimit-Reset': str(now + 900)},
            io.BytesIO(b'{"message":"You have exceeded a secondary rate limit."}'),
        ) as error:
            self.assertEqual(job.rate_limit_retry_at(error, now), now + 60)

    def test_rate_limit_ignores_unrepresentable_header_values(self):
        job = load_job_module()
        now = 1_700_000_000
        with urllib.error.HTTPError(
            'https://api.github.com/repos/acme/y-harness/releases', 429, 'rate limited',
            {'X-RateLimit-Remaining': '0', 'Retry-After': '9' * 400, 'X-RateLimit-Reset': '9' * 400}, None,
        ) as error:
            self.assertEqual(job.rate_limit_retry_at(error, now), now + 60)

    def test_rate_limit_without_headers_uses_a_bounded_fallback(self):
        job = load_job_module()
        now = 1_700_000_000
        error = urllib.error.HTTPError(
            'https://api.github.com/repos/acme/y-harness/releases', 429, 'too many requests',
            {}, None,
        )
        self.assertEqual(job.rate_limit_retry_at(error, now), now + 60)
        error.close()

    def test_expired_wait_status_is_cleared_after_a_completed_attempt(self):
        status_path = self.fixture.root / '.desktop-release-staging-status.json'
        status_path.write_text(json.dumps({
            'version': 1, 'state': 'waiting', 'reason': 'github-rate-limit',
            'retryAt': int(time.time()) - 1,
        }), encoding='utf-8')
        result = self.run_local_candidate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(status_path.exists())

    def test_a_digest_mismatch_is_rejected(self):
        manifest = dict(self.fixture.manifest, sha256='0' * 64)
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest)))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('does not match its digest', result.stderr)

    def test_unreviewed_package_noise_is_not_applied(self):
        (self.fixture.base / 'packages/noise/lib').mkdir(parents=True)
        (self.fixture.base / 'packages/noise/lib/base.js').write_text('base\n')
        archive = self.fixture.build_archive({
            'apps/cli/lib/bin.js': b'console.log("next")\n',
            '.release-source-commit': (COMMIT + '\n').encode(),
            'packages/keep/index.js': b'export default 1\n',
            'packages/bundle/base/cordis.patch.yml': CONFIG.encode(),
            'packages/noise/lib/random.js': b'noise\n',
        })
        manifest = dict(self.fixture.manifest, sha256=hashlib.sha256(archive).hexdigest())
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest, archive)))
        self.assertEqual(result.returncode, 0, result.stderr)
        staged = self.fixture.root / RELEASE
        self.assertTrue((staged / 'packages/noise/lib/base.js').is_file())
        self.assertFalse((staged / 'packages/noise/lib/random.js').exists())

    def test_a_removed_runtime_file_is_refused(self):
        files = [{'filename': 'apps/cli/lib/bin.js'}, {'filename': 'packages/keep/index.js'}]
        self.fixture.compare['files'] = files
        self.fixture.newer['files'] = files
        archive = self.fixture.build_archive({
            'apps/cli/lib/bin.js': b'console.log("next")\n',
            '.release-source-commit': (COMMIT + '\n').encode(),
            'packages/bundle/base/cordis.patch.yml': CONFIG.encode(),
        })
        manifest = dict(self.fixture.manifest, sha256=hashlib.sha256(archive).hexdigest())
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest, archive)))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('removes files', result.stderr)

    def test_new_web_index_can_keep_assets_cached_by_running_browsers(self):
        old_script = 'apps/web/dist/assets/index-A1b2C3d4.js'
        old_style = 'apps/web/dist/assets/index-E5f6G7h8.css'
        old_font = 'apps/web/dist/assets/fonts/inter-latin-I1j2K3l4.woff2'
        new_script = 'apps/web/dist/assets/index-M5n6O7p8.js'
        index = 'apps/web/dist/index.html'
        for relative in (old_script, old_style, old_font, index):
            path = self.fixture.base / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'previous web build\n')
        files = [{'filename': 'apps/web/src/main.ts'}]
        self.fixture.compare['files'] = files
        self.fixture.newer['files'] = files
        html = b'<script src="./assets/index-M5n6O7p8.js"></script>\n'
        archive = self.fixture.build_archive({
            '.release-source-commit': (COMMIT + '\n').encode(),
            index: html,
            new_script: b'export default 2\n',
        })
        manifest = dict(self.fixture.manifest, sha256=hashlib.sha256(archive).hexdigest())
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest, archive)))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['removed'], 0)
        staged = self.fixture.root / RELEASE
        self.assertEqual((staged / index).read_bytes(), html)
        self.assertTrue((staged / new_script).is_file())
        for cached in (old_script, old_style, old_font):
            self.assertEqual((staged / cached).read_bytes(), b'previous web build\n')

    def test_renamed_generated_chunks_replace_the_base_files(self):
        old_chunk = 'apps/cli/lib/profile-boot-BxKDkKZX.js'
        new_chunk = 'apps/cli/lib/profile-boot-G1WRqERH.js'
        (self.fixture.base / old_chunk).write_text('export default 1\n')
        overlay = 'apps/cli/lib/operator-BxKDkKZX.js'
        overlay_bytes = b'/* owner-controlled deployment overlay */\n'
        (self.fixture.base / overlay).write_bytes(overlay_bytes)
        (self.fixture.root / '.release-overlays.json').write_text(json.dumps({
            'version': 1, 'files': {overlay: hashlib.sha256(overlay_bytes).hexdigest()},
        }))
        archive = self.fixture.build_archive({
            'apps/cli/lib/bin.js': b'console.log("next")\n',
            new_chunk: b'export default 2\n',
            '.release-source-commit': (COMMIT + '\n').encode(),
            'packages/keep/index.js': b'export default 1\n',
            'packages/bundle/base/cordis.patch.yml': CONFIG.encode(),
        })
        manifest = dict(self.fixture.manifest, sha256=hashlib.sha256(archive).hexdigest())
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest, archive)))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['removed'], 1)
        self.assertEqual((self.fixture.base / old_chunk).read_text(), 'export default 1\n')
        staged = self.fixture.root / RELEASE
        self.assertFalse((staged / old_chunk).exists())
        self.assertEqual((staged / overlay).read_bytes(), overlay_bytes)
        with tarfile.open(staged / '.desktop-release.tar.gz') as delta:
            with delta.extractfile('.desktop-release-removed.json') as removed:
                self.assertEqual(json.load(removed), [old_chunk])

    def test_a_manifest_from_another_branch_is_rejected(self):
        manifest = dict(self.fixture.manifest, ref='refs/heads/master')
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest)))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('reviewed branch', result.stderr)

    def test_a_truncated_source_diff_is_rejected(self):
        files = [{'filename': f'packages/pkg{i}/src/file.ts'} for i in range(300)]
        self.fixture.compare['files'] = files
        self.fixture.newer['files'] = files
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('file cap', result.stderr)

    def test_a_live_lockfile_change_is_rejected(self):
        (self.fixture.base / 'pnpm-lock.yaml').write_bytes(b'changed live lock\n')
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('running release lockfile differs', result.stderr)

    def test_a_dependency_change_is_rejected(self):
        manifest = dict(self.fixture.manifest, lockfile='0' * 64)
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest)))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('lockfile', result.stderr)

    def test_a_foreign_repository_is_rejected(self):
        manifest = dict(self.fixture.manifest, repository='other/repo')
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir(manifest)))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('belongs to other/repo', result.stderr)

    def test_a_commit_outside_the_reviewed_branch_is_rejected(self):
        self.fixture.compare = {'status': 'diverged'}
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('not on the reviewed branch', result.stderr)

    def test_an_occupied_pending_slot_is_not_overwritten(self):
        pending = self.fixture.root / '.desktop-release-pending.json'
        pending.write_text('{"base":"x","release":"y","sha256":"z"}')
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(pending.read_text(), '{"base":"x","release":"y","sha256":"z"}')

    def test_required_attestation_fails_closed_without_gh(self):
        environment = dict(os.environ, PATH='')
        result = subprocess.run(
            [sys.executable, '-B', str(JOB), '--root', str(self.fixture.root),
             '--current-release', BASE, '--github-api', self.fixture.api,
             '--repository', 'acme/y-harness', '--attestation', 'required',
             '--candidate-dir', str(self.fixture.candidate_dir())],
            capture_output=True, text=True, timeout=120, check=False, env=environment,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('gh is not installed', result.stderr)

    def test_attestation_uses_the_published_bundle_without_a_token(self):
        directory = self.fixture.scratch / 'bin'
        directory.mkdir()
        arguments = self.fixture.scratch / 'gh-arguments'
        gh = directory / 'gh'
        gh.write_text(f'#!/bin/sh\nprintf \'%s\\n\' "$@" > {arguments}\nexit 0\n', encoding='utf-8')
        gh.chmod(0o755)
        environment = dict(os.environ, PATH=str(directory))
        result = subprocess.run(
            [sys.executable, '-B', str(JOB), '--root', str(self.fixture.root),
             '--current-release', BASE, '--github-api', self.fixture.api,
             '--repository', 'acme/y-harness', '--attestation', 'required',
             '--candidate-dir', str(self.fixture.candidate_dir(bundle=True))],
            capture_output=True, text=True, timeout=120, check=False, env=environment,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        passed = arguments.read_text().splitlines()
        self.assertIn('--bundle', passed)
        self.assertTrue(passed[passed.index('--bundle') + 1].endswith('candidate.attestation.json'))
        self.assertNotIn('--token', passed)
        pending = json.loads((self.fixture.root / '.desktop-release-pending.json').read_text())
        proof = self.fixture.root / pending['release'] / '.desktop-release-verified.json'
        receipt = json.loads(proof.read_text())
        self.assertEqual({key: receipt[key] for key in pending}, pending)
        self.assertEqual(receipt['commit'], json.loads(result.stdout)['commit'])
        self.assertEqual(receipt['repository'], 'acme/y-harness')
        self.assertEqual(proof.stat().st_mode & 0o077, 0)

    def test_verified_stage_retries_before_either_publication_write(self):
        candidate_job = load_job_module()
        root = self.fixture.root
        pending = root / candidate_job.PENDING
        verified = root / RELEASE / candidate_job.VERIFIED
        args = [str(JOB), '--root', str(root), '--current-release', BASE,
                '--github-api', self.fixture.api, '--repository', 'acme/y-harness',
                '--attestation', 'required', '--candidate-dir', str(self.fixture.candidate_dir(bundle=True))]
        write_record = candidate_job.write_release_record
        with patch.object(candidate_job, 'verify_attestation') as verify, patch('sys.stdout', io.StringIO()):
            for missing_record in (verified, pending):
                def interrupt(path, record, **kwargs):
                    if path == missing_record:
                        raise OSError('injected publication failure')
                    write_record(path, record, **kwargs)

                with patch.object(candidate_job, 'write_release_record', side_effect=interrupt):
                    with self.assertRaisesRegex(OSError, 'injected publication failure'):
                        candidate_job.run(args)
                self.assertTrue((root / RELEASE).is_dir())
                self.assertFalse(pending.exists())
                self.assertEqual(verified.exists(), missing_record == pending)
            self.assertEqual(candidate_job.run(args), 0)
            self.assertEqual(verify.call_count, 3)
        offer = json.loads(pending.read_text())
        receipt = json.loads(verified.read_text())
        self.assertEqual({key: receipt[key] for key in offer}, offer)

    def test_unattested_stage_stays_manual(self):
        result = self.fixture.run('--repository', 'acme/y-harness',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 0, result.stderr)
        pending = json.loads((self.fixture.root / '.desktop-release-pending.json').read_text())
        self.assertFalse((self.fixture.root / pending['release'] / '.desktop-release-verified.json').exists())

    def test_required_attestation_rejects_a_missing_bundle(self):
        directory = self.fixture.scratch / 'bin'
        directory.mkdir()
        (directory / 'gh').write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
        (directory / 'gh').chmod(0o755)
        environment = dict(os.environ, PATH=str(directory))
        result = subprocess.run(
            [sys.executable, '-B', str(JOB), '--root', str(self.fixture.root),
             '--current-release', BASE, '--github-api', self.fixture.api,
             '--repository', 'acme/y-harness', '--attestation', 'required',
             '--candidate-dir', str(self.fixture.candidate_dir())],
            capture_output=True, text=True, timeout=120, check=False, env=environment,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('no bundle', result.stderr)

    def test_dry_run_writes_nothing(self):
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run',
                                  '--candidate-dir', str(self.fixture.candidate_dir()))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.fixture.root / '.desktop-release-pending.json').exists())
        self.assertFalse((self.fixture.root / RELEASE).exists())

    def test_same_commit_manifest_does_not_download_archive(self):
        self.fixture.manifest['commit'] = RUNNING
        release = f'release-{RUNNING[:12]}-42'
        self.fixture.manifest['release'] = release
        self.fixture.releases = [{
            'tag_name': f'cloud-candidate-{release}',
            'draft': False, 'prerelease': False,
            'created_at': '2026-11-30T00:00:00Z',
            'assets': [
                {'name': 'candidate.json', 'url': self.fixture.api + '/assets/manifest'},
                {'name': 'candidate.tar.gz', 'url': self.fixture.api + '/assets/archive'},
            ],
        }]
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('already serves this commit', result.stderr)
        self.assertEqual(self.fixture.manifest_requests, 1)
        self.assertEqual(self.fixture.archive_requests, 0)
        self.fixture.releases[0]['target_commitish'] = RUNNING
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('already serves this commit', result.stderr)
        self.assertEqual(self.fixture.manifest_requests, 1)
        self.assertEqual(self.fixture.archive_requests, 0)

    def test_runtime_empty_candidate_does_not_download_archive(self):
        self.fixture.compare['files'] = []
        self.fixture.newer['files'] = []
        self.fixture.releases = [{
            'tag_name': 'cloud-candidate-release-aaaaaaaaaaaa-42',
            'draft': False, 'prerelease': False,
            'created_at': '2026-11-30T00:00:00Z',
            'assets': [
                {'name': 'candidate.json', 'url': self.fixture.api + '/assets/manifest'},
                {'name': 'candidate.tar.gz', 'url': self.fixture.api + '/assets/archive'},
            ],
        }]
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('no runtime package', result.stderr)
        self.assertEqual(self.fixture.archive_requests, 0)

    def test_each_check_requests_the_release_list_through_a_fresh_url(self):
        # The double answers a repeated URL from its cache, so only a new URL
        # can surface the release published after the previous check.
        self.fixture.cache_listings = True
        self.fixture.releases = [self.fixture.published(
            f'cloud-candidate-release-{RUNNING[:12]}-7', target=RUNNING)]
        first = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(first.returncode, 2, first.stderr)
        self.assertIn('already serves this commit', first.stderr)
        self.fixture.releases = [self.fixture.published(
            'cloud-candidate-release-aaaaaaaaaaaa-42', target=COMMIT)]
        second = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(len(self.fixture.listing_requests), 2)
        self.assertNotEqual(self.fixture.listing_requests[0], self.fixture.listing_requests[1])
        for request in self.fixture.listing_requests:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(request).query)
            self.assertEqual(query.get('per_page'), ['50'])
            self.assertIn('_yharness_fresh', query)

    def test_a_running_candidate_costs_one_listing_request(self):
        self.fixture.releases = [self.fixture.published(
            f'cloud-candidate-release-{RUNNING[:12]}-42', target=RUNNING)]
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('already serves this commit', result.stderr)
        self.assertEqual(self.fixture.manifest_requests, 0)
        self.assertEqual(self.fixture.archive_requests, 0)
        self.assertEqual(len(self.fixture.api_requests), 1)

    def test_a_branch_target_is_not_trusted_for_the_running_candidate(self):
        # Only a full commit target and an exact tag settle the candidate early.
        self.fixture.manifest['commit'] = RUNNING
        self.fixture.manifest['release'] = f'release-{RUNNING[:12]}-42'
        self.fixture.releases = [self.fixture.published(
            f'cloud-candidate-release-{RUNNING[:12]}-42',
            target='codex/cloud-migration-release-20261125')]
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('already serves this commit', result.stderr)
        self.assertEqual(self.fixture.manifest_requests, 1)
        self.assertEqual(self.fixture.archive_requests, 0)

    def test_a_runtime_empty_candidate_skips_before_the_manifest(self):
        self.fixture.newer = {'status': 'ahead', 'files': [{'filename': 'docs/notes.md'}]}
        self.fixture.releases = [self.fixture.published(
            'cloud-candidate-release-aaaaaaaaaaaa-42', target=COMMIT)]
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('no runtime package', result.stderr)
        self.assertEqual(self.fixture.manifest_requests, 0)
        self.assertEqual(self.fixture.archive_requests, 0)
        self.assertEqual(len(self.fixture.api_requests), 2)

    def test_expired_signed_redirect_retries_without_forwarding_token(self):
        fixture = RedirectAssetFixture()
        self.addCleanup(fixture.close)
        token_path = Path(fixture.temp.name) / 'token'
        token_path.write_text('secret-token\n', encoding='utf-8')
        destination = Path(fixture.temp.name) / 'asset'
        job = load_job_module()
        result = job.download(
            {'github_api': fixture.api, 'token_file': str(token_path)},
            {'url': fixture.api + '/asset'}, destination,
        )
        self.assertEqual(result, destination)
        self.assertEqual(destination.read_bytes(), fixture.payload)
        self.assertEqual(fixture.api_requests, 2)
        self.assertEqual(fixture.api_auth, ['Bearer secret-token'] * 2)
        self.assertEqual(fixture.signed_auth, [None, None])

    def test_failed_redirect_retry_does_not_expose_token_or_signed_url(self):
        fixture = RedirectAssetFixture(always_expired=True)
        self.addCleanup(fixture.close)
        token = 'secret-token'
        token_path = Path(fixture.temp.name) / 'token'
        token_path.write_text(token + '\n', encoding='utf-8')
        destination = Path(fixture.temp.name) / 'asset'
        job = load_job_module()
        with self.assertRaises(job.CandidateError) as raised:
            job.download(
                {'github_api': fixture.api, 'token_file': str(token_path)},
                {'url': fixture.api + '/asset'}, destination,
            )
        self.assertNotIn(token, str(raised.exception))
        self.assertNotIn(fixture.signed, str(raised.exception))
        self.assertIn('HTTP 618', str(raised.exception))
        self.assertEqual(fixture.api_requests, 2)

    def test_discovers_and_downloads_the_newest_published_candidate(self):
        self.fixture.releases = [{
            'tag_name': 'cloud-candidate-release-aaaaaaaaaaaa-42',
            'draft': False, 'prerelease': False,
            'created_at': '2026-11-30T00:00:00Z',
            'target_commitish': COMMIT,
            'assets': [
                {'name': 'candidate.json', 'url': self.fixture.api + '/assets/manifest'},
                {'name': 'candidate.tar.gz', 'url': self.fixture.api + '/assets/archive'},
            ],
        }]
        result = self.fixture.run('--repository', 'acme/y-harness', '--dry-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report['candidate_tag'], 'cloud-candidate-release-aaaaaaaaaaaa-42')
        # One source comparison is reused for scope discovery; the other is the
        # independent reviewed-branch reachability check.
        self.assertEqual(sum('/compare/' in path for path in self.fixture.api_requests), 2)


class PublicGitSourceTest(unittest.TestCase):
    """Exercise source verification against an isolated fixture repository."""

    BRANCH = 'codex/cloud-migration-release-20261125'

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yh-public-git-test-')
        root = Path(self.temp.name)
        self.repository = root / 'repository'
        self.repository.mkdir()
        self.scratch = root / 'scratch'
        self.scratch.mkdir()
        self._git('init', '--initial-branch', self.BRANCH)
        self._git('config', 'uploadpack.allowFilter', 'true')
        self._git('config', 'uploadpack.allowAnySHA1InWant', 'true')
        self._write('pnpm-lock.yaml', LOCKFILE)
        self._write('apps/cli/lib/bin-aaaaaaaa.js', b'base cli\n')
        self._write('packages/foo/bar/lib/index-bbbbbbbb.js', b'base package\n')
        self._write('docs/README.md', b'base docs\n')
        self.base = self._commit('base')
        self._write('apps/cli/lib/bin-aaaaaaaa.js', b'candidate cli\n')
        self._write('packages/foo/bar/lib/index-bbbbbbbb.js', b'candidate package\n')
        self._write('docs/README.md', b'candidate docs\n')
        self.candidate = self._commit('candidate')
        self.job = load_job_module()
        git_environment = self.job._public_git_environment() | {'GIT_ALLOW_PROTOCOL': 'file'}
        fixture_transport = patch.object(self.job, '_public_git_environment', return_value=git_environment)
        fixture_transport.start()
        self.addCleanup(fixture_transport.stop)
        self.source = self.job.PublicGitSource(
            'acme/y-harness', f'refs/heads/{self.BRANCH}', self.scratch)
        self.source._remote_url = lambda: self.repository.as_uri()
        self.live_base = root / 'live'
        self.live_base.mkdir()
        (self.live_base / 'pnpm-lock.yaml').write_bytes(LOCKFILE)

    def tearDown(self):
        self.temp.cleanup()

    def _git(self, *arguments):
        return subprocess.run(
            ['git', *arguments], cwd=self.repository, check=True,
            capture_output=True, text=True,
        )

    def _write(self, relative, data):
        path = self.repository / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def _commit(self, message):
        self._git('add', '.')
        self._git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                  'commit', '-m', message)
        return self._git('rev-parse', 'HEAD').stdout.strip()

    def test_reviewed_requires_the_fetched_branch_ancestry(self):
        self.assertTrue(self.source.reviewed(self.base))
        self.assertTrue(self.source.reviewed(self.candidate))
        with self.assertRaisesRegex(self.job.CandidateError, 'unavailable'):
            self.source.reviewed('d' * 40)

    def test_diff_returns_runtime_scopes_with_no_rename_inference(self):
        self.assertEqual(self.source.newer_runtime_scopes(self.base, self.candidate),
                         ['apps/cli', 'packages/foo/bar'])
        with self.assertRaisesRegex(self.job.StateError, 'not newer'):
            self.source.newer_runtime_scopes(self.candidate, self.base)

    def test_dependency_check_reads_exact_git_lockfiles_and_live_base(self):
        manifest = {
            'commit': self.candidate,
            'lockfile': hashlib.sha256(LOCKFILE).hexdigest(),
        }
        self.source.verify_dependencies(manifest, self.base, self.live_base)
        (self.live_base / 'pnpm-lock.yaml').write_bytes(b'changed\n')
        with self.assertRaisesRegex(self.job.CandidateError, 'differs from the reviewed candidate'):
            self.source.verify_dependencies(manifest, self.base, self.live_base)

    def test_clone_is_bare_and_does_not_fetch_tags(self):
        self.source.reviewed(self.candidate)
        self.assertTrue((self.source._clone / 'HEAD').is_file())
        self.assertFalse((self.source._clone / 'apps').exists())
        returncode, tags = self.source._run_git(['tag'])
        self.assertEqual(returncode, 0)
        self.assertEqual(tags, b'')
        returncode, tag_option = self.source._run_git(['config', '--get', 'remote.origin.tagOpt'])
        self.assertEqual(returncode, 0)
        self.assertEqual(tag_option.strip(), b'--no-tags')


if __name__ == '__main__':
    unittest.main()
