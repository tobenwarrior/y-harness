#!/usr/bin/python3 -I
"""Run a private Y Harness Cloud instance under a dedicated Linux account."""

import argparse
import errno
import fcntl
import grp
import http.client
import importlib.util
import os
import pwd
import re
import runpy
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path


ACCOUNT = 'yharness-cloud'
HOME = Path('/var/lib') / ACCOUNT
DATA = HOME / '.yharness-vps'
UNIT = 'yharness-cloud.service'
UNIT_PATH = Path('/etc/systemd/user') / UNIT
SYSTEM_UNIT_DIRECTORY = Path('/etc/systemd/system')
LINK_CLIENT = Path('scripts/vps-cloud-link.py')
LINK_SOCKET = '/run/yharness-cloud-link.sock'
LINK_SOCKET_UNIT = 'yharness-cloud-link.socket'
LINK_WORKER_UNIT = 'yharness-cloud-link@.service'
ADMISSION_SOURCE = Path('scripts/vps-admission-broker.py')
ADMISSION_EXECUTABLE = Path('/usr/local/lib/yharness-cloud/vps-admission-broker.py')
ADMISSION_DROPIN = UNIT_PATH.parent / (UNIT + '.d') / '20-release-admission.conf'
ADMISSION_SOCKETS = ('yharness-cloud-admission-control.socket', 'yharness-cloud-admission-host.socket')
NATIVE_CLOUD_PORT = 3080
BROWSER_INSTALLER = Path('scripts/setup-vps-browser.py')
BROWSER_ROSTER = '/var/lib/yharness-browser-roster/cloud/active.json'
VAULT_SOURCE = Path('scripts/vps-vault.py')
VAULT_EXECUTABLE = Path('/usr/local/sbin/yharness-vault')
SYSTEMCTL = ('/usr/bin/systemctl', '--system', '--no-pager', '--no-ask-password')
SYSTEM_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'}
CLI = Path('apps/cli/lib/bin.js')
BOT_IMAGE = 'localhost/yharness-vps-bot:24.04'
LOCK = Path('/run/lock/yharness-cloud-install.lock')
SAFE_PATH = re.compile(r'/[A-Za-z0-9_./-]+')
NOLOGIN = '/usr/sbin/nologin'


class AccountError(Exception):
    """Setup error that can be shown without exposing service credentials."""


def command(args, error, *, timeout=30):
    """Run a fixed operation without forwarding potentially private diagnostics."""
    try:
        result = subprocess.run(
            args, env=SYSTEM_ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True, timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError):
        raise AccountError(error) from None
    return result.stdout


def validate_port(port):
    """Accept a fixed non-privileged loopback port."""
    if not 1024 <= port <= 65535:
        raise AccountError('Choose an available port from 1024 to 65535.')


def service_unit(uid, node, release, port, *, isolated_browser=False):
    """Render the user unit for the dedicated account's rootless container cgroups."""
    if uid <= 0 or not all(SAFE_PATH.fullmatch(str(path)) for path in (node, release)):
        raise AccountError('Use absolute release and Node paths with letters, numbers, dots, underscores or hyphens.')
    validate_port(port)
    runtime = f'/run/user/{uid}'
    setup = Path(release) / 'scripts/setup-vps-account.py'
    browser_env = f'Environment="YH_VPS_BOT_BROWSER_ROSTER={BROWSER_ROSTER}"\n' if isolated_browser else ''
    return f"""[Unit]
Description=Y Harness Cloud
ConditionUser={ACCOUNT}

[Service]
Type=exec
WorkingDirectory={DATA}/workspace
Environment="HOME={HOME}"
Environment="YH_HOME={DATA}/state"
Environment="YH_MCP_BACKGROUND_STARTUP=1"
Environment="YH_VPS_SKIP_MISSED_SCHEDULES=1"
Environment="YH_VPS_BOT_ROOT={DATA}/bots"
Environment="YH_VPS_BOT_IMAGE={BOT_IMAGE}"
{browser_env}Environment="PATH={Path(node).parent}:/usr/local/bin:/usr/bin:/bin"
Environment="XDG_RUNTIME_DIR={runtime}"
Environment="DBUS_SESSION_BUS_ADDRESS=unix:path={runtime}/bus"
UMask=0077
ExecStartPre=/usr/bin/python3 -I "{setup}" check-runtime --node "{node}" --release "{release}"
ExecStart="{node}" "{Path(release) / CLI}" --profile web --no-open --host 127.0.0.1 --port {port}
StandardOutput=journal
StandardError=journal
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
""".encode()


def owner_link_units(owner_uid, cloud_uid, release):
    """Bind an owner-only local socket to a read-only, release-owned link worker."""
    if owner_uid <= 0 or cloud_uid <= 0 or owner_uid == cloud_uid:
        raise AccountError('Choose a regular SSH owner separate from the Cloud account.')
    setup = Path(release) / 'scripts/setup-vps-account.py'
    if not SAFE_PATH.fullmatch(str(setup)):
        raise AccountError('Use an administrator-owned release path for the Cloud link worker.')
    listener = f"""[Unit]
Description=Y Harness Cloud owner connection

[Socket]
ListenStream={LINK_SOCKET}
SocketUser={owner_uid}
SocketGroup=root
SocketMode=0600
Accept=yes
MaxConnections=4
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
"""
    worker = f"""[Unit]
Description=Y Harness Cloud owner launch link
PartOf={LINK_SOCKET_UNIT}

[Service]
Type=exec
User=root
ExecStart=/usr/bin/python3 -I "{setup}" link-worker --owner-uid {owner_uid} --cloud-uid {cloud_uid}
StandardInput=socket
StandardOutput=null
StandardError=journal
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
RestrictAddressFamilies=AF_UNIX
LimitCORE=0
UMask=0077
RuntimeMaxSec=10s
"""
    return {LINK_SOCKET_UNIT: listener.encode(), LINK_WORKER_UNIT: worker.encode()}


def ensure_account():
    """Create or verify a locked account with a private primary group."""
    try:
        account = pwd.getpwnam(ACCOUNT)
    except KeyError:
        command([
            '/usr/sbin/useradd', '--system', '--add-subids-for-system', '--user-group',
            '--home-dir', str(HOME), '--create-home', '--shell', NOLOGIN, ACCOUNT,
        ], 'Could not create the Cloud service account and subordinate IDs.')
        account = pwd.getpwnam(ACCOUNT)
    group = grp.getgrnam(ACCOUNT)
    if (account.pw_uid <= 0 or account.pw_gid <= 0 or account.pw_gid != group.gr_gid
            or account.pw_dir != str(HOME) or account.pw_shell != NOLOGIN
            or set(os.getgrouplist(ACCOUNT, account.pw_gid)) != {account.pw_gid}
            or getattr(group, 'gr_mem', ())):
        raise AccountError('The existing Cloud account must have the dedicated home, locked shell, and private group.')
    status = command(['/usr/bin/passwd', '-S', ACCOUNT], 'Could not verify the Cloud password status.').split()
    if status[:2] != [ACCOUNT, 'L']:
        raise AccountError('Lock the Cloud service account password before setup.')
    return account


def private_directory(path):
    """Require private directory ownership under the Cloud account."""
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_gid != os.getgid()
            or info.st_mode & 0o077):
        raise AccountError('Cloud data directories must be owned by its dedicated account and private.')


def ensure_home():
    """Prepare Cloud directories from the unprivileged account that owns them."""
    info = HOME.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_gid != os.getgid():
        raise AccountError('The Cloud service account home has unexpected ownership.')
    if info.st_mode & 0o022:
        raise AccountError('The Cloud service account home permits writes by other users.')
    HOME.chmod(0o700)
    private_directory(DATA)
    for name in ('state', 'workspace', 'bots'):
        private_directory(DATA / name)


def trusted_path(value):
    """Require a preinstalled artifact inside a root-controlled path."""
    candidate = Path(value)
    if not candidate.is_absolute():
        raise AccountError('Use absolute paths for the installed release and Node executable.')
    path = candidate.resolve(strict=True)
    if not SAFE_PATH.fullmatch(str(path)):
        raise AccountError('The installed path contains characters unsupported by the Cloud unit.')
    for current in (path, *path.parents):
        info = current.stat()
        if info.st_uid != 0 or info.st_mode & 0o022:
            raise AccountError('Install the release and Node under administrator-owned directories before setup.')
    return path


def check_executable(path):
    """Require an executable that cannot add privileges when Cloud runs it."""
    mode = path.stat().st_mode
    if not stat.S_ISREG(mode) or not mode & 0o111 or mode & (stat.S_ISUID | stat.S_ISGID):
        raise AccountError('Cloud requires regular Node and Podman executables without elevated privileges.')
    try:
        os.getxattr(path, 'security.capability')
    except OSError as error:
        if error.errno in (errno.ENODATA, errno.ENOTSUP):
            return
        raise AccountError('Could not verify file capabilities for Node or Podman.') from None
    raise AccountError('Cloud requires Node and Podman executables without file capabilities.')


def cloud_environment(uid):
    """Use the same minimal environment for setup and Cloud account commands."""
    runtime = f'/run/user/{uid}'
    return [
        '/usr/bin/env', '-i',
        'HOME=' + str(HOME), 'PATH=/usr/local/bin:/usr/bin:/bin', 'LC_ALL=C',
        'XDG_RUNTIME_DIR=' + runtime, 'DBUS_SESSION_BUS_ADDRESS=unix:path=' + runtime + '/bus',
    ]


def cloud_command(uid, *args):
    """Run a command as the dedicated account."""
    return ['/usr/sbin/runuser', '-u', ACCOUNT, '--', *cloud_environment(uid), *args]


def cloud_systemctl(uid, *args):
    """Address the Cloud account's local systemd user manager."""
    return cloud_command(uid, '/usr/bin/systemctl', '--user', '--no-pager', '--no-ask-password', *args)


def prepare_cloud_runtime(uid, node, release):
    """Build and check Podman from the same mount namespace as the Web service."""
    command(cloud_command(
        uid, '/usr/bin/systemd-run', '--user', '--wait', '--pipe', '--collect', '--quiet',
        '--property=RuntimeMaxSec=890s', '--property=TimeoutStopSec=5s', '--property=UMask=0077',
        *cloud_environment(uid),
        '/usr/bin/python3', '-I', str(release / 'scripts/setup-vps-account.py'),
        'check-runtime', '--node', str(node), '--release', str(release), '--prepare-image',
    ), 'The Cloud prerequisites could not be prepared. Check the private Podman build log.', timeout=900)


def file_installed(path, content):
    """Accept only identical owner-controlled files at installer destinations."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022
            or info.st_nlink != 1 or info.st_size != len(content) or path.read_bytes() != content):
        raise AccountError('A different Cloud setup file already exists. Keep it and review this installation.')
    return True


def install_unit(path, content, *, mode=0o644):
    """Create a managed file atomically and keep existing identical files."""
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.yharness-cloud-') as pending:
        pending.write(content)
        pending.flush()
        os.fchmod(pending.fileno(), mode)
        os.fsync(pending.fileno())
        try:
            os.link(pending.name, path)
        except FileExistsError:
            if not file_installed(path, content):
                raise AccountError('The Cloud setup file changed during installation.') from None


def install_owner_link_client(release):
    """Install the existing Mac launch command under the SSH owner's UID."""
    uid = os.geteuid()
    if uid <= 0:
        raise AccountError('Install the Cloud launch helper as its SSH owner.')
    home = Path(pwd.getpwuid(uid).pw_dir)
    for path in (home, home / '.local', home / '.local/bin'):
        path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o022:
            raise AccountError('The SSH owner must control the Cloud helper directory.')
    install_unit(home / '.local/bin/yharness-vps', (release / LINK_CLIENT).read_bytes(), mode=0o700)


def prepare_owner_link(owner, cloud_uid, release):
    """Prepare the private launch command and root units without starting a listener."""
    units = owner_link_units(owner.pw_uid, cloud_uid, release)
    files = {SYSTEM_UNIT_DIRECTORY / name: content for name, content in units.items()}
    for path, content in files.items():
        file_installed(path, content)
    command([
        '/usr/sbin/runuser', '-u', owner.pw_name, '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C',
        '/usr/bin/python3', '-I', str(release / 'scripts/setup-vps-account.py'), 'install-link-client',
    ], 'Could not install the owner launch helper. Check for an existing ~/.local/bin/yharness-vps.')
    for path, content in files.items():
        install_unit(path, content)


def start_owner_link():
    """Enable only the root-managed owner link socket after Cloud is ready."""
    command([*SYSTEMCTL, 'daemon-reload'], 'Could not reload the owner Cloud connection units.')
    command([*SYSTEMCTL, 'enable', '--now', '--', LINK_SOCKET_UNIT], 'Could not start the owner Cloud connection.')


def admission_unit_files(source, account):
    """Render the protected socket and service units from the reviewed broker."""
    broker = runpy.run_path(str(source))
    return broker['admission_units'](account.pw_uid, account.pw_gid)


def prepare_release_admission(reviewed_release):
    """Install the broker before enabling admission for the next Cloud launch."""
    source = trusted_path(Path(reviewed_release) / ADMISSION_SOURCE)
    if not source.is_file():
        raise AccountError('Install a reviewed Cloud release admission broker first.')
    trusted_path(UNIT_PATH)
    account = pwd.getpwnam(ACCOUNT)
    units = admission_unit_files(source, account)
    files = {SYSTEM_UNIT_DIRECTORY / name: content for name, content in units.items()}
    files[ADMISSION_EXECUTABLE] = source.read_bytes()
    dropin = b'[Service]\nEnvironment="YH_CLOUD_WORK_ADMISSION=1"\n'
    for parent in (ADMISSION_EXECUTABLE.parent, ADMISSION_DROPIN.parent):
        trusted_path(parent.parent)
        parent.mkdir(mode=0o755, exist_ok=True)
        trusted_path(parent)
    for path, content in files.items():
        file_installed(path, content)
    file_installed(ADMISSION_DROPIN, dropin)
    for path, content in files.items():
        install_unit(path, content)
    command([*SYSTEMCTL, 'daemon-reload'], 'Could not load the Cloud release admission units.')
    command([*SYSTEMCTL, 'enable', '--now', '--', *ADMISSION_SOCKETS],
            'Could not start the Cloud release admission sockets.')
    install_unit(ADMISSION_DROPIN, dropin)
    command(cloud_systemctl(account.pw_uid, 'daemon-reload'), 'Could not prepare admission for the next Cloud launch.')


def process_uid(pid):
    """Get the kernel-reported owner of a running Cloud process."""
    try:
        return Path('/proc', pid).stat().st_uid
    except OSError:
        raise AccountError('The dedicated Cloud process ended before it could be checked.') from None


def installed_fragment(value):
    """Compare the installed unit and the manager's possibly aliased fragment path."""
    path = Path(value)
    return path.is_absolute() and path.resolve() == UNIT_PATH.resolve()


def live_invocation(uid, *, through_local_bus=False):
    """Get the active invocation through the account manager or the worker's local bus."""
    args = ('show', '--property=Id,FragmentPath,ActiveState,InvocationID,MainPID', '--', UNIT)
    if through_local_bus:
        query = ['/usr/bin/systemctl', '--user', '--no-pager', '--no-ask-password', f'--machine={ACCOUNT}@.host', *args]
    else:
        query = cloud_systemctl(uid, *args)
    raw = command(query, 'Could not check the dedicated Cloud service.')
    fields = dict(line.split('=', 1) for line in raw.splitlines() if '=' in line)
    invocation = fields.get('InvocationID', '')
    pid = fields.get('MainPID', '')
    if (fields.get('Id') != UNIT or fields.get('ActiveState') != 'active'
            or not installed_fragment(fields.get('FragmentPath', ''))
            or not re.fullmatch(r'[a-f0-9]{32}', invocation) or invocation == '0' * 32
            or not re.fullmatch(r'[1-9][0-9]{0,9}', pid) or uid <= 0 or process_uid(pid) != uid):
        raise AccountError('The dedicated Cloud service is not running.')
    return invocation, pid


def launch_url(uid, port, *, through_local_bus=False):
    """Read the private sign-in URL for the current Cloud process only."""
    validate_port(port)
    invocation, pid = live_invocation(uid, through_local_bus=through_local_bus)
    pattern = re.compile(rf'^yharness web: (http://127\.0\.0\.1:{port}/\?token=[A-Za-z0-9_-]{{43}})(?:\s|$)')
    log = command([
        '/usr/bin/journalctl', '--no-pager', '--output=cat', '--lines=1', f'--grep={pattern.pattern}',
        '_SYSTEMD_USER_UNIT=' + UNIT, '_SYSTEMD_INVOCATION_ID=' + invocation, f'_UID={uid}', '_PID=' + pid,
    ], 'The Cloud sign-in link could not be read from the system journal.')
    for line in reversed(log.splitlines()):
        match = pattern.match(line)
        if match is not None:
            if live_invocation(uid, through_local_bus=through_local_bus) != (invocation, pid):
                break
            return match[1]
    raise AccountError('The dedicated Cloud sign-in link is unavailable. Try again after startup.')


def link_peer_uid(connection):
    """Return the UID the Linux kernel recorded for the accepted socket."""
    credentials = struct.Struct('=iII')
    _pid, uid, _gid = credentials.unpack(connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, credentials.size))
    return uid


def send_owner_link(connection, owner_uid, cloud_uid):
    """Send the running Cloud process's link only to the configured SSH owner."""
    if owner_uid <= 0 or cloud_uid <= 0 or owner_uid == cloud_uid or link_peer_uid(connection) != owner_uid:
        raise AccountError('Cloud connection is unavailable for this SSH account.')
    connection.settimeout(2)
    link = launch_url(cloud_uid, NATIVE_CLOUD_PORT, through_local_bus=True)
    connection.sendall((link + '\n').encode('ascii'))


def runtime_prerequisites(node, release, prepare):
    """Check the real Web build, full Ubuntu sandbox, and rootless desktop prerequisites."""
    if os.geteuid() == 0 or pwd.getpwuid(os.getuid()).pw_name != ACCOUNT:
        raise AccountError('The Cloud runtime check must run as its dedicated account.')
    if prepare:
        ensure_home()
    if not (release / CLI).is_file() or not (release / 'apps/web/dist/index.html').is_file():
        raise AccountError('Provide a built Y Harness Web release.')
    sibling = release / 'scripts/setup-vps.py'
    spec = importlib.util.spec_from_file_location('yharness_setup_vps', sibling)
    if spec is None or spec.loader is None:
        raise AccountError('The release is missing its VPS installer.')
    vps = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(vps)
    env = vps.build_environment()
    env['PATH'] = f'{node.parent}:/usr/local/bin:/usr/bin:/bin'
    try:
        backend, _launcher = vps.sandbox_probe(release, node, env)
        if backend is None or (vps.ubuntu_2404() and backend != 'bubblewrap'):
            raise AccountError('Prepare the Linux sandbox on the VPS before running Cloud.')
        if prepare:
            vps.ensure_bot_image(DATA, release)
        else:
            vps.ensure_rootless_podman(Path('/usr/bin/podman'))
            vps.run(['/usr/bin/podman', 'image', 'exists', BOT_IMAGE], env=vps.podman_environment(), timeout=20)
    except vps.SetupError as error:
        raise AccountError(str(error)) from None


def assert_port_free(port):
    """Reject a conflicting listener before starting a new Cloud instance."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(('127.0.0.1', port))
        except OSError:
            raise AccountError('The Cloud loopback port is already in use.') from None


def wait_for_web(uid, port):
    """Wait until the current service authenticates its own printed launch link."""
    deadline = time.monotonic() + 50
    while time.monotonic() < deadline:
        client = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
        try:
            url = launch_url(uid, port)
            client.request('GET', url.partition(f':{port}')[2])
            response = client.getresponse()
            if response.status == 303 and (response.getheader('Set-Cookie') or '').startswith('dsh-auth-'):
                return
        except (AccountError, OSError, http.client.HTTPException):
            # A new process may still be binding or printing its sign-in link.
            pass
        finally:
            client.close()
        time.sleep(.5)
    raise AccountError('Dedicated Cloud could not sign in after starting. Check its private journal.')


def start_cloud(uid, port):
    """Enable boot startup after Web is ready and stop a failed first start."""
    state = command(cloud_systemctl(
        uid, 'show', '--property=ActiveState', '--value', '--', UNIT,
    ), 'Could not read the dedicated Cloud service state.').strip()
    if state not in ('active', 'inactive', 'failed'):
        raise AccountError('Wait until the dedicated Cloud service finishes its current transition.')
    running = state == 'active'
    if not running:
        assert_port_free(port)
    try:
        if not running:
            command(cloud_systemctl(uid, 'start', '--', UNIT), 'Could not start dedicated Cloud. Check its private journal.')
        wait_for_web(uid, port)
        command(cloud_systemctl(uid, 'enable', '--', UNIT), 'Could not enable Cloud to start at boot.')
    except BaseException:
        if not running:
            try:
                command(cloud_systemctl(uid, 'stop', '--', UNIT), 'Could not stop the failed Cloud start.')
            except AccountError as cleanup_error:
                print(cleanup_error, file=sys.stderr)
        raise


def prepare_cloud_computer(node, release, chromium, owner, cloud):
    """Provision the Browser worker and an empty Vault before the first Cloud start."""
    browser = trusted_path(release / BROWSER_INSTALLER)
    vault = trusted_path(release / VAULT_SOURCE).read_bytes()
    trusted_path(VAULT_EXECUTABLE.parent.parent)
    VAULT_EXECUTABLE.parent.mkdir(mode=0o755, exist_ok=True)
    trusted_path(VAULT_EXECUTABLE.parent)
    if file_installed(VAULT_EXECUTABLE, vault) and stat.S_IMODE(VAULT_EXECUTABLE.stat().st_mode) != 0o755:
        raise AccountError('The installed Vault command needs mode 0755 for Desktop access.')
    browser_command = ['/usr/bin/python3', '-I', str(browser)]
    command([
        *browser_command, 'install', '--chromium', str(chromium), '--node', str(node),
        '--cloud-uid', str(cloud.pw_uid), '--owner-roster', '--saved-logins',
    ], 'Could not install the isolated Browser. Check Chromium and the existing browser settings.')
    install_unit(VAULT_EXECUTABLE, vault, mode=0o755)
    command([
        '/usr/bin/python3', '-I', str(VAULT_EXECUTABLE), '--cloud-user', ACCOUNT,
        'initialize-cloud', '--owner', owner.pw_name,
    ], 'Could not initialize the Cloud Vault. Check the existing Vault owner and Cloud account.')
    command([*browser_command, 'activate'], 'Could not enable the isolated Browser sockets.')


def install(node, release, port, *, ssh_owner=None, chromium=None):
    """Prepare the separate account and start its loopback Cloud service."""
    if chromium is not None and ssh_owner is None:
        raise AccountError('Select the regular SSH owner with --owner when installing Browser and Vault.')
    node = trusted_path(node)
    release = trusted_path(release)
    if chromium is not None:
        chromium = trusted_path(chromium)
        check_executable(chromium)
    for executable in (node, trusted_path('/usr/bin/podman')):
        check_executable(executable)
    validate_port(port)
    if ssh_owner is not None and port != NATIVE_CLOUD_PORT:
        raise AccountError('Use port 3080 for the native Cloud workspace.')
    owner = None if ssh_owner is None else pwd.getpwnam(ssh_owner)
    if owner is not None and (owner.pw_uid <= 0 or owner.pw_name == ACCOUNT):
        raise AccountError('Choose a regular SSH owner separate from the Cloud account.')
    if owner is not None and not trusted_path(release / LINK_CLIENT).is_file():
        raise AccountError('Install the Cloud launch helper from the release first.')
    for path in (release / CLI, release / 'scripts/setup-vps.py', release / 'scripts/setup-vps-account.py',
                 release / 'apps/web/dist/index.html'):
        if not trusted_path(path).is_file():
            raise AccountError('Install the built Web release, Node, and Podman first.')
    account = ensure_account()
    unit = service_unit(account.pw_uid, node, release, port, isolated_browser=chromium is not None)
    installed = file_installed(UNIT_PATH, unit)
    # The administrator's working directory may be private.
    os.chdir('/')
    if owner is not None:
        prepare_owner_link(owner, account.pw_uid, release)
    command(['/usr/bin/loginctl', 'enable-linger', ACCOUNT], 'Could not enable the Cloud account to run without a login.')
    command([*SYSTEMCTL, 'start', f'user@{account.pw_uid}.service'], 'Could not start the Cloud user manager.')
    prepare_cloud_runtime(account.pw_uid, node, release)
    if chromium is not None and not installed:
        prepare_cloud_computer(node, release, chromium, owner, account)
    install_unit(UNIT_PATH, unit)
    command(cloud_systemctl(account.pw_uid, 'daemon-reload'), 'Could not reload the Cloud user unit configuration.')
    start_cloud(account.pw_uid, port)
    if owner is not None:
        start_owner_link()


@contextmanager
def installation_lock():
    """Serialize root operations that prepare the dedicated Cloud service and its mounts."""
    descriptor = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(descriptor, 'r+') as lock:
        info = os.fstat(lock.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077:
            raise AccountError('The dedicated Cloud setup lock has unexpected ownership.')
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def main():
    """Install, verify, or print the owner-only link for a dedicated Cloud service."""
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='action', required=True)
    for action in ('install', 'check-runtime'):
        choice = actions.add_parser(action)
        choice.add_argument('--node', type=Path, required=True)
        choice.add_argument('--release', type=Path, required=True)
        if action == 'install':
            choice.add_argument('--port', type=int, default=NATIVE_CLOUD_PORT)
            choice.add_argument('--owner', help='SSH account allowed to open the native Cloud workspace')
            choice.add_argument('--chromium', type=Path, help='trusted Chromium executable to install Browser and Vault')
        else:
            choice.add_argument('--prepare-image', action='store_true')
    actions.add_parser('prepare-release-admission').add_argument('--release', type=Path, required=True)
    actions.add_parser('status')
    actions.add_parser('url').add_argument('--port', type=int, default=NATIVE_CLOUD_PORT)
    actions.add_parser('install-link-client', help=argparse.SUPPRESS)
    worker = actions.add_parser('link-worker', help=argparse.SUPPRESS)
    worker.add_argument('--owner-uid', type=int, required=True)
    worker.add_argument('--cloud-uid', type=int, required=True)
    options = parser.parse_args()
    os.umask(0o077)
    try:
        if sys.platform != 'linux':
            raise AccountError('Dedicated Cloud setup requires Linux and systemd.')
        if options.action == 'check-runtime':
            runtime_prerequisites(options.node, options.release, options.prepare_image)
        elif options.action == 'install-link-client':
            install_owner_link_client(Path(__file__).resolve().parents[1])
        elif os.geteuid() != 0:
            raise AccountError('Run this Cloud administration command through sudo.')
        elif options.action == 'install':
            with installation_lock():
                install(options.node, options.release, options.port, ssh_owner=options.owner, chromium=options.chromium)
            print('Dedicated Cloud service enabled.')
        elif options.action == 'prepare-release-admission':
            with installation_lock():
                prepare_release_admission(options.release)
            print('Cloud release admission prepared for the next service launch.')
        elif options.action == 'link-worker':
            if options.cloud_uid != pwd.getpwnam(ACCOUNT).pw_uid:
                raise AccountError('The dedicated Cloud account changed.')
            os.chdir('/')
            with socket.fromfd(0, socket.AF_UNIX, socket.SOCK_STREAM) as connection:
                send_owner_link(connection, options.owner_uid, options.cloud_uid)
        elif options.action == 'url':
            os.chdir('/')
            print(launch_url(pwd.getpwnam(ACCOUNT).pw_uid, options.port))
        else:
            os.chdir('/')
            live_invocation(pwd.getpwnam(ACCOUNT).pw_uid)
            print('Dedicated Cloud service is running.')
    except AccountError as error:
        parser.exit(1, f'{error}\n')
    except KeyboardInterrupt:
        parser.exit(130, 'Dedicated Cloud setup interrupted.\n')
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        parser.exit(1, 'Dedicated Cloud setup could not finish. Check the release and Linux prerequisites privately.\n')


if __name__ == '__main__':
    main()
