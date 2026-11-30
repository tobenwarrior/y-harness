#!/usr/bin/python3 -I
"""Compare a Cloud-lineage candidate build with the running-release build.

Both inputs are real Linux builds. The check refuses a dependency lockfile
change, a removed shipped file, or a review set the activation verifier would
reject. It never stages or activates anything.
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
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACK = HERE / 'pack-cloud-release.py'
STAGE = HERE / 'stage-cloud-release.py'
MAP_WORKSPACE = '/var/lib/yharness-cloud/Y Harness Projects'
MAP_REPOSITORY = '/var/lib/yharness-cloud/Y Harness Projects/y-harness-source'
MAX_FILES = 1000
MAX_ARCHIVE = 8 * 1024 * 1024
MAX_UNPACKED = 40 * 1024 * 1024


class CompatibilityError(Exception):
    """A candidate that the running Cloud release cannot accept."""


def load_producer():
    """Import the workflow's packager selection."""
    spec = importlib.util.spec_from_file_location('pack_cloud_release', PACK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def link_shipped(source, destination, producer):
    """Mirror only the shipped runtime files, with hardlinks."""
    for relative, origin, _ in producer.regular_files(source):
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(origin, target)
        except OSError:
            shutil.copy2(origin, target)


def configure_code_map(build):
    """Install the deployment-owned Code Map row in a hardlinked copy."""
    patch = build / 'packages/bundle/base/cordis.patch.yml'
    lines = patch.read_text(encoding='utf-8').splitlines(keepends=True)
    for index, line in enumerate(lines):
        if line.strip() != '- id: skill-compound':
            continue
        end = index + 1
        while end < len(lines) and not lines[end].startswith('    - '):
            end += 1
        if any('mapWorkspaceRoot:' in entry for entry in lines[index:end]):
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
    raise CompatibilityError('the Cloud build has no skill-compound row')


def compare(base, candidate):
    """Return the shipped paths added, changed, or removed between two builds."""
    producer = load_producer()
    base_files = {path: source for path, source, _ in producer.regular_files(base)}
    candidate_files = {path: source for path, source, _ in producer.regular_files(candidate)}

    def digest(path):
        value = hashlib.sha256()
        with path.open('rb') as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                value.update(chunk)
        return value.hexdigest()

    base_hashes = {path: (digest(source), source.stat().st_size) for path, source in base_files.items()}
    candidate_hashes = {
        path: (digest(source), source.stat().st_size) for path, source in candidate_files.items()
    }
    changed = sorted(
        path for path, value in candidate_hashes.items()
        if base_hashes.get(path) != value
    )
    removed = sorted(path for path in base_hashes if path not in candidate_hashes)
    return changed, removed


def preimages(base, paths):
    """Return size and digest for paths in the base build."""
    values = []
    for relative in paths:
        source = base / relative
        digest = hashlib.sha256()
        with source.open('rb') as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(chunk)
        values.append({'path': relative, 'size': source.stat().st_size, 'sha256': digest.hexdigest()})
    return values


def dry_stage(base, candidate, commit):
    """Ask the production stager for the exact review set and limits."""
    scratch = Path(tempfile.mkdtemp(prefix='yh-compat-'))
    try:
        root = scratch / 'opt'
        root.mkdir()
        base_copy = root / 'release-base-compatibility'
        candidate_copy = scratch / 'candidate'
        base_copy.mkdir()
        candidate_copy.mkdir()
        producer = load_producer()
        link_shipped(base, base_copy, producer)
        link_shipped(candidate, candidate_copy, producer)
        configure_code_map(base_copy)
        configure_code_map(candidate_copy)
        (candidate_copy / '.release-source-commit').write_text(commit + '\n', encoding='utf-8')
        result = subprocess.run(
            [sys.executable, '-B', str(STAGE), '--source', str(candidate_copy),
             '--base', base_copy.name, '--release', 'release-compatibility-probe',
             '--reviewed-commit', commit, '--root', str(root), '--dry-run'],
            capture_output=True, text=True, timeout=900, check=False,
        )
        if result.returncode != 0:
            raise CompatibilityError(result.stderr.strip() or 'the stager rejected the build')
        return json.loads(result.stdout)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-build-dir', required=True)
    parser.add_argument('--candidate-build-dir', required=True)
    parser.add_argument('--candidate-commit', required=True)
    parser.add_argument('--report')
    args = parser.parse_args(argv[1:])
    base = Path(args.base_build_dir).resolve()
    candidate = Path(args.candidate_build_dir).resolve()
    base_lock = (base / 'pnpm-lock.yaml').read_bytes()
    candidate_lock = (candidate / 'pnpm-lock.yaml').read_bytes()
    changed, removed = compare(base, candidate)
    plan = None
    error = None
    if removed:
        error = (
            'the activation protocol cannot verify removed files; '
            'the review set must add or replace files only')
        print(json.dumps(preimages(base, removed[:50]), sort_keys=True), file=sys.stderr)
    elif changed:
        try:
            plan = dry_stage(base, candidate, args.candidate_commit)
        except CompatibilityError as failure:
            error = str(failure)
    migration = [
        path for path in changed
        if path.startswith('packages/session/') or 'SESSION_FORMAT_VERSION' in path
    ]
    report = {
        'base_build': str(base),
        'candidate_build': str(candidate),
        'candidate_commit': args.candidate_commit,
        'base_lockfile_sha256': hashlib.sha256(base_lock).hexdigest(),
        'candidate_lockfile_sha256': hashlib.sha256(candidate_lock).hexdigest(),
        'dependencies_compatible': base_lock == candidate_lock,
        'changed_files': len(changed),
        'removed_files': len(removed),
        'changed_paths': changed[:50],
        'removed_paths': removed[:50],
        'removed_preimages': preimages(base, removed[:50]),
        'error': error,
        'migration_sensitive_changes': migration,
        'archive_bytes': plan['archive_bytes'] if plan else 0,
        'unpacked_bytes': plan['unpacked_bytes'] if plan else 0,
        'within_activation_limits': (
            error is None and base_lock == candidate_lock and not removed
            and (plan is None or (len(changed) <= MAX_FILES
                                  and plan['archive_bytes'] <= MAX_ARCHIVE
                                  and plan['unpacked_bytes'] <= MAX_UNPACKED))
        ),
    }
    text = json.dumps(report, indent=2, sort_keys=True) + '\n'
    if args.report:
        Path(args.report).write_text(text, encoding='utf-8')
    print(text, end='')
    return 0 if report['within_activation_limits'] else 1


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv))
    except (OSError, CompatibilityError) as error:
        print(f'cloud-release-compatibility: {error}', file=sys.stderr)
        sys.exit(1)
