#!/usr/bin/python3 -I
"""Discover, verify, and stage a published Y Harness Cloud candidate.

Runs from a fixed server-side timer as root, but never runs build code and
never activates anything. It downloads one immutable candidate release that CI
published, verifies the reviewed commit, the archive digest, the base release,
and the pending slot, preserves deployment-local Code Map configuration, and
then hands the tree to `stage-cloud-release.py`, which writes the records the
in-app approval dialog reads.

The verified stage receipt binds automatic eligibility to the exact staged digest.
"""

import fcntl
import hashlib
import http.client
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager
from datetime import timezone
from email.utils import parsedate_to_datetime
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

ROOT_DEFAULT = Path('/opt/yharness-cloud')
UNIT = 'yharness-cloud.service'
MANIFEST = '.desktop-release.json'
PENDING = '.desktop-release-pending.json'
ARCHIVE = '.desktop-release.tar.gz'
VERIFIED = '.desktop-release-verified.json'
STAGING_STATUS = '.desktop-release-staging-status.json'
OVERLAY_MANIFEST = '.release-overlays.json'
SOURCE_LINEAGE = '.release-source-lineage.json'
OPERATOR_OVERLAYS = (
    'packages/client/ui-compound-update/lib/client.js',
    'packages/skill/skill-compound/lib/index.js',
    'packages/bundle/base/cordis.patch.yml',
)
RELEASE = re.compile(r'release-[a-z0-9][a-z0-9-]{0,95}')
TAG_PREFIX = 'cloud-candidate-'
DIGEST = re.compile(r'[0-9a-f]{64}')
REPOSITORY = re.compile(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+')
COMMIT = re.compile(r'[0-9a-f]{40}')
ROOTS = ('apps', 'packages', 'vendor', 'native')
GENERATED_CHUNK = re.compile(
    r'(?:apps/[a-z0-9-]+|packages/[a-z0-9-]+/[a-z0-9-]+)/lib/'
    r'[A-Za-z0-9_][A-Za-z0-9._-]*-[A-Za-z0-9_-]{8}[.]js')
SKIP_NAMES = {
    '.artifacts', '.cache', '.dsh-build', '.git', '.pnpm-store', '.turbo',
    '__tests__', 'benchmarks', 'coverage', 'docs', 'fixtures', 'node_modules',
    'snapshots', 'src', 'test', 'tests',
}
EXCLUDED_APPS = {'desktop'}
EXCLUDED_SUFFIXES = (
    '.cpp', '.cts', '.d.ts', '.gni', '.h', '.map', '.md', '.mdx', '.mjs.map',
    '.mts', '.ps1', '.pyc', '.sh', '.spec.js', '.spec.mjs', '.spec.ts', '.spec.tsx',
    '.test.js', '.test.mjs', '.test.ts', '.test.tsx', '.ts', '.tsbuildinfo', '.tsx',
)
SHIPPED_SUFFIXES = {
    '.avif', '.bin', '.cjs', '.css', '.dat', '.dll', '.dylib', '.exe', '.gif',
    '.html', '.ico', '.jpeg', '.jpg', '.js', '.json', '.mjs', '.mp3', '.mp4',
    '.node', '.otf', '.png', '.py', '.so', '.svg', '.ttf', '.wasm', '.wav',
    '.webm', '.webmanifest', '.webp', '.woff', '.woff2', '.yaml', '.yml',
}
EXCLUDED_FILENAMES = {
    'eslint.config.js', 'playwright.config.js', 'tsdown.config.js', 'tsup.config.js',
    'vite.config.js', 'vitest.config.js',
}
TRUSTED_REF = 'refs/heads/codex/cloud-migration-release-20261125'
MANIFEST_KEYS = {
    'version', 'commit', 'ref', 'release', 'sha256', 'repository', 'workflow', 'run', 'lockfile',
}
SOURCE_REF = re.compile(r'refs/heads/[A-Za-z0-9._/-]+')
MAX_ARCHIVE = 512 * 1024 * 1024
MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024
MAX_FILES = 20000
DOWNLOAD_RETRIES = 1
RATE_LIMIT_FALLBACK_SECONDS = 60


class CandidateError(Exception):
    """A rejected candidate; staging stops without writing anything."""


class StateError(CandidateError):
    """A state the job skips rather than fails: nothing to stage."""


def url_origin(url):
    """Return the URL origin used to keep credentials on the API host only."""
    try:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme.lower() not in ('http', 'https') or parsed.hostname is None:
            return None
        port = parsed.port
    except ValueError:
        return None
    if port is None:
        port = 443 if parsed.scheme.lower() == 'https' else 80
    return parsed.scheme.lower(), parsed.hostname.lower(), port


def safe_error(error):
    """Describe a network error without exposing URLs, headers, or tokens."""
    if isinstance(error, urllib.error.HTTPError):
        return f'HTTP {error.code}'
    if isinstance(error, urllib.error.URLError):
        return 'network error'
    if isinstance(error, OSError):
        return 'I/O error'
    return 'request error'


def header_value(headers, name):
    """Return one response header case-insensitively without exposing its value."""
    if headers is None:
        return None
    for key, value in headers.items():
        if str(key).lower() == name.lower():
            return str(value).strip()
    return None


def retry_after_time(value, now):
    """Return a Retry-After timestamp, or None for an invalid header."""
    if value is None:
        return None
    if re.fullmatch(r'[0-9]{1,15}', value):
        return now + int(value)
    try:
        parsed = parsedate_to_datetime(value)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    except (TypeError, ValueError, OverflowError, IndexError):
        return None


def secondary_rate_limit(error):
    """Recognize GitHub's secondary-limit message on an otherwise ambiguous 403."""
    if error.fp is None:
        return False
    try:
        data = json.loads(error.read(4096))
    except (OSError, ValueError, http.client.HTTPException):
        return False
    message = data.get('message') if isinstance(data, dict) else None
    return isinstance(message, str) and 'secondary rate limit' in message.lower()


def rate_limit_retry_at(error, now=None):
    """Return the next safe retry timestamp for a trusted GitHub rate response."""
    now = time.time() if now is None else now
    code = getattr(error, 'code', None)
    headers = getattr(error, 'headers', None)
    remaining = header_value(headers, 'X-RateLimit-Remaining')
    retry_after = retry_after_time(header_value(headers, 'Retry-After'), now)
    if code != 429 and not (code == 403 and (remaining == '0' or retry_after is not None
                                            or secondary_rate_limit(error))):
        return None
    candidates = []
    if retry_after is not None:
        candidates.append(retry_after)
    reset = header_value(headers, 'X-RateLimit-Reset') if remaining == '0' else None
    if reset is not None and re.fullmatch(r'[0-9]{1,15}', reset):
        candidates.append(int(reset))
    if not candidates:
        return math.ceil(now + RATE_LIMIT_FALLBACK_SECONDS)
    retry_at = math.ceil(max(candidates))
    return retry_at if retry_at > int(now) else math.ceil(now + RATE_LIMIT_FALLBACK_SECONDS)


def read_staging_status(root):
    """Read the root-owned, sanitized retry or rejection record when present."""
    path = root / STAGING_STATUS
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    except OSError as error:
        raise CandidateError(f'cannot inspect the staging status: {error}') from error
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_mode & 0o022 or info.st_size > 1024):
        raise CandidateError('the staging status is not owner-controlled')
    try:
        record = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise CandidateError(f'the staging status is invalid: {error}') from error
    if not isinstance(record, dict) or type(record.get('version')) is not int \
            or record['version'] != 1:
        raise CandidateError('the staging status is invalid')
    if set(record) == {'version', 'state', 'reason', 'retryAt'} and (
            record['state'] == 'waiting' and record['reason'] == 'github-rate-limit'
            and type(record['retryAt']) is int and 0 < record['retryAt'] < 2**53):
        return record
    if (set(record) == {'version', 'state', 'reason'}
            and record['state'] == 'rejected'
            and record['reason'] == 'deployment-owned-package'):
        return record
    raise CandidateError('the staging status is invalid')


def write_staging_status_record(root, record, failure, dry_run=False):
    """Publish one sanitized staging record atomically unless this is a dry run."""
    if dry_run:
        return
    path = root / STAGING_STATUS
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=root,
                                         prefix=f'.{STAGING_STATUS}.', delete=False) as output:
            temporary = Path(output.name)
            output.write(json.dumps(record, sort_keys=True) + '\n')
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o644)
        if os.geteuid() == 0:
            os.chown(temporary, 0, 0)
        os.replace(temporary, path)
    except OSError as error:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise CandidateError(f'cannot record {failure}: {error}') from error


def write_staging_status(root, retry_at, dry_run=False):
    """Publish one sanitized rate-limit wait record atomically unless this is a dry run."""
    write_staging_status_record(
        root,
        {'version': 1, 'state': 'waiting', 'reason': 'github-rate-limit',
         'retryAt': int(retry_at)},
        'the GitHub rate-limit wait',
        dry_run,
    )


def write_deployment_owned_rejection(root, dry_run=False):
    """Publish the fixed deployment-owned-package rejection without candidate details."""
    write_staging_status_record(
        root,
        {'version': 1, 'state': 'rejected', 'reason': 'deployment-owned-package'},
        'the deployment-owned-package rejection',
        dry_run,
    )


def clear_staging_status(root, dry_run=False):
    """Remove a completed wait record without following links."""
    if dry_run:
        return
    path = root / STAGING_STATUS
    if read_staging_status(root) is None:
        return
    try:
        path.unlink()
    except OSError as error:
        raise CandidateError(f'cannot clear the staging status: {error}') from error


def defer_for_staging_status(options):
    """Skip active waits and clear a stale retry or rejection record."""
    record = read_staging_status(options['root'])
    if record is None:
        return
    if record['state'] == 'rejected':
        clear_staging_status(options['root'], options['dry_run'])
        return
    now = int(time.time())
    if record['retryAt'] > now:
        raise StateError(f"waiting for GitHub rate limit until {record['retryAt']}")
    clear_staging_status(options['root'], options['dry_run'])


def record_rate_limit(options, error):
    """Persist a trusted GitHub rate-limit response and return its retry timestamp."""
    retry_at = rate_limit_retry_at(error)
    if retry_at is None:
        return None
    write_staging_status(options['root'], retry_at, options['dry_run'])
    return retry_at


def parse_args(argv):
    """Parse the fixed job's explicit surface."""
    options = {
        'root': ROOT_DEFAULT, 'tag_prefix': TAG_PREFIX, 'github_api': 'https://api.github.com',
        'attestation': 'off', 'dry_run': False, 'reviewed_ref': TRUSTED_REF,
    }
    names = {'--repository': 'repository', '--root': 'root', '--current-release': 'current',
             '--candidate-dir': 'candidate_dir', '--tag-prefix': 'tag_prefix',
             '--github-api': 'github_api', '--token-file': 'token_file',
             '--attestation': 'attestation', '--stage-script': 'stage_script',
             '--reviewed-ref': 'reviewed_ref'}
    index = 1
    while index < len(argv):
        arg = argv[index]
        if arg == '--dry-run':
            options['dry_run'] = True
        elif arg in names:
            index += 1
            if index >= len(argv):
                raise CandidateError(f'{arg} needs a value')
            options[names[arg]] = argv[index]
        else:
            raise CandidateError(f'unknown argument: {arg}')
        index += 1
    repository = options.get('repository')
    if repository is None:
        raise CandidateError('--repository is required')
    if REPOSITORY.fullmatch(repository) is None:
        raise CandidateError('--repository must be owner/name')
    if options['attestation'] not in ('off', 'required'):
        raise CandidateError('--attestation must be off or required')
    if SOURCE_REF.fullmatch(options['reviewed_ref']) is None:
        raise CandidateError('--reviewed-ref must name one branch')
    options['root'] = Path(options['root'])
    options['stage_script'] = Path(options.get('stage_script') or Path(__file__).with_name('stage-cloud-release.py'))
    return options


def current_release(root, override):
    """Return the release the running user unit serves, from its drop-ins."""
    if override is not None:
        if RELEASE.fullmatch(override) is None:
            raise CandidateError(f'not a release id: {override}')
        return override
    dropins = Path(f'/etc/systemd/user/{UNIT}.d')
    pattern = re.compile(r'/opt/yharness-cloud/(release-[a-z0-9-]+)/apps/cli/lib/bin\.js')
    try:
        files = sorted(dropins.glob('*.conf'))
    except OSError as error:
        raise CandidateError(f'cannot read the unit drop-ins: {error}') from error
    for path in reversed(files):
        try:
            text = path.read_text(encoding='utf-8')
        except OSError as error:
            raise CandidateError(f'cannot read {path}: {error}') from error
        for line in text.splitlines():
            if not line.strip().startswith('ExecStart='):
                continue
            match = pattern.search(line)
            if match is not None:
                return match.group(1)
    raise CandidateError('cannot identify the running release from the unit drop-ins')


def api_request(options, path, accept='application/vnd.github+json'):
    """Read one GitHub API resource, rejecting non-loopback plain HTTP."""
    base = options['github_api'].rstrip('/')
    parsed = urllib.parse.urlparse(base)
    if parsed.scheme != 'https' and parsed.hostname not in ('127.0.0.1', 'localhost'):
        raise CandidateError('the GitHub API must use HTTPS')
    request = urllib.request.Request(base + path, headers={'Accept': accept})
    token = read_token(options)
    if token is not None:
        request.add_unredirected_header('Authorization', f'Bearer {token}')
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read()
    except urllib.error.HTTPError as error:
        with error:
            retry_at = record_rate_limit(options, error)
        if retry_at is not None:
            raise StateError(f'GitHub API rate limit; retry after {retry_at}') from error
        raise CandidateError(f'GitHub API request failed: {safe_error(error)}') from error
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise CandidateError(f'GitHub API request failed: {safe_error(error)}') from error


def api_get(options, path, accept='application/vnd.github+json'):
    """Read one JSON GitHub API resource."""
    try:
        return json.loads(api_request(options, path, accept))
    except ValueError as error:
        raise CandidateError(f'GitHub API response is not JSON: {error}') from error


def add_query(url, **values):
    """Return the URL with added query values, keeping any existing ones."""
    parsed = urllib.parse.urlsplit(url)
    marker = urllib.parse.urlencode(values)
    query = f'{parsed.query}&{marker}' if parsed.query else marker
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, parsed.fragment))


def api_bytes(options, path):
    """Read one raw GitHub API resource."""
    return api_request(options, path, 'application/vnd.github.raw')


def read_token(options):
    """Read the deployment-local read token, when one is configured."""
    path = options.get('token_file')
    if path is None:
        return None
    try:
        return Path(path).read_text(encoding='utf-8').strip() or None
    except OSError as error:
        raise CandidateError(f'cannot read the GitHub token file: {error}') from error


def names_release(tag, tag_prefix, commit):
    """Return whether a candidate tag exactly names the release for this commit."""
    pattern = f'{re.escape(tag_prefix)}release-{commit[:12]}-[A-Za-z0-9._-]{{1,64}}'
    return re.fullmatch(pattern, tag) is not None


def listed_commit(release, tag_prefix):
    """Return the listing's full commit when its exact tag names that commit.

    A release target that is not a full commit, or a tag that does not name it,
    identifies no build before candidate.json is read.
    """
    target = release.get('target_commitish')
    tag = release.get('tag_name')
    if not isinstance(target, str) or COMMIT.fullmatch(target) is None:
        return None
    if not isinstance(tag, str) or not names_release(tag, tag_prefix, target):
        return None
    return target


def newest_candidate(options):
    """Return the newest published candidate from a request unique to this check.

    The per-check cache key keeps a cached release list from hiding a release
    published since the previous check.
    """
    path = add_query(f"/repos/{options['repository']}/releases",
                     per_page=50, _yharness_fresh=time.time_ns())
    releases = api_get(options, path)
    candidates = [
        release for release in releases
        if isinstance(release, dict) and str(release.get('tag_name', '')).startswith(options['tag_prefix'])
        and release.get('draft') is False and release.get('prerelease') is False
    ]
    if not candidates:
        raise StateError('no published candidate')
    candidates.sort(key=lambda release: release.get('created_at', ''), reverse=True)
    return candidates[0]


def discover(options, scratch, known_commit):
    """Read candidate metadata before downloading published artifacts.

    A listing with an exact tag and full target commit can identify the running
    build or support a source comparison before any asset downloads.
    """
    if options.get('candidate_dir') is not None:
        directory = Path(options['candidate_dir'])
        try:
            manifest = json.loads((directory / 'candidate.json').read_text(encoding='utf-8'))
            archive = Path(scratch) / 'candidate.tar.gz'
            shutil.copyfile(directory / 'candidate.tar.gz', archive)
            bundle = directory / 'candidate.attestation.json'
            bundle = Path(scratch) / bundle.name if bundle.is_file() else None
            if bundle is not None:
                shutil.copyfile(directory / 'candidate.attestation.json', bundle)
        except (OSError, ValueError) as error:
            raise CandidateError(f'cannot read the candidate directory: {error}') from error
        return 'local', manifest, archive, bundle, None, None, None
    newest = newest_candidate(options)
    tag = newest['tag_name']
    listed = listed_commit(newest, options['tag_prefix'])
    listed_scopes = None
    if listed is not None:
        if listed == known_commit:
            raise StateError('the running release already serves this commit')
        listed_scopes = newer_runtime_scopes(options, known_commit, listed)
        if not listed_scopes:
            raise StateError('the reviewed commit changes no runtime package')
    assets = {asset.get('name'): asset for asset in newest.get('assets', []) if isinstance(asset, dict)}
    names = ['candidate.json', 'candidate.tar.gz']
    if options['attestation'] == 'required':
        names.append('candidate.attestation.json')
    for name in names:
        if name not in assets:
            raise CandidateError(f"candidate {newest.get('tag_name')} has no {name}")
    manifest_path = download(options, assets['candidate.json'], Path(scratch) / 'candidate.json')
    try:
        manifest = json.loads(manifest_path.read_bytes())
    except ValueError as error:
        raise CandidateError(f'candidate manifest is not JSON: {error}') from error
    return tag, manifest, None, None, assets, listed, listed_scopes


def download_release_artifacts(options, assets, scratch):
    """Download the archive and optional attestation after metadata checks pass."""
    archive = download(options, assets['candidate.tar.gz'], Path(scratch) / 'candidate.tar.gz')
    bundle = None
    if 'candidate.attestation.json' in assets:
        bundle = download(options, assets['candidate.attestation.json'],
                          Path(scratch) / 'candidate.attestation.json')
    return archive, bundle


def download(options, asset, destination):
    """Stream one release asset to disk, bounded by the archive size limit."""
    url = asset.get('url')
    if not isinstance(url, str):
        raise CandidateError('release asset has no API url')
    if url_origin(url) != url_origin(options['github_api']):
        raise CandidateError('release asset URL does not match the GitHub API origin')
    token = read_token(options)
    for attempt in range(DOWNLOAD_RETRIES + 1):
        request_url = url if attempt == 0 else cache_busted_url(url, attempt)
        request = urllib.request.Request(request_url, headers={'Accept': 'application/octet-stream'})
        if token is not None:
            request.add_unredirected_header('Authorization', f'Bearer {token}')
        written = 0
        try:
            with urllib.request.urlopen(request, timeout=120) as response, destination.open('wb') as handle:
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > MAX_ARCHIVE:
                        raise CandidateError('candidate archive exceeds the size limit')
                    handle.write(chunk)
            return destination
        except urllib.error.HTTPError as error:
            with error:
                retry_at = record_rate_limit(options, error)
            if retry_at is not None:
                raise StateError(f'GitHub API rate limit; retry after {retry_at}') from error
            if error.code == 618 and attempt < DOWNLOAD_RETRIES:
                continue
            raise CandidateError(f'candidate download failed: {safe_error(error)}') from error
        except (urllib.error.URLError, OSError, ValueError) as error:
            raise CandidateError(f'candidate download failed: {safe_error(error)}') from error
    raise CandidateError('candidate download failed: retry limit reached')


def cache_busted_url(url, attempt):
    """Add a per-attempt query value so stale signed redirects are not reused."""
    return add_query(url, _yharness_cache=f'{time.time_ns()}-{attempt}')


def verify_manifest_metadata(options, tag, manifest):
    """Reject metadata that is not exactly this repository's reviewed build."""
    if not isinstance(manifest, dict) or set(manifest) != MANIFEST_KEYS:
        raise CandidateError('candidate manifest has unexpected fields')
    if manifest['version'] != 1:
        raise CandidateError('candidate manifest version is unsupported')
    if not isinstance(manifest['commit'], str) or COMMIT.fullmatch(manifest['commit']) is None:
        raise CandidateError('candidate commit is not a full hash')
    if not isinstance(manifest['sha256'], str) or DIGEST.fullmatch(manifest['sha256']) is None:
        raise CandidateError('candidate digest is not a sha256')
    if manifest['repository'] != options['repository']:
        raise CandidateError(f"candidate belongs to {manifest['repository']}, not {options['repository']}")
    if manifest['ref'] != options['reviewed_ref']:
        raise CandidateError('candidate was not built from the reviewed branch')
    if not isinstance(manifest['lockfile'], str) or DIGEST.fullmatch(manifest['lockfile']) is None:
        raise CandidateError('candidate lockfile digest is invalid')
    if RELEASE.fullmatch(str(manifest['release'])) is None:
        raise CandidateError('candidate release id is invalid')
    if manifest['workflow'] != 'cloud-release.yml':
        raise CandidateError('candidate was not built by cloud-release.yml')
    run = manifest['run']
    if not isinstance(run, str) or re.fullmatch(r'[A-Za-z0-9._-]{1,64}', run) is None:
        raise CandidateError('candidate run id is invalid')
    expected_release = f"release-{manifest['commit'][:12]}-{run}"
    if manifest['release'] != expected_release:
        raise CandidateError('candidate release id does not name its commit and run')
    if tag != 'local' and str(tag) != f"{options['tag_prefix']}{manifest['release']}":
        raise CandidateError('candidate tag does not match the configured prefix')


def verify_archive_digest(manifest, archive_path):
    """Require the archive to match the candidate manifest digest."""
    digest = hashlib.sha256()
    with archive_path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    if digest.hexdigest() != manifest['sha256']:
        raise CandidateError('candidate archive does not match its digest')


def verify_reviewed(options, manifest):
    """Require the candidate commit to be reachable from the reviewed branch."""
    branch = options['reviewed_ref'].removeprefix('refs/heads/')
    compare = api_get(options, f"/repos/{options['repository']}/compare/{manifest['commit']}...{branch}")
    if compare.get('status') not in ('ahead', 'identical'):
        raise CandidateError('candidate commit is not on the reviewed branch')


def running_commit(root, current):
    """Return the commit the running release records, or reject an unknown base."""
    marker = root / current / '.release-source-commit'
    try:
        value = marker.read_text(encoding='utf-8').strip()
    except OSError as error:
        raise CandidateError(f'the running release has no commit marker: {error}') from error
    if COMMIT.fullmatch(value) is None:
        raise CandidateError('the running release commit marker is invalid')
    return value


def scope_for(path):
    """Map a reviewed source path to the runtime package it changes."""
    parts = PurePosixPath(path).parts
    if not parts:
        return None
    if parts[0] == 'packages' and len(parts) >= 3:
        return '/'.join(parts[:3])
    if parts[0] == 'apps' and len(parts) >= 2 and parts[1] != 'desktop':
        return f'apps/{parts[1]}'
    if parts[0] == 'vendor' and len(parts) >= 2:
        return f'vendor/{parts[1]}'
    if parts[0] == 'native':
        return 'native'
    return None


def source_lineage(root, release, installed):
    """Read the operator's source mapping and keep local runtime packages out of overlays."""
    path = root / SOURCE_LINEAGE
    try:
        info = path.lstat()
    except FileNotFoundError:
        return installed, set()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_mode & 0o022 or info.st_size > 4096):
        raise CandidateError('the source lineage is not owner-controlled')
    try:
        data = json.loads(path.read_bytes())
        keys = {'version', 'release', 'installed', 'source', 'protected_scopes'}
        if (not isinstance(data, dict) or set(data) != keys
                or type(data['version']) is not int or data['version'] != 1):
            raise ValueError('invalid record')
        for key, pattern in [('release', RELEASE), ('installed', COMMIT), ('source', COMMIT)]:
            if not isinstance(data[key], str) or pattern.fullmatch(data[key]) is None:
                raise ValueError(f'invalid {key}')
        protected = data['protected_scopes']
        if (not isinstance(protected, list) or not protected
                or any(not isinstance(scope, str) or '..' in PurePosixPath(scope).parts
                       or scope_for(scope + '/file') != scope
                       for scope in protected)):
            raise ValueError('invalid protected runtime package')
    except (OSError, ValueError) as error:
        raise CandidateError(f'invalid source lineage: {error}') from error
    if release != data['release']:
        return installed, set(protected)
    if installed != data['installed']:
        raise CandidateError('the source lineage does not match the running release')
    return data['source'], set(protected)


def newer_runtime_scopes(options, running, candidate):
    """Return changed runtime packages for a candidate ahead of the running release."""
    compare = api_get(
        options,
        f"/repos/{options['repository']}/compare/{running}...{candidate}?per_page=300")
    status = compare.get('status')
    if status == 'identical':
        raise StateError('the running release already serves this commit')
    if status != 'ahead':
        raise StateError('the candidate is not newer than the running release')
    files = compare.get('files', [])
    if not isinstance(files, list) or len(files) >= 300:
        raise CandidateError(
            'the reviewed source diff reached the compare API file cap; '
            'refusing to infer a partial delta')
    scopes = set()
    for entry in files:
        if not isinstance(entry, dict):
            continue
        for key in ('filename', 'previous_filename'):
            scope = scope_for(str(entry.get(key, '')))
            if scope is not None:
                scopes.add(scope)
    return sorted(scopes)


def verify_dependencies(options, manifest, running, live_base):
    """Fail closed unless candidate, source base, and live base share one lockfile."""
    path = f"/repos/{options['repository']}/contents/pnpm-lock.yaml?ref="
    candidate_lock = api_bytes(options, path + manifest['commit'])
    if hashlib.sha256(candidate_lock).hexdigest() != manifest['lockfile']:
        raise CandidateError('candidate lockfile does not match its manifest')
    base_lock = api_bytes(options, path + running)
    if hashlib.sha256(base_lock).hexdigest() != manifest['lockfile']:
        raise CandidateError(
            'the candidate dependency lockfile differs from the running source; '
            'a portable file overlay cannot carry dependencies')
    try:
        live_lock = (live_base / 'pnpm-lock.yaml').read_bytes()
    except OSError as error:
        raise CandidateError(f'the running release has no lockfile: {error}') from error
    if hashlib.sha256(live_lock).hexdigest() != manifest['lockfile']:
        raise CandidateError(
            'the running release lockfile differs from the reviewed candidate; '
            'refusing a dependency overlay')


def verify_attestation(options, archive_path, bundle_path):
    """Verify the GitHub build attestation from the published bundle, without a token."""
    if options['attestation'] == 'off':
        return
    gh = shutil.which('gh')
    if gh is None:
        raise CandidateError('attestation is required but gh is not installed')
    if bundle_path is None or not Path(bundle_path).is_file():
        raise CandidateError('attestation is required but the candidate has no bundle')
    result = subprocess.run(
        [gh, 'attestation', 'verify', str(archive_path), '--repo', options['repository'],
         '--bundle', str(bundle_path),
         '--signer-workflow', f"{options['repository']}/.github/workflows/cloud-release.yml",
         '--source-digest', options['manifest_commit'], '--source-ref', options['manifest_ref'],
         '--deny-self-hosted-runners'],
        capture_output=True, text=True, timeout=60, check=False,
    )
    if result.returncode != 0:
        raise CandidateError('candidate attestation did not verify')


def read_bundle_patch(path):
    """Read the base bundle patch, or reject a tree that has none."""
    try:
        return path.read_text(encoding='utf-8').splitlines(keepends=True)
    except OSError as error:
        raise CandidateError(f'cannot read {path}: {error}') from error


def block_bounds(lines, identifier):
    """Return the [start, end) bounds of one `    - id:` block, or None."""
    for index, line in enumerate(lines):
        if line.rstrip('\n') != f'    - id: {identifier}':
            continue
        end = index + 1
        while end < len(lines) and not re.match(r'^    - (id|insert):', lines[end]):
            end += 1
        return index, end
    return None


def deployment_code_map(lines):
    """Return the deployment Code Map block, requiring both keys."""
    bounds = block_bounds(lines, 'skill-compound')
    if bounds is None:
        raise CandidateError('the running release has no skill-compound row')
    block = lines[bounds[0]:bounds[1]]
    text = ''.join(block)
    for key in ('mapWorkspaceRoot:', 'mapRepository:'):
        if key not in text:
            raise CandidateError(f'the running release does not configure {key[:-1]}')
    return block


def preserve_code_map(tree, base_lines):
    """Replace the candidate's Code Map row with the deployment's own row."""
    block = deployment_code_map(base_lines)
    patch = tree / 'packages/bundle/base/cordis.patch.yml'
    if not patch.is_file():
        return  # untouched base row stays authoritative
    lines = read_bundle_patch(patch)
    bounds = block_bounds(lines, 'skill-compound')
    if bounds is not None:
        merged = lines[:bounds[0]] + block + lines[bounds[1]:]
    else:
        insert_at = next((index for index, line in enumerate(lines) if line.rstrip('\n') == '    - id: tool-skill'), len(lines))
        merged = lines[:insert_at] + block + lines[insert_at:]
    patch.write_text(''.join(merged), encoding='utf-8')


def in_scope(path, scopes):
    """Return whether a path belongs to a reviewed runtime package."""
    return any(path == scope or path.startswith(scope + '/') for scope in scopes)


def overlay_from_archive(archive_path, base, overlay, scopes):
    """Write only entries that differ from the base, with the activation path rules."""
    seen = set()
    total = 0
    with tarfile.open(archive_path, mode='r:gz') as bundle:
        for item in bundle:
            path = PurePosixPath(item.name)
            if (path.is_absolute() or not path.parts or '..' in path.parts
                    or path.parts[0] not in ROOTS + ('.release-source-commit',)):
                raise CandidateError('candidate archive has an unexpected entry')
            if item.isdir():
                continue
            if not item.isfile() or path in seen or len(seen) >= MAX_FILES:
                raise CandidateError('candidate archive has an unexpected entry')
            if path.as_posix() != '.release-source-commit' and not in_scope(path.as_posix(), scopes):
                continue
            seen.add(path)
            extracted = bundle.extractfile(item)
            if extracted is None:
                raise CandidateError('candidate archive entry is unreadable')
            temporary = None
            try:
                with extracted, tempfile.NamedTemporaryFile(dir=overlay, delete=False) as handle:
                    temporary = Path(handle.name)
                    size = 0
                    for chunk in iter(lambda: extracted.read(1024 * 1024), b''):
                        size += len(chunk)
                        if size > MAX_ARCHIVE:
                            raise CandidateError('candidate archive entry exceeds the size limit')
                        handle.write(chunk)
                    os.chmod(temporary, 0o755 if item.mode & 0o111 else 0o644)
            except CandidateError:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
                raise
            base_file = base.joinpath(*path.parts)
            marker = path.as_posix() == '.release-source-commit'
            if (not marker and base_file.is_file() and not base_file.is_symlink()
                    and same_file(base_file, temporary, size)):
                temporary.unlink()
                continue
            target = overlay.joinpath(*path.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists() or target.is_symlink():
                target.unlink()
            os.replace(temporary, target)
            total += size
            if total > MAX_ARTIFACT_BYTES:
                raise CandidateError('candidate archive exceeds the unpacked limit')
    if '.release-source-commit' not in {path.as_posix() for path in seen}:
        raise CandidateError('candidate archive has no commit marker')
    return removed_files(base, seen, scopes)


def shipped(relative):
    """Return whether a built path belongs in the shipped Cloud runtime."""
    path = PurePosixPath(relative)
    if path.parts[0] == 'apps' and len(path.parts) > 1 and path.parts[1] in EXCLUDED_APPS:
        return False
    name = path.name
    if name in EXCLUDED_FILENAMES or name.startswith(('._', 'tsconfig.')) or name.endswith('.config.js'):
        return False
    if (relative == 'packages/skill/skill-compound/UPSTREAM.md'
            or (path.suffix == '.md' and path.is_relative_to('packages/skill/skill-compound/assets'))):
        return True
    if any(name.endswith(suffix) for suffix in EXCLUDED_SUFFIXES):
        return False
    return path.suffix.lower() in SHIPPED_SUFFIXES


def removed_files(base, seen, scopes):
    """Return reviewed-scope base files the candidate archive no longer carries."""
    removed = []
    archived = {path.as_posix() for path in seen}
    for top in ROOTS:
        root = base / top
        if not root.is_dir() or root.is_symlink():
            continue
        for current, directories, files in os.walk(root):
            directories[:] = [
                name for name in directories
                if name not in SKIP_NAMES and not (Path(current) / name).is_symlink()
            ]
            if top == 'apps' and Path(current) == root:
                directories[:] = [name for name in directories if name not in EXCLUDED_APPS]
            for name in files:
                source = Path(current) / name
                if source.is_symlink() or not source.is_file():
                    continue
                relative = source.relative_to(base).as_posix()
                if (shipped(relative) and in_scope(relative, scopes)
                        and relative not in archived):
                    removed.append(relative)
    return sorted(removed)


def same_file(left, right, size):
    """Return whether two regular files have identical bytes."""
    if left.stat().st_size != size or right.stat().st_size != size:
        return False
    with left.open('rb') as first, right.open('rb') as second:
        while True:
            chunk = first.read(1024 * 1024)
            if chunk != second.read(1024 * 1024):
                return False
            if not chunk:
                return True


def deployment_overlays(root):
    """Read the root-owned deployment overlay manifest, when present."""
    path = root / OVERLAY_MANIFEST
    if not path.exists():
        return {}
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise CandidateError('the deployment overlay manifest is not root-owned')
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise CandidateError(f'cannot read the deployment overlay manifest: {error}') from error
    if (not isinstance(value, dict) or value.get('version') != 1
            or not isinstance(value.get('files'), dict)):
        raise CandidateError('the deployment overlay manifest is invalid')
    result = {}
    for relative, digest in value['files'].items():
        item = PurePosixPath(relative)
        if (item.is_absolute() or '..' in item.parts or not item.parts
                or item.parts[0] not in ROOTS or not isinstance(digest, str)
                or DIGEST.fullmatch(digest) is None):
            raise CandidateError('the deployment overlay manifest has an unexpected path')
        result[item.as_posix()] = digest
    return result


def preserve_overlays(base, tree, overlays):
    """Copy unchanged deployment overlays into the reviewed set."""
    preserved = []
    for relative, digest in overlays.items():
        target = tree / relative
        if target.exists():
            continue
        source = base / relative
        if source.is_symlink() or not source.is_file():
            raise CandidateError(f'the deployment overlay is missing: {relative}')
        data = source.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise CandidateError(f'the deployment overlay changed: {relative}')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, 0o755 if source.stat().st_mode & 0o111 else 0o644)
        preserved.append(relative)
    return preserved


def preserve_operator_overlays(base, tree):
    """Keep the three receipt-verified operator-owned files from the base."""
    preserved = []
    for relative in OPERATOR_OVERLAYS:
        source = base / relative
        if source.is_symlink() or not source.is_file():
            raise CandidateError(f'the operator overlay is missing: {relative}')
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        target = tree / relative
        replaced = None
        if target.exists() or target.is_symlink():
            if target.is_file():
                replaced = hashlib.sha256(target.read_bytes()).hexdigest()
            target.unlink()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, 0o755 if source.stat().st_mode & 0o111 else 0o644)
        preserved.append({
            'path': relative,
            'sha256': digest,
            'bytes': len(data),
            'replaced_candidate_bytes': replaced is not None and replaced != digest,
        })
    return preserved


def overlay_paths(root):
    """List the regular files currently in an overlay tree."""
    found = []
    for current, directories, files in os.walk(root):
        for name in files:
            path = Path(current) / name
            if path.is_file():
                found.append(path.relative_to(root).as_posix())
    return found


def prepare(options, tag, manifest, archive, base, current, scopes):
    """Reduce the artifact to changed entries, restore deployment config, stage."""
    if not scopes:
        raise StateError('the reviewed commit changes no runtime package')
    stage_started = time.monotonic()
    with TemporaryDirectory(prefix='yh-candidate-') as scratch:
        scratch = Path(scratch)
        overlay = scratch / 'overlay'
        overlay.mkdir()
        overlays = deployment_overlays(options['root'])
        removed = overlay_from_archive(archive, base, overlay, scopes)
        removed = [path for path in removed if path not in overlays and path not in OPERATOR_OVERLAYS]
        preserved_operator = preserve_operator_overlays(base, overlay)
        preserved = preserve_overlays(base, overlay, overlays)
        if any(GENERATED_CHUNK.fullmatch(path) is None for path in removed):
            raise CandidateError(
                'the reviewed artifact removes files outside generated JavaScript chunks')
        preserve_code_map(overlay, read_bundle_patch(base / 'packages/bundle/base/cordis.patch.yml'))
        operator_paths = set(OPERATOR_OVERLAYS) | set(overlays)
        if all(path in operator_paths for path in overlay_paths(overlay)):
            raise StateError(
                'the candidate has no runtime change; only receipt-verified '
                'operator overlays would be preserved')
        command = [
            sys.executable, '-B', str(options['stage_script']),
            '--source', str(overlay), '--base', current, '--release', manifest['release'], '--overlay',
            '--reviewed-commit', manifest['commit'], '--root', str(options['root']),
            '--lock-held', '--expected-commit', options['expected_commit'],
        ]
        if removed:
            removal_manifest = scratch / 'removed.json'
            removal_manifest.write_text(json.dumps(removed, separators=(',', ':')), encoding='utf-8')
            command.extend(('--removed', str(removal_manifest)))
        if options['dry_run']:
            command.append('--dry-run')
        result = subprocess.run(command, capture_output=True, text=True, timeout=600, check=False)
        if result.returncode != 0:
            raise CandidateError(result.stderr.strip() or 'staging helper failed')
        report = json.loads(result.stdout)
        report['stage_duration_ms'] = max(0, round((time.monotonic() - stage_started) * 1000))
        report['preserved_overlays'] = preserved
        report['preserved_operator_overlays'] = preserved_operator
        report['reviewed_scopes'] = scopes
        return report


def record_verified_stage(root, manifest, report):
    """Publish receipt from successful attestation and staging under the release lock."""
    if report['release'] != manifest['release'] or report['commit'] != manifest['commit']:
        raise CandidateError('the stage report names a different build')
    path = root / manifest['release'] / VERIFIED
    record = {key: report[key] for key in ('base', 'release', 'sha256')}
    record.update({key: manifest[key] for key in ('commit', 'repository', 'ref')})
    record['version'] = 1
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                     prefix='.verified-', delete=False) as output:
        temp = Path(output.name)
        try:
            output.write(json.dumps(record, sort_keys=True) + '\n')
            output.flush()
            os.fsync(output.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


@contextmanager
def release_lock(root):
    """Hold the same lock approval uses for the whole verify-and-stage run."""
    path = root / '.desktop-release.lock'
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise StateError('another release operation is in progress') from error
        yield
    finally:
        os.close(descriptor)


def run(argv):
    """Discover, verify, and stage one candidate; activation stays with the owner."""
    options = parse_args(argv)
    root = options['root']
    if not root.is_dir():
        raise CandidateError(f'the staging root is missing: {root}')
    with release_lock(root):
        if (root / PENDING).exists():
            raise StateError('a release is already waiting for approval')
        defer_for_staging_status(options)
        current = current_release(root, options.get('current'))
        running = running_commit(root, current)
        source, protected = source_lineage(root, current, running)
        with TemporaryDirectory(prefix='yh-candidate-asset-') as scratch:
            tag, manifest, archive, bundle, assets, listed, listed_scopes = discover(
                options, scratch, source)
            verify_manifest_metadata(options, tag, manifest)
            if manifest['commit'] == source:
                raise StateError('the running release already serves this commit')
            scopes = (listed_scopes if listed == manifest['commit'] and listed_scopes is not None
                      else newer_runtime_scopes(options, source, manifest['commit']))
            if not scopes:
                raise StateError('the reviewed commit changes no runtime package')
            verify_reviewed(options, manifest)
            conflicts = protected.intersection(scopes)
            if conflicts:
                write_deployment_owned_rejection(options['root'], options['dry_run'])
                raise CandidateError('the candidate changes a deployment-owned package: '
                                     + ', '.join(sorted(conflicts)))
            if archive is None:
                archive, bundle = download_release_artifacts(options, assets, scratch)
            verify_archive_digest(manifest, archive)
            verify_dependencies(options, manifest, source, root / current)
            options['manifest_commit'] = manifest['commit']
            options['manifest_ref'] = manifest['ref']
            options['expected_commit'] = running
            verify_attestation(options, archive, bundle)
            report = prepare(options, tag, manifest, archive, root / current, current, scopes)
            if options['attestation'] == 'required' and not options['dry_run']:
                record_verified_stage(root, manifest, report)

        report.update({
            'candidate_tag': tag,
            'commit': manifest['commit'],
            'reviewed': True,
            'approval': 'pending in the Y Harness app',
        })
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0


if __name__ == '__main__':
    try:
        sys.exit(run(sys.argv))
    except StateError as error:
        print(f'cloud-release-candidate: skipped: {error}', file=sys.stderr)
        sys.exit(2)
    except CandidateError as error:
        print(f'cloud-release-candidate: rejected: {error}', file=sys.stderr)
        sys.exit(1)
