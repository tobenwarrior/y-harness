#!/usr/bin/python3 -I
"""Rehearse Cloud staging against a real deployed layout without touching it.

Copies the deployed release with hardlinks into a temporary root, publishes a
candidate built from real repository files, runs the production candidate job
against a local GitHub API double, and verifies the staged release with the
real activation verifier (`vps-release.py`). Nothing under /opt is written.
"""

import argparse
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
JOB = HERE / 'cloud-release-candidate.py'
VERIFIER = HERE / 'vps-release.py'
REPOSITORY = 'tobenwarrior/y-harness'
TRUSTED_REF = 'refs/heads/codex/cloud-migration-release-20261125'


def link_tree(source, destination):
    """Mirror a release with hardlinks; the rehearsal never duplicates 3 GB."""
    for current, directories, files in os.walk(source):
        relative = Path(current).relative_to(source)
        target_dir = destination / relative
        target_dir.mkdir(parents=True, exist_ok=True)
        for name in files:
            origin = Path(current) / name
            target = target_dir / name
            if origin.is_symlink():
                os.symlink(os.readlink(origin), target)
            else:
                os.link(origin, target)


def build_artifact(commit, source, names, destination):
    """Pack the reviewed files plus the commit marker, as CI would."""
    staging = destination / 'reviewed'
    staging.mkdir()
    for name in names:
        target = staging / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / name, target)
    (staging / '.release-source-commit').write_text(commit + '\n', encoding='utf-8')
    archive = destination / 'candidate.tar.gz'
    with tarfile.open(archive, 'w:gz') as bundle:
        bundle.add(staging / '.release-source-commit', arcname='.release-source-commit')
        for name in names:
            bundle.add(staging / name, arcname=name)
    return archive


class Api:
    """The two compare answers and the release index the job reads."""

    def __init__(self, ahead, lockfile):
        self.ahead = ahead
        self.lockfile = lockfile
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), self.handler())
        self.server.lockfile = lockfile
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'

    def handler(self):
        ahead = self.ahead

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_GET(self):
                if '/compare/' in self.path:
                    body = json.dumps({'status': ahead}).encode()
                elif '/contents/pnpm-lock.yaml' in self.path:
                    body = self.server.lockfile
                elif '/releases' in self.path:
                    body = json.dumps([]).encode()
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--release-dir', required=True)
    parser.add_argument('--source', required=True, help='checkout to take reviewed files from')
    parser.add_argument('--files', nargs='+', required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--reviewed-ref', default=TRUSTED_REF)
    parser.add_argument('--lockfile', default=None)
    parser.add_argument('--synthetic', action='store_true',
                        help='build a layout-equivalent base when the real tree cannot be linked')
    args = parser.parse_args()
    release_dir = Path(args.release_dir).resolve()
    source = Path(args.source).resolve()
    base_name = release_dir.name

    with tempfile.TemporaryDirectory(prefix='yh-rehearsal-', dir=str(HERE.parent.parent)) as scratch:
        scratch = Path(scratch)
        root = scratch / 'opt'
        root.mkdir()
        base = root / base_name
        if args.synthetic:
            base.mkdir()
            (base / 'apps/cli/lib').mkdir(parents=True)
            (base / 'apps/cli/lib/bin.js').write_text('#!/usr/bin/env node\n')
            (base / 'packages/bundle/base').mkdir(parents=True)
            shutil.copy2(release_dir / 'packages/bundle/base/cordis.patch.yml',
                         base / 'packages/bundle/base/cordis.patch.yml')
            (base / 'packages/keep').mkdir(parents=True)
            (base / 'packages/keep/index.js').write_text('export default 1\n')
            shutil.copy2(release_dir / '.release-source-commit', base / '.release-source-commit')
        else:
            link_tree(release_dir, base)
        running = (base / '.release-source-commit').read_text(encoding='utf-8').strip()

        artifact = build_artifact(args.commit, source, args.files, scratch)
        digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
        lockfile_path = Path(args.lockfile) if args.lockfile else source / 'pnpm-lock.yaml'
        lockfile = lockfile_path.read_bytes()
        release = f'release-{args.commit[:12]}-rehearsal'
        manifest = {
            'version': 1, 'commit': args.commit, 'ref': args.reviewed_ref, 'release': release,
            'sha256': digest,
            'repository': REPOSITORY, 'workflow': 'cloud-release.yml', 'run': 'rehearsal',
            'lockfile': hashlib.sha256(lockfile).hexdigest(),
        }
        candidate = scratch / 'candidate'
        candidate.mkdir()
        shutil.copy2(artifact, candidate / 'candidate.tar.gz')
        (candidate / 'candidate.json').write_text(json.dumps(manifest), encoding='utf-8')

        api = Api('ahead', lockfile)
        try:
            before = shutil.disk_usage(scratch).used
            result = subprocess.run(
                [sys.executable, '-B', str(JOB), '--root', str(root), '--current-release', base_name,
                 '--github-api', api.url, '--repository', REPOSITORY,
                 '--reviewed-ref', args.reviewed_ref, '--candidate-dir', str(candidate)],
                capture_output=True, text=True, timeout=600, check=False,
            )
            after = shutil.disk_usage(scratch).used
        finally:
            api.close()
        if result.returncode != 0:
            print(result.stdout)
            print(result.stderr, file=sys.stderr)
            return 1

        report = json.loads(result.stdout)
        staged = root / release
        spec = importlib.util.spec_from_file_location('vps_release', VERIFIER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        pending = json.loads((root / '.desktop-release-pending.json').read_text())
        module.Deployment(root, scratch / 'dropin', os.getuid(), None, None).verify_artifacts(staged, pending['sha256'])
        changed = [
            str(path.relative_to(staged)) for path in staged.rglob('*')
            if path.is_file() and 'node_modules' not in path.parts and '.git' not in path.parts
        ]
        print(json.dumps({
            'base': base_name,
            'running_commit': running,
            'candidate_commit': args.commit,
            'release': release,
            'candidate_sha256': digest,
            'staged_sha256': pending['sha256'],
            'staged_files_total': len(changed),
            'reviewed_archive_bytes': (staged / '.desktop-release.tar.gz').stat().st_size,
            'disk_growth_bytes': after - before,
            'verifier': 'accepted',
            'pending': pending,
        }, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
