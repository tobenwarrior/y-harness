#!/usr/bin/python3 -I
"""Stage a real Linux build through the production Cloud candidate path.

This is not a fixture rehearsal. It packs the actual built `apps/`, `packages/`,
`vendor/`, and `native/` trees with the workflow's packager, stages that
archive against a layout-equivalent release assembled from the same build, and
verifies the result with the production activation verifier.

The base release is a hardlink mirror of the same real build, changed only where
the deployment owns bytes: the reviewed commit marker, the Code Map row, and one
built file that stands in for the previous release's version. Nothing under
`/opt` is read or written.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACK = HERE / 'pack-cloud-release.py'
JOB = HERE / 'cloud-release-candidate.py'
VERIFIER = HERE / 'vps-release.py'
REPOSITORY = 'tobenwarrior/y-harness'
TRUSTED_REF = 'refs/heads/codex/cloud-migration-release-20261125'
ROOTS = ('apps', 'packages', 'vendor', 'native')
EXCLUDED = {'.git', '.cache', 'node_modules'}
BASE_ARCHIVE_SENTINEL = b'REHEARSAL-BASE-ARCHIVE-MUST-NOT-CHANGE\n'
OPERATOR_PATHS = (
    'packages/client/ui-compound-update/lib/client.js',
    'packages/skill/skill-compound/lib/index.js',
    'packages/bundle/base/cordis.patch.yml',
)
APPLE_DOUBLE_SIDECARS = tuple(
    f'packages/bundle/web-app/lib/{"types/" if index >= 20 else ""}._sidecar{index}.js'
    for index in range(31)
)
OPERATOR_OVERLAY_CONTENTS = {
    'packages/client/ui-compound-update/lib/client.js': '/* deployed Compact Skills client */\n',
    'packages/skill/skill-compound/lib/index.js': '/* deployed skill-compound implementation */\n',
}
MAP_WORKSPACE = '/var/lib/yharness-cloud/Y Harness Projects'
MAP_REPOSITORY = '/var/lib/yharness-cloud/Y Harness Projects/y-harness-source'


class RehearsalError(Exception):
    """A build or staged tree that does not meet the release contract."""


class Api:
    """The compare, release, and lockfile endpoints the candidate job reads."""

    def __init__(self, lockfiles, reviewed_files):
        self.lockfiles = lockfiles
        self.reviewed_files = reviewed_files
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), self.handler())
        self.server.lockfiles = lockfiles
        self.server.reviewed_files = reviewed_files
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'

    def handler(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_GET(self):
                if '/compare/' in self.path:
                    body = json.dumps({
                        'status': 'ahead',
                        'files': [{'filename': name} for name in self.server.reviewed_files],
                    }).encode()
                elif '/contents/pnpm-lock.yaml' in self.path:
                    ref = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('ref', [''])[0]
                    body = self.server.lockfiles.get(ref, next(iter(self.server.lockfiles.values())))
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


def link_release(source, destination):
    """Mirror one built release with hardlinks, preserving directory symlinks."""
    for top in ROOTS + ('node_modules',):
        origin_root = source / top
        if not origin_root.exists() and not origin_root.is_symlink():
            continue
        if origin_root.is_symlink():
            (destination / top).symlink_to(os.readlink(origin_root))
            continue
        if not origin_root.is_dir():
            continue
        for current, directories, files in os.walk(origin_root):
            relative = Path(current).relative_to(source)
            target_dir = destination / relative
            target_dir.mkdir(parents=True, exist_ok=True)
            for name in list(directories):
                origin = Path(current) / name
                if origin.is_symlink():
                    os.symlink(os.readlink(origin), target_dir / name)
                    directories.remove(name)
                elif name in EXCLUDED:
                    directories.remove(name)
            for name in files:
                origin = Path(current) / name
                target = target_dir / name
                if origin.is_symlink():
                    os.symlink(os.readlink(origin), target)
                    continue
                try:
                    os.link(origin, target)
                except OSError:
                    shutil.copy2(origin, target)


def configure_code_map(base):
    """Install the deployment-owned Code Map row into the base release."""
    patch = base / 'packages/bundle/base/cordis.patch.yml'
    lines = patch.read_text(encoding='utf-8').splitlines(keepends=True)
    for index, line in enumerate(lines):
        if line.strip() != '- id: skill-compound':
            continue
        end = index + 1
        while end < len(lines) and not lines[end].startswith('    - '):
            end += 1
        block = lines[index:end]
        if any('mapWorkspaceRoot:' in entry for entry in block):
            return
        insert = index + 1
        while insert < end and 'name:' not in lines[insert]:
            insert += 1
        lines[insert + 1:insert + 1] = [
            '      config:\n',
            f'        mapWorkspaceRoot: {MAP_WORKSPACE}\n',
            f'        mapRepository: {MAP_REPOSITORY}\n',
        ]
        patch.unlink()
        patch.write_text(''.join(lines), encoding='utf-8')
        return
    raise RehearsalError('the built base bundle patch has no skill-compound row')


def replace_file(path, data):
    """Replace a hardlinked file without writing through the shared inode."""
    if path.exists() or path.is_symlink():
        path.unlink()
    path.write_bytes(data)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-dir', default='.', help='built candidate checkout')
    parser.add_argument('--base-build-dir', default=None, help='built running-release checkout')
    parser.add_argument('--commit', required=True, help='reviewed candidate commit')
    parser.add_argument('--base-commit', default='b' * 40, help='running release commit')
    parser.add_argument('--report', help='write the JSON report here')
    parser.add_argument('--reviewed-ref', default=TRUSTED_REF, help='reviewed source branch')
    parser.add_argument('--probe-change', action='store_true', help='append a rehearsal-only byte to the CLI')
    parser.add_argument('--operator-overlays', action='store_true', help='use deployed operator overlay contents and an independent candidate')
    parser.add_argument('--expect-noop', action='store_true', help='require the candidate job to skip a no-runtime-change build')
    parser.add_argument('--reviewed-file', action='append', default=None, help='source path the rehearsal delta claims')
    parser.add_argument('--apple-double-sidecars', action='store_true', help='add verified base-only AppleDouble sidecars')
    args = parser.parse_args(argv[1:])
    build = Path(args.build_dir).resolve()
    base_build = Path(args.base_build_dir).resolve() if args.base_build_dir else build
    reviewed_files = [] if args.expect_noop else (args.reviewed_file or ['apps/cli/lib/bin.js'])
    reviewed_cli = any(path.startswith('apps/cli/') for path in reviewed_files)
    reviewed_web_app = any(path.startswith('packages/bundle/web-app/') for path in reviewed_files)
    if len(args.commit) != 40 or len(args.base_commit) != 40:
        raise SystemExit('--commit and --base-commit must be full 40-character hashes')
    scratch = Path(tempfile.mkdtemp(prefix='yh-linux-rehearsal-', dir=str(build.parent)))
    root = scratch / 'opt'
    root.mkdir()
    base_name = f'release-base-{args.commit[:12]}'
    base = root / base_name
    base.mkdir()
    try:
        (build / '.release-source-commit').write_text(args.commit + '\n', encoding='utf-8')
        if args.probe_change:
            if base_build == build:
                raise RehearsalError('--probe-change needs a separate base build')
            with (build / 'apps/cli/lib/bin.js').open('ab') as handle:
                handle.write(b'\n// cloud staging rehearsal probe\n')
        link_release(base_build, base)
        (base / 'pnpm-lock.yaml').write_bytes((base_build / 'pnpm-lock.yaml').read_bytes())
        if args.operator_overlays:
            for relative, content in OPERATOR_OVERLAY_CONTENTS.items():
                target = base / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding='utf-8')
            for relative in OPERATOR_PATHS:
                candidate_path = build / relative
                if candidate_path.exists() or candidate_path.is_symlink():
                    candidate_path.unlink()
        if args.apple_double_sidecars:
            for relative in APPLE_DOUBLE_SIDECARS:
                target = base / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b'\x00\x05\x16\x07' + b'mac metadata')
                candidate_path = build / relative
                if candidate_path.exists() or candidate_path.is_symlink():
                    candidate_path.unlink()
        replace_file(base / '.release-source-commit', (args.base_commit + '\n').encode())
        replace_file(base / '.desktop-release.tar.gz', BASE_ARCHIVE_SENTINEL)
        replace_file(base / 'apps/cli/lib/bin.js', b'/* rehearsal base release */\n')
        replace_file(base / 'apps/cli/local-overlay.txt', b'rehearsal deployment overlay\n')
        configure_code_map(base)
        required = {
            relative: hashlib.sha256((base / relative).read_bytes()).hexdigest()
            for relative in OPERATOR_PATHS
        }

        archive = scratch / 'candidate.tar.gz'
        packed = subprocess.run(
            [sys.executable, '-B', str(PACK), '--root', str(build),
             '--output', str(archive), '--commit', args.commit],
            capture_output=True, text=True, timeout=900, check=False,
        )
        if packed.returncode != 0:
            raise RehearsalError(packed.stderr.strip() or 'the packager failed')
        summary = json.loads(packed.stdout)
        lockfile = (build / 'pnpm-lock.yaml').read_bytes()
        base_lockfile = (base_build / 'pnpm-lock.yaml').read_bytes()
        release = f'release-{args.commit[:12]}-linux-rehearsal'
        manifest = {
            'version': 1, 'commit': args.commit, 'ref': args.reviewed_ref, 'release': release,
            'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
            'repository': REPOSITORY, 'workflow': 'cloud-release.yml', 'run': 'linux-rehearsal',
            'lockfile': hashlib.sha256(lockfile).hexdigest(),
        }
        candidate = scratch / 'candidate'
        candidate.mkdir()
        shutil.copy2(archive, candidate / 'candidate.tar.gz')
        (candidate / 'candidate.json').write_text(json.dumps(manifest), encoding='utf-8')

        api = Api({args.commit: lockfile, args.base_commit: base_lockfile}, reviewed_files)
        try:
            before = shutil.disk_usage(scratch).used
            result = subprocess.run(
                [sys.executable, '-B', str(JOB), '--root', str(root),
                 '--current-release', base_name, '--github-api', api.url,
                 '--repository', REPOSITORY, '--reviewed-ref', args.reviewed_ref,
                 '--candidate-dir', str(candidate)],
                capture_output=True, text=True, timeout=1800, check=False,
            )
            after = shutil.disk_usage(scratch).used
        finally:
            api.close()
        if args.expect_noop:
            if result.returncode != 2 or 'no runtime' not in result.stderr:
                raise RehearsalError(result.stderr.strip() or 'the no-op candidate was not skipped')
            if (root / '.desktop-release-pending.json').exists() or (root / release).exists():
                raise RehearsalError('the no-op candidate wrote state')
            evidence = {
                'verifier': 'not-run',
                'no_op_skipped': True,
                'base_release': base_name,
                'base_commit': args.base_commit,
                'candidate_commit': args.commit,
                'candidate_lockfile_sha256': hashlib.sha256(lockfile).hexdigest(),
                'base_lockfile_sha256': hashlib.sha256(base_lockfile).hexdigest(),
                'dependencies_compatible': lockfile == base_lockfile,
                'operator_overlay_paths': sorted(required),
                'pending': False,
            }
            text = json.dumps(evidence, indent=2, sort_keys=True) + '\n'
            if args.report:
                Path(args.report).write_text(text, encoding='utf-8')
            print(text, end='')
            return 0
        if result.returncode != 0:
            raise RehearsalError(result.stderr.strip() or 'the candidate job failed')
        report = json.loads(result.stdout)
        staged = root / release
        if (base / '.desktop-release.tar.gz').read_bytes() != BASE_ARCHIVE_SENTINEL:
            raise RehearsalError('staging changed the base archive')
        if (base / 'apps/cli/lib/bin.js').read_bytes() != b'/* rehearsal base release */\n':
            raise RehearsalError('staging changed the base build file')
        if (staged / '.release-source-commit').read_text().strip() != args.commit:
            raise RehearsalError('the staged commit marker is not the reviewed commit')
        if reviewed_cli:
            if (staged / 'apps/cli/lib/bin.js').read_bytes() != (build / 'apps/cli/lib/bin.js').read_bytes():
                raise RehearsalError('the reviewed CLI does not carry the built bytes')
        elif (staged / 'apps/cli/lib/bin.js').read_bytes() != b'/* rehearsal base release */\n':
            raise RehearsalError('the unreviewed CLI did not retain the base bytes')
        web_lib = 'packages/bundle/web-app/lib/index.js'
        if reviewed_web_app:
            if not (build / web_lib).is_file():
                raise RehearsalError('the reviewed web-app bundle is missing from the build')
            staged_web = staged / web_lib
            if not staged_web.is_file() or staged_web.read_bytes() != (build / web_lib).read_bytes():
                raise RehearsalError('the reviewed web-app bundle does not carry the built bytes')
        code_map = (staged / 'packages/bundle/base/cordis.patch.yml').read_text(encoding='utf-8')
        if MAP_REPOSITORY not in code_map:
            raise RehearsalError('the staged Code Map row lost the deployment repository')
        if (staged / 'apps/cli/local-overlay.txt').read_bytes() != b'rehearsal deployment overlay\n':
            raise RehearsalError('the staged candidate lost a deployment-local overlay')
        preserved = {
            relative: (staged / relative).is_file()
            and hashlib.sha256((staged / relative).read_bytes()).hexdigest() == digest
            for relative, digest in required.items()
        }
        if not all(preserved.values()):
            raise RehearsalError('the staged candidate lost an operator overlay')
        if report['archive_bytes'] > 8 * 1024 * 1024 or report['files'] > 1000:
            raise RehearsalError('the staged review set exceeds the activation limits')
        spec = importlib.util.spec_from_file_location('vps_release', VERIFIER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        pending = json.loads((root / '.desktop-release-pending.json').read_text())
        module.Deployment(root, scratch / 'dropin', os.getuid(), None, None).verify_artifacts(
            staged, pending['sha256'])
        evidence = {
            'verifier': 'accepted',
            'base_release': base_name,
            'candidate_commit': args.commit,
            'base_commit': args.base_commit,
            'candidate_lockfile_sha256': hashlib.sha256(lockfile).hexdigest(),
            'base_lockfile_sha256': hashlib.sha256(base_lockfile).hexdigest(),
            'dependencies_compatible': lockfile == base_lockfile,
            'candidate_release': release,
            'candidate_sha256': pending['sha256'],
            'payload_archive_bytes': summary['archive_bytes'],
            'payload_files': summary['files'],
            'payload_unpacked_bytes': summary['unpacked_bytes'],
            'reviewed_files': report['files'],
            'reviewed_archive_bytes': report['archive_bytes'],
            'reviewed_unpacked_bytes': report['unpacked_bytes'],
            'disk_growth_bytes': after - before,
            'base_archive_preserved': True,
            'base_file_preserved': True,
            'code_map_preserved': True,
            'local_overlay_preserved': True,
            'operator_overlays_preserved': all(preserved.values()),
            'operator_overlay_paths': sorted(preserved),
            'probe_change': args.probe_change,
            'reviewed_files': reviewed_files,
            'reviewed_cli': reviewed_cli,
            'reviewed_web_app': reviewed_web_app,
            'reviewed_file_count': report.get('files', 0),
            'removed_files': report.get('removed', 0),
            'preserved_apple_double': report.get('preserved_apple_double', []),
            'apple_double_count': len(report.get('preserved_apple_double', [])),
            'staged_commit_marker': args.commit,
        }
        text = json.dumps(evidence, indent=2, sort_keys=True) + '\n'
        if args.report:
            Path(args.report).write_text(text, encoding='utf-8')
        print(text, end='')
        return 0
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv))
    except (OSError, RehearsalError) as error:
        print(f'cloud-release-linux-rehearsal: {error}', file=sys.stderr)
        sys.exit(1)
