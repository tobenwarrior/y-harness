#!/usr/bin/python3 -I
"""Pack a built Y Harness tree as the immutable Cloud candidate archive.

The stager accepts only allowlisted regular files: directory headers, symlinks,
devices, and paths outside ``apps/ packages/ vendor/ native/`` are rejected.
This producer therefore walks those roots and writes one regular-file entry per
built file, plus the reviewed commit marker. Dependency directories are
excluded because the staged candidate inherits unchanged dependencies from its
base release; changed source and build output are what a candidate carries.

Usage:
    pack-cloud-release.py --output candidate.tar.gz --commit SHA [--root DIR]

The archive is deterministic: sorted entries, zero timestamps, and empty
ownership, so the same tree produces the same bytes and digest on every run.
"""

import argparse
import gzip
import hashlib
import json
import os
import re
import stat
import sys
import tarfile
from pathlib import Path, PurePosixPath

ROOTS = ('apps', 'packages', 'vendor', 'native')
MARKER = '.release-source-commit'
EXCLUDED_DIRECTORIES = {'.git', '.cache', 'node_modules'}
MAX_FILES = 50000
MAX_ARCHIVE = 512 * 1024 * 1024
MAX_UNPACKED = 2 * 1024 * 1024 * 1024
COMMIT = re.compile(r'[0-9a-f]{40}')


class PackError(Exception):
    """An input that cannot become a valid Cloud candidate."""


def parse_args(argv):
    """Parse the packager's fixed command line."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', default='.', help='built tree root')
    parser.add_argument('--output', required=True, help='archive to replace')
    parser.add_argument('--commit', required=True, help='reviewed commit')
    return parser.parse_args(argv[1:])


def reviewed_commit(root, expected):
    """Require the exact reviewed commit marker in the built tree."""
    marker = root / MARKER
    try:
        value = marker.read_text(encoding='utf-8').strip()
    except OSError as error:
        raise PackError(f'cannot read {MARKER}: {error}') from error
    if COMMIT.fullmatch(value) is None:
        raise PackError(f'{MARKER} is not a full commit hash')
    if value != expected:
        raise PackError(f'the build is {value}, not the reviewed {expected}')
    return value


def regular_files(root):
    """Yield (relative path, source path) for allowlisted regular files."""
    for top in ROOTS:
        base = root / top
        if not base.is_dir() or base.is_symlink():
            continue
        for current, directories, files in os.walk(base):
            directories[:] = sorted(
                name for name in directories
                if name not in EXCLUDED_DIRECTORIES and not (Path(current) / name).is_symlink()
            )
            for name in sorted(files):
                source = Path(current) / name
                relative = source.relative_to(root).as_posix()
                path = PurePosixPath(relative)
                if path.is_absolute() or '..' in path.parts or path.parts[0] not in ROOTS:
                    raise PackError(f'unexpected build path: {relative}')
                if source.is_symlink() or not source.is_file():
                    continue
                if stat.S_IMODE(source.stat().st_mode) & 0o111:
                    mode = 0o755
                else:
                    mode = 0o644
                yield relative, source, mode


def add_file(bundle, relative, source, mode):
    """Add one regular file with deterministic metadata."""
    size = source.stat().st_size
    info = tarfile.TarInfo(relative)
    info.size = size
    info.mode = mode
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = ''
    info.gname = ''
    with source.open('rb') as handle:
        bundle.addfile(info, handle)


def pack(root, output, commit):
    """Write the deterministic archive and return a summary."""
    root = root.resolve()
    output = output.resolve()
    files = list(regular_files(root))
    if len(files) + 1 > MAX_FILES:
        raise PackError(f'the build has {len(files)} files; at most {MAX_FILES - 1} are allowed')
    total = sum(source.stat().st_size for _, source, _ in files)
    if total > MAX_UNPACKED:
        raise PackError(f'the build is {total} bytes unpacked; the limit is {MAX_UNPACKED}')
    if not (root / 'apps/cli/lib/bin.js').is_file():
        raise PackError('the build has no apps/cli/lib/bin.js')
    marker = root / MARKER
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f'.{output.name}.{os.getpid()}')
    try:
        with temporary.open('wb') as raw, gzip.GzipFile(
                filename='', fileobj=raw, mode='wb', mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode='w') as bundle:
                add_file(bundle, MARKER, marker, 0o644)
                for relative, source, mode in files:
                    add_file(bundle, relative, source, mode)
        size = temporary.stat().st_size
        if size > MAX_ARCHIVE:
            raise PackError(f'the archive is {size} bytes; the limit is {MAX_ARCHIVE}')
        digest = hashlib.sha256()
        with temporary.open('rb') as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(chunk)
        os.replace(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)
    return {
        'archive': str(output),
        'archive_bytes': size,
        'commit': commit,
        'files': len(files) + 1,
        'sha256': digest.hexdigest(),
        'unpacked_bytes': total + marker.stat().st_size,
    }


def main(argv):
    """Pack one reviewed build, rejecting anything the stager cannot consume."""
    args = parse_args(argv)
    try:
        commit = reviewed_commit(Path(args.root), args.commit)
        summary = pack(Path(args.root), Path(args.output), commit)
    except (OSError, PackError) as error:
        print(f'pack-cloud-release: {error}', file=sys.stderr)
        return 1
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
