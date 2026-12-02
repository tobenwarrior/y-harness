#!/usr/bin/python3 -I
"""Prove the Cloud packager and the Cloud stager agree on one real archive."""

import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACK = HERE / 'pack-cloud-release.py'
JOB = HERE / 'cloud-release-candidate.py'
VERIFIER = HERE / 'vps-release.py'
COMMIT = 'a' * 40
RUNNING = 'c' * 40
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


def write_release(root, patch=CONFIG, bin_js='base\n'):
    """Create the artifact files a review changes."""
    (root / 'packages/bundle/base').mkdir(parents=True, exist_ok=True)
    (root / 'packages/bundle/base/cordis.patch.yml').write_text(patch, encoding='utf-8')
    (root / 'apps/cli/lib').mkdir(parents=True, exist_ok=True)
    (root / 'apps/cli/lib/bin.js').write_text(bin_js, encoding='utf-8')
    (root / 'packages/keep').mkdir(parents=True, exist_ok=True)
    (root / 'packages/keep/index.js').write_text('export default 1\n', encoding='utf-8')


class Api:
    """The compare and release endpoints the candidate job reads."""

    def __init__(self):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), self.handler())
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'

    def handler(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_GET(self):
                if '/compare/' in self.path:
                    body = json.dumps({'status': 'ahead', 'files': [{'filename': 'apps/cli/lib/bin.js'}, {'filename': 'packages/new/index.js'}]}).encode()
                elif '/contents/pnpm-lock.yaml' in self.path:
                    body = LOCKFILE
                elif '/releases' in self.path:
                    body = b'[]'
                else:
                    return self.send_error(404)
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        return Handler

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ProducerConsumerTest(unittest.TestCase):
    """The workflow's packager output reaches a verified staged candidate."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='yh-producer-test-')
        self.addCleanup(self.temp.cleanup)
        self.scratch = Path(self.temp.name)

    def pack(self, root, output):
        return subprocess.run(
            [sys.executable, '-B', str(PACK), '--root', str(root), '--output', str(output),
             '--commit', COMMIT],
            capture_output=True, text=True, timeout=120, check=False,
        )

    def test_packager_writes_only_allowlisted_regular_files(self):
        build = self.scratch / 'build'
        write_release(build)
        (build / 'packages/keep/node_modules/dep').mkdir(parents=True)
        (build / 'packages/keep/node_modules/dep/index.js').write_text('ignored\n')
        (build / 'packages/keep/link.js').symlink_to('index.js')
        (build / 'apps/desktop/lib').mkdir(parents=True)
        (build / 'apps/desktop/lib/main.js').write_text('ignored\n')
        (build / 'packages/keep/src').mkdir()
        (build / 'packages/keep/src/source.ts').write_text('ignored\n')
        (build / 'packages/keep/tests').mkdir()
        (build / 'packages/keep/tests/worker.js').write_text('ignored\n')
        (build / 'packages/keep/lib/types').mkdir(parents=True)
        (build / 'packages/keep/lib/types/index.d.ts').write_text('ignored\n')
        (build / 'packages/keep/lib/index.js.map').write_text('ignored\n')
        (build / 'packages/keep/lib/._index.js').write_bytes(b'AppleDouble metadata')
        (build / 'packages/keep/lib/worker.cjs').write_text('shipped\n')
        (build / 'packages/keep/py').mkdir()
        (build / 'packages/keep/py/runtime.py').write_text('shipped\n')
        web_fonts = build / 'apps/web/dist/assets/fonts'
        web_fonts.mkdir(parents=True)
        (web_fonts / 'Inter-OFL.txt').write_text('Inter license\n')
        (web_fonts / 'Google-Sans-Flex-OFL.txt').write_text('Google Sans Flex license\n')
        (web_fonts / 'notes.txt').write_text('unrelated content\n')
        theme_fonts = build / 'packages/client/ui-theme/lib/styles'
        theme_fonts.mkdir(parents=True)
        (theme_fonts / 'Montserrat-OFL.txt').write_text('Montserrat license\n')
        (theme_fonts / 'Google-Sans-Flex-OFL.txt').write_text('Google Sans Flex license\n')
        compound = build / 'packages/skill/skill-compound'
        skill = compound / 'assets/compound'
        skill.mkdir(parents=True)
        (compound / 'UPSTREAM.md').write_text('runtime source revision\n')
        (compound / 'README.md').write_text('reference documentation\n')
        (skill / 'SKILL.md').write_text('runtime skill content\n')
        (build / '.release-source-commit').write_text(COMMIT + '\n')
        output = self.scratch / 'candidate.tar.gz'
        result = self.pack(build, output)
        self.assertEqual(result.returncode, 0, result.stderr)
        first = hashlib.sha256(output.read_bytes()).hexdigest()
        self.assertEqual(self.pack(build, self.scratch / 'second.tar.gz').returncode, 0)
        self.assertEqual(first, hashlib.sha256((self.scratch / 'second.tar.gz').read_bytes()).hexdigest())
        with tarfile.open(output, 'r:gz') as bundle:
            members = list(bundle)
        names = {member.name for member in members}
        self.assertIn('.release-source-commit', names)
        self.assertIn('apps/cli/lib/bin.js', names)
        self.assertIn('apps/web/dist/assets/fonts/Inter-OFL.txt', names)
        self.assertIn('apps/web/dist/assets/fonts/Google-Sans-Flex-OFL.txt', names)
        self.assertIn('packages/client/ui-theme/lib/styles/Montserrat-OFL.txt', names)
        self.assertIn('packages/client/ui-theme/lib/styles/Google-Sans-Flex-OFL.txt', names)
        self.assertNotIn('apps/web/dist/assets/fonts/notes.txt', names)
        self.assertNotIn('packages/keep/node_modules/dep/index.js', names)
        self.assertNotIn('packages/keep/link.js', names)
        self.assertNotIn('apps/desktop/lib/main.js', names)
        self.assertNotIn('packages/keep/src/source.ts', names)
        self.assertNotIn('packages/keep/tests/worker.js', names)
        self.assertNotIn('packages/keep/lib/types/index.d.ts', names)
        self.assertNotIn('packages/keep/lib/index.js.map', names)
        self.assertNotIn('packages/keep/lib/._index.js', names)
        self.assertIn('packages/keep/lib/worker.cjs', names)
        self.assertIn('packages/keep/py/runtime.py', names)
        self.assertIn('packages/skill/skill-compound/UPSTREAM.md', names)
        self.assertIn('packages/skill/skill-compound/assets/compound/SKILL.md', names)
        self.assertNotIn('packages/skill/skill-compound/README.md', names)
        self.assertTrue(all(member.isfile() for member in members), names)

    def test_packager_output_stages_and_passes_the_activation_verifier(self):
        root = self.scratch / 'opt'
        root.mkdir()
        base = root / BASE
        base.mkdir()
        write_release(base)
        (base / 'apps/desktop/lib').mkdir(parents=True)
        (base / 'apps/desktop/lib/main.js').write_text('residue\n')
        (base / 'packages/keep/src').mkdir()
        (base / 'packages/keep/src/old.ts').write_text('residue\n')
        compact = base / 'packages/client/ui-compound-update/lib/client.js'
        compact.parent.mkdir(parents=True)
        compact.write_text('/* deployed Compact Skills client */\n')
        skill = base / 'packages/skill/skill-compound/lib/index.js'
        skill.parent.mkdir(parents=True)
        skill.write_text('/* deployed skill-compound implementation */\n')
        (base / 'pnpm-lock.yaml').write_bytes(LOCKFILE)
        (base / '.release-source-commit').write_text(RUNNING + '\n')
        (base / '.desktop-release.tar.gz').write_bytes(b'BASE-ARCHIVE-SENTINEL')
        build = self.scratch / 'build'
        shutil.copytree(base, build)
        (build / '.desktop-release.tar.gz').unlink()
        (build / 'packages/client/ui-compound-update/lib/client.js').unlink()
        (build / 'packages/skill/skill-compound/lib/index.js').unlink()
        (build / '.release-source-commit').write_text(COMMIT + '\n')
        (build / 'apps/cli/lib/bin.js').write_text('next\n')
        (build / 'packages/bundle/base/cordis.patch.yml').write_text(
            CONFIG.replace('      config:\n'
                           '        mapWorkspaceRoot: /var/lib/yharness-cloud/Y Harness Projects\n'
                           '        mapRepository: /var/lib/yharness-cloud/Y Harness Projects/y-harness-source\n', ''))
        (build / 'packages/new').mkdir()
        (build / 'packages/new/index.js').write_text('export default 2\n')
        output = self.scratch / 'candidate.tar.gz'
        packed = self.pack(build, output)
        self.assertEqual(packed.returncode, 0, packed.stderr)
        manifest = {
            'version': 1, 'commit': COMMIT, 'ref': REF, 'release': RELEASE,
            'sha256': hashlib.sha256(output.read_bytes()).hexdigest(),
            'repository': 'acme/y-harness', 'workflow': 'cloud-release.yml', 'run': '42',
            'lockfile': hashlib.sha256(LOCKFILE).hexdigest(),
        }
        candidate_dir = self.scratch / 'candidate'
        candidate_dir.mkdir()
        shutil.copy2(output, candidate_dir / 'candidate.tar.gz')
        (candidate_dir / 'candidate.json').write_text(json.dumps(manifest))
        api = Api()
        try:
            result = subprocess.run(
                [sys.executable, '-B', str(JOB), '--root', str(root), '--current-release', BASE,
                 '--github-api', api.url, '--repository', 'acme/y-harness',
                 '--candidate-dir', str(candidate_dir)],
                capture_output=True, text=True, timeout=180, check=False,
            )
        finally:
            api.close()
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        staged = root / RELEASE
        self.assertEqual((staged / 'apps/cli/lib/bin.js').read_text(), 'next\n')
        self.assertEqual((staged / 'packages/new/index.js').read_text(), 'export default 2\n')
        self.assertEqual((staged / '.release-source-commit').read_text().strip(), COMMIT)
        self.assertEqual((base / '.release-source-commit').read_text().strip(), RUNNING)
        self.assertEqual((base / 'apps/cli/lib/bin.js').read_text(), 'base\n')
        self.assertEqual((base / '.desktop-release.tar.gz').read_bytes(), b'BASE-ARCHIVE-SENTINEL')
        self.assertEqual((staged / 'packages/bundle/base/cordis.patch.yml').read_text(), CONFIG)
        self.assertEqual((staged / 'apps/desktop/lib/main.js').read_text(), 'residue\n')
        self.assertEqual((staged / 'packages/keep/src/old.ts').read_text(), 'residue\n')
        self.assertEqual((staged / 'packages/client/ui-compound-update/lib/client.js').read_text(),
                         '/* deployed Compact Skills client */\n')
        self.assertEqual((staged / 'packages/skill/skill-compound/lib/index.js').read_text(),
                         '/* deployed skill-compound implementation */\n')
        self.assertEqual(len(report['preserved_operator_overlays']), 3)
        self.assertEqual(
            {entry['path'] for entry in report['preserved_operator_overlays']},
            {
                'packages/client/ui-compound-update/lib/client.js',
                'packages/skill/skill-compound/lib/index.js',
                'packages/bundle/base/cordis.patch.yml',
            })
        self.assertLessEqual(report['archive_bytes'], 8 * 1024 * 1024)
        self.assertLessEqual(report['files'], 1000)
        spec = importlib.util.spec_from_file_location('vps_release', VERIFIER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        pending = json.loads((root / '.desktop-release-pending.json').read_text())
        module.Deployment(root, self.scratch / 'dropin', os.getuid(), None, None).verify_artifacts(
            staged, pending['sha256'])


if __name__ == '__main__':
    unittest.main()
