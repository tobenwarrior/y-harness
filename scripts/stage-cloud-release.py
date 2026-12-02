#!/usr/bin/python3 -I
"""Stage a reviewed Y Harness build for the owner's in-app Cloud approval.

This is the preparation half of the Cloud release flow. It never activates,
restarts, or edits the running unit: it copies a full built tree into
`<root>/<release>`, writes the reviewed archive, and records the base, release
and digest in the two root-owned records the desktop approval dialog reads.

Trust rules:
  * the source tree must carry `.release-source-commit` equal to the reviewed
    commit passed on the command line;
  * the deployment Code Map configuration (`mapWorkspaceRoot` + `mapRepository`)
    must be present, because a build without it ships a broken Code Map;
  * archive limits match `scripts/vps-release.py` exactly.

Usage:
    stage-cloud-release.py --source BUILD --base BASE --release NAME \
        --reviewed-commit SHA [--root DIR] [--dry-run]

Exit status is 0 for a completed (or dry-run) stage, 1 for a rejected input.
"""

import fcntl
import hashlib
import io
import json
import os
import re
import shutil
import stat
import sys
import tarfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory, mkstemp

ROOT_DEFAULT = Path('/opt/yharness-cloud')
MANIFEST = '.desktop-release.json'
PENDING = '.desktop-release-pending.json'
ACTIVATION_JOURNAL = '.desktop-release-activation.json'
ARCHIVE = '.desktop-release.tar.gz'
REMOVAL_MANIFEST = '.desktop-release-removed.json'
MARKER = '.release-source-commit'
RELEASE = re.compile(r'release-[a-z0-9][a-z0-9-]{0,95}')
COMMIT = re.compile(r'[0-9a-f]{40}')
MAX_ARCHIVE = 8 * 1024 * 1024
MAX_ARTIFACT_BYTES = 40 * 1024 * 1024
MAX_REMOVAL_MANIFEST_BYTES = 64 * 1024
MAX_FILES = 1000
ROOTS = ('apps', 'packages', 'vendor', 'native')
GENERATED_CHUNK = re.compile(
    r'(?:apps/[a-z0-9-]+|packages/[a-z0-9-]+/[a-z0-9-]+)/lib/'
    r'[A-Za-z0-9_][A-Za-z0-9._-]*-[A-Za-z0-9_-]{8}[.]js')
SKIP_NAMES = {'.git', 'node_modules', '.cache'}
RELEASE_RECEIPTS = {
    '.desktop-release-approved.json', PENDING, '.desktop-release-verified.json',
    '.desktop-release-auto-failed.json', '.desktop-release-activation-timing.json',
}


class StagingError(Exception):
    """A rejected staging input."""


def parse_args(argv):
    """Parse the small explicit surface this helper supports."""
    options = {'root': ROOT_DEFAULT, 'dry_run': False, 'overlay': False, 'lock_held': False, 'defer_pending': False}
    names = {'--source': 'source', '--base': 'base', '--release': 'release',
             '--reviewed-commit': 'commit', '--root': 'root', '--removed': 'removed',
             '--expected-commit': 'expected_commit'}
    index = 1
    while index < len(argv):
        arg = argv[index]
        if arg == '--dry-run':
            options['dry_run'] = True
        elif arg == '--overlay':
            options['overlay'] = True
        elif arg == '--lock-held':
            options['lock_held'] = True
        elif arg == '--defer-pending':
            options['defer_pending'] = True
        elif arg in names:
            index += 1
            if index >= len(argv):
                raise StagingError(f'{arg} needs a value')
            options[names[arg]] = argv[index]
        else:
            raise StagingError(f'unknown argument: {arg}')
        index += 1
    for required in ('source', 'base', 'release'):
        if required not in options:
            raise StagingError(f'--{required} is required')
    if options['defer_pending'] and (not options['lock_held'] or not options['overlay']
                                     or 'expected_commit' not in options):
        raise StagingError('--defer-pending requires a locked overlay and its expected base commit')
    options['root'] = Path(options['root'])
    return options


def reviewed_commit(source, expected):
    """Return the reviewed commit, or reject a build that is not the reviewed one."""
    marker = source / MARKER
    if not marker.is_file():
        raise StagingError(f'the build has no {MARKER}; build it from a reviewed commit first')
    value = marker.read_text(encoding='utf-8').strip()
    if COMMIT.fullmatch(value) is None:
        raise StagingError(f'{MARKER} is not a full commit hash')
    if expected is not None and value != expected:
        raise StagingError(f'the build is {value}, not the reviewed {expected}')
    return value


def code_map_configured(root):
    """Require the deployment Code Map row, which a plain rebuild drops."""
    patch = root / 'packages/bundle/base/cordis.patch.yml'
    if not patch.is_file():
        raise StagingError('the build has no base bundle patch file')
    lines = patch.read_text(encoding='utf-8').splitlines()
    for index, line in enumerate(lines):
        if line.strip() != '- id: skill-compound':
            continue
        block = lines[index:index + 12]
        keys = {entry.split(':', 1)[0].strip() for entry in block if ':' in entry}
        missing = {'mapWorkspaceRoot', 'mapRepository'} - keys
        if missing:
            raise StagingError(
                'skill-compound is not configured for the Code Map; missing '
                + ', '.join(sorted(missing))
                + ' in packages/bundle/base/cordis.patch.yml')
        return
    raise StagingError('skill-compound has no row in the base bundle patch')


def fingerprint(path):
    """Identify one regular file by size and content hash."""
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return (path.stat().st_size, digest.digest())


def tree(root):
    """Map every tracked artifact path to its fingerprint."""
    found = {}
    for top in ROOTS:
        base = root / top
        if not base.is_dir():
            continue
        for current, directories, files in os.walk(base):
            directories[:] = [name for name in directories if name not in SKIP_NAMES]
            for name in files:
                path = Path(current) / name
                if path.is_symlink() or not path.is_file():
                    continue
                found[path.relative_to(root).as_posix()] = fingerprint(path)
    return found


def changed_files(source, base):
    """Return (added_or_changed, removed) artifact paths against the base."""
    source_tree = tree(source)
    base_tree = tree(base)
    changed = sorted(path for path, value in source_tree.items() if base_tree.get(path) != value)
    removed = sorted(path for path in base_tree if path not in source_tree)
    return changed, removed


def read_removed(path, base, changed):
    """Accept only absent-from-overlay build chunks with trusted base files."""
    if path is None:
        return []
    try:
        with Path(path).open('rb') as handle:
            data = handle.read(MAX_REMOVAL_MANIFEST_BYTES + 1)
        if len(data) > MAX_REMOVAL_MANIFEST_BYTES:
            raise StagingError('the removal list exceeds the size limit')
        entries = json.loads(data.decode('utf-8'))
    except (OSError, ValueError) as error:
        raise StagingError(f'cannot read the removal list: {error}') from error
    if not isinstance(entries, list) or len(entries) > MAX_FILES:
        raise StagingError('the removal list must be a bounded JSON array')
    seen = set()
    for entry in entries:
        if (not isinstance(entry, str) or GENERATED_CHUNK.fullmatch(entry) is None
                or entry in seen or entry in changed):
            raise StagingError('the removal list has an unexpected path')
        trusted_removal_target(base, entry)
        seen.add(entry)
    return sorted(seen)


def check_limits(paths, removed, unpacked_bytes, archive_bytes):
    """Reject a review set the activation helper would refuse."""
    if not paths:
        raise StagingError('the build does not differ from its base')
    if archive_bytes == 0:
        raise StagingError('the reviewed set is empty')
    if len(paths) + len(removed) > MAX_FILES:
        raise StagingError(f'the review set has more than {MAX_FILES} file changes')
    if archive_bytes > MAX_ARCHIVE:
        raise StagingError(f'the archive is {archive_bytes} bytes; at most {MAX_ARCHIVE} are allowed')
    if unpacked_bytes > MAX_ARTIFACT_BYTES:
        raise StagingError(f'the review set is {unpacked_bytes} bytes unpacked; at most {MAX_ARTIFACT_BYTES} are allowed')


def build_archive(source, paths, removal_manifest, destination):
    """Bind the replacement bytes and optional removal list to one digest."""
    digest = hashlib.sha256()
    with tarfile.open(destination, 'w:gz') as bundle:
        if removal_manifest:
            item = tarfile.TarInfo(REMOVAL_MANIFEST)
            item.size = len(removal_manifest)
            bundle.addfile(item, io.BytesIO(removal_manifest))
        for path in paths:
            bundle.add(source / path, arcname=path, recursive=False)
    with destination.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def link_tree(source, destination):
    """Mirror a release tree with hardlinks, falling back to copies.

    Links keep a multi-gigabyte base nearly free on a full host; replacement
    always unlinks first so a shared inode is never written through.
    """
    source = os.fspath(source)
    destination = os.fspath(destination)
    pending = [(source, destination, True)]
    while pending:
        current, target_dir, root = pending.pop()
        os.makedirs(target_dir, exist_ok=True)
        child_directories = []
        with os.scandir(current) as entries:
            for entry in entries:
                name = entry.name
                origin = entry.path
                target = os.path.join(target_dir, name)
                if entry.is_symlink():
                    # os.walk classifies a symlink-to-directory with its
                    # directories even when it does not follow it. Preserve
                    # that behavior: only root receipt files are excluded.
                    if root and name in RELEASE_RECEIPTS and not entry.is_dir():
                        continue
                    os.symlink(os.readlink(origin), target)
                elif entry.is_dir(follow_symlinks=False):
                    child_directories.append((origin, target, False))
                else:
                    if root and name in RELEASE_RECEIPTS:
                        continue
                    try:
                        os.link(origin, target)
                    except OSError:
                        shutil.copy2(origin, target)
        pending.extend(reversed(child_directories))


def sync_file(path):
    """Persist one newly written regular file without reading its contents."""
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def sync_directory(path):
    """Persist one directory's entries."""
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def sync_directory_tree(root):
    """Persist directory entries without rereading inherited hardlinked files."""
    for current, _, _ in os.walk(root, topdown=False):
        sync_directory(Path(current))


@contextmanager
def release_lock(root):
    """Serialize staging with approval via the activation lock file."""
    path = root / '.desktop-release.lock'
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise StagingError('another release operation is in progress') from error
        yield
    finally:
        os.close(descriptor)


def validate_staged(candidate, paths, commit):
    """Verify the files this run wrote are regular, owned, and not group-writable."""
    owner = os.geteuid()
    entries = [candidate, candidate / MARKER, candidate / ARCHIVE, candidate / MANIFEST]
    entries.extend(candidate / path for path in paths)
    for entry in entries:
        info = entry.lstat()
        if info.st_uid != owner or info.st_mode & 0o022:
            raise StagingError(f'the staged file has unsafe ownership or mode: {entry}')
    if not stat.S_ISDIR((candidate).lstat().st_mode):
        raise StagingError('the candidate is not a directory')
    for entry in entries[1:]:
        if not stat.S_ISREG(entry.lstat().st_mode):
            raise StagingError(f'the staged artifact is not a regular file: {entry}')
    if (candidate / MARKER).read_text(encoding='utf-8').strip() != commit:
        raise StagingError('the staged commit marker changed')


def require_real_parents(root, relative):
    """Reject a write whose directory path crosses a symlink in the clone."""
    current = root
    for part in PurePosixPath(relative).parts[:-1]:
        current /= part
        if current.is_symlink():
            raise StagingError(f'the candidate parent is a symlink: {current}')
        if current.exists() and not current.is_dir():
            raise StagingError(f'the candidate parent is not a directory: {current}')


def trusted_removal_target(root, relative):
    """Locate a regular, owner-controlled chunk without following symlinks."""
    require_real_parents(root, relative)
    target = root / relative
    try:
        info = target.lstat()
    except OSError as error:
        raise StagingError('the removal list cannot locate a release file') from error
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise StagingError('the removal list names an untrusted release file')
    return target


def move_unpublished_candidate(candidate, staging, commit, record):
    """Move a trusted unused attempt aside for a fresh build from attested inputs."""
    validate_staged(candidate, (), commit)
    for name in RELEASE_RECEIPTS - {'.desktop-release-verified.json'}:
        receipt = candidate / name
        if receipt.exists() or receipt.is_symlink():
            raise StagingError('the existing candidate carries an activation receipt')
    verification = candidate / '.desktop-release-verified.json'
    if verification.exists() or verification.is_symlink():
        info = verification.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise StagingError('the existing verification receipt is untrusted')
    manifest = candidate / MANIFEST
    archive = candidate / ARCHIVE
    if manifest.stat().st_size > 4096 or not 0 < archive.stat().st_size <= MAX_ARCHIVE:
        raise StagingError('the existing candidate records exceed their limits')
    try:
        saved = json.loads(manifest.read_text(encoding='utf-8'))
    except ValueError as error:
        raise StagingError('the existing candidate manifest is invalid') from error
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    if saved != {**record, 'sha256': digest}:
        raise StagingError('the existing candidate manifest does not match this stage request')
    os.replace(candidate, staging)


def stage_candidate(source, base, candidate, paths, removed, commit, archive, record,
                    defer_pending=False):
    """Build the candidate beside its final path, then publish it atomically."""
    staging = candidate.with_name(f'.{candidate.name}.staging')
    existing = candidate.exists() or candidate.is_symlink()
    if existing and not defer_pending:
        raise StagingError(f'{candidate} already exists; remove the previous candidate first')
    if staging.exists() or staging.is_symlink():
        info = staging.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise StagingError('the previous scratch directory is untrusted')
        shutil.rmtree(staging)
    if existing:
        try:
            move_unpublished_candidate(candidate, staging, commit, record)
            shutil.rmtree(staging)
        except OSError as error:
            raise StagingError(f'cannot rebuild the unpublished candidate: {error}') from error
    try:
        link_tree(base, staging)
        for path in removed:
            trusted_removal_target(staging, path).unlink()
        for path in paths:
            require_real_parents(staging, path)
            target = staging / path
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists() or target.is_symlink():
                target.unlink()
            shutil.copy2(source / path, target)
            sync_file(target)
        # Replace, never write through, a marker or archive hardlinked from base.
        marker = staging / MARKER
        if marker.exists() or marker.is_symlink():
            marker.unlink()
        marker.write_text(commit + '\n', encoding='utf-8')
        os.chmod(marker, 0o644)
        sync_file(marker)
        staged_archive = staging / ARCHIVE
        staged_archive_temporary = staging / f'.{ARCHIVE}.{os.getpid()}'
        shutil.copy2(archive, staged_archive_temporary)
        if hashlib.sha256(staged_archive_temporary.read_bytes()).hexdigest() != record['sha256']:
            raise StagingError('the staged archive changed while copying')
        sync_file(staged_archive_temporary)
        os.replace(staged_archive_temporary, staged_archive)
        code_map_configured(staging)
        write_record(staging / MANIFEST, record)
        sync_directory_tree(staging)
        os.replace(staging, candidate)
        sync_directory(candidate.parent)
        validate_staged(candidate, paths, commit)
    except (OSError, StagingError) as error:
        shutil.rmtree(staging, ignore_errors=True)
        shutil.rmtree(candidate, ignore_errors=True)
        if isinstance(error, StagingError):
            raise
        raise StagingError(f'cannot stage the candidate: {error}') from error


def write_record(path, record):
    """Durably replace one root-owned JSON record, never half-written."""
    descriptor, temporary_name = mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as output:
            output.write(json.dumps(record, sort_keys=True) + '\n')
            output.flush()
            os.chmod(temporary, 0o644)
            if os.geteuid() == 0:
                os.chown(temporary, 0, 0)
            os.fsync(output.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


def run(argv):
    """Validate, stage, and report; activation stays with the owner."""
    options = parse_args(argv)
    source = Path(options['source']).resolve()
    root = options['root'].resolve()
    base_name = options['base']
    release = options['release']
    if RELEASE.fullmatch(base_name) is None or RELEASE.fullmatch(release) is None:
        raise StagingError('release names must look like release-<lowercase-id>')
    if base_name == release:
        raise StagingError('the release must differ from its base')
    base = root / base_name
    if not base.is_dir():
        raise StagingError(f'the base release is missing: {base}')
    if not options['dry_run'] and not os.access(root, os.W_OK):
        raise StagingError(f'the staging root is not writable: {root}')
    commit = reviewed_commit(source, options['commit'])
    if options['overlay']:
        # Overlay trees carry only the reviewed changes; base files stay intact.
        changed = sorted(tree(source))
        removed = read_removed(options.get('removed'), base, set(changed))
    else:
        if options.get('removed') is not None:
            raise StagingError('--removed is only valid with --overlay')
        code_map_configured(source)
        changed, removed = changed_files(source, base)
        if removed:
            raise StagingError('the activation protocol cannot verify removed files in a full-tree review')

    with TemporaryDirectory(prefix='yh-stage-') as scratch:
        archive = Path(scratch) / ARCHIVE
        removal_manifest = json.dumps(removed, separators=(',', ':')).encode('utf-8') if removed else b''
        unpacked_bytes = len(removal_manifest) + sum((source / path).stat().st_size for path in changed)
        reserve = 256 * 1024 * 1024 + 2 * unpacked_bytes
        free = shutil.disk_usage(root).free
        if not options['dry_run'] and free < reserve:
            raise StagingError(f'the staging root needs {reserve} bytes free; {free} available')
        digest = build_archive(source, changed, removal_manifest, archive)
        check_limits(changed, removed, unpacked_bytes, archive.stat().st_size)
        record = {'base': base_name, 'release': release, 'sha256': digest}
        plan = {
            'state': 'dry-run' if options['dry_run'] else 'staged',
            'commit': commit,
            'base': base_name,
            'release': release,
            'sha256': digest,
            'files': len(changed),
            'removed': len(removed),
            'archive_bytes': archive.stat().st_size,
            'unpacked_bytes': unpacked_bytes,
            'candidate': str(root / release),
        }
        if options['dry_run']:
            plan['records'] = {MANIFEST: record, PENDING: record}
            print(json.dumps(plan, indent=2, sort_keys=True))
            return 0
        candidate = root / release
        def publish():
            activation = root / ACTIVATION_JOURNAL
            if activation.exists() or activation.is_symlink():
                raise StagingError('Cloud activation recovery is pending')
            if (root / PENDING).exists() or (root / PENDING).is_symlink():
                raise StagingError('a release is already waiting for approval')
            expected = options.get('expected_commit')
            if expected is not None:
                marker = base / MARKER
                try:
                    current = marker.read_text(encoding='utf-8').strip()
                except OSError as error:
                    raise StagingError(f'the running base has no commit marker: {error}') from error
                if current != expected:
                    raise StagingError('the running base changed during verification')
            stage_candidate(source, base, candidate, changed, removed, commit, archive, record,
                            defer_pending=options['defer_pending'])
            if not options['defer_pending']:
                write_record(root / PENDING, record)

        if options['lock_held']:
            publish()
        else:
            with release_lock(root):
                publish()
        plan['candidate'] = str(candidate)
        plan['pending'] = str(root / PENDING)
        print(json.dumps(plan, indent=2, sort_keys=True))
        return 0


if __name__ == '__main__':
    try:
        sys.exit(run(sys.argv))
    except StagingError as error:
        print(f'stage-cloud-release: {error}', file=sys.stderr)
        sys.exit(1)
