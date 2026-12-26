"""Local desktop consent, application blocklist, and OS permission checks."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import threading
from typing import Literal

from ..core import desktop_auth, state
from ..contracts.errors import HostError


SystemPermission = Literal['screen', 'input']
DesktopOperation = Literal['targets', 'observe', 'control']
SYSTEM_REQUIREMENTS: dict[DesktopOperation, tuple[SystemPermission, ...]] = {
    'targets': ('screen',),
    'observe': ('screen',),
    'control': ('screen', 'input'),
}
SYSTEM_PERMISSION_CODES = {
    'SCREEN_PERMISSION_REQUIRED': 'screen',
    'INPUT_PERMISSION_REQUIRED': 'input',
}
BROWSER_BUNDLES = frozenset({
    'com.apple.safari', 'com.apple.safaritechnologypreview', 'com.google.chrome',
    'com.google.chrome.beta', 'com.google.chrome.dev', 'com.google.chrome.canary',
    'org.chromium.chromium', 'org.mozilla.firefox', 'org.mozilla.firefoxdeveloperedition',
    'org.mozilla.nightly', 'com.microsoft.edgemac', 'com.microsoft.edgemac.beta',
    'com.brave.browser', 'com.brave.browser.beta', 'company.thebrowser.browser',
    'com.vivaldi.vivaldi', 'com.operasoftware.opera', 'com.operasoftware.operagx',
    'com.kagi.kagimacos', 'app.zen-browser.zen', 'com.duckduckgo.macos.browser',
})


def is_browser(target):
    return target['bundleId'].lower() in BROWSER_BUNDLES


class SystemPermissionRequired(HostError):
    def __init__(self, missing: list[SystemPermission]):
        super().__init__(f'{missing[0].upper()}_PERMISSION_REQUIRED')
        self.missing = missing


def missing_system_permissions(operation: DesktopOperation, status) -> list[SystemPermission]:
    required = SYSTEM_REQUIREMENTS[operation]
    if not isinstance(status, dict) or any(type(status.get(f'{kind}Permission')) is not bool for kind in required):
        raise HostError('Application permission status unavailable')
    return [kind for kind in required if not status[f'{kind}Permission']]


def read_system_permissions(host):
    if not host:
        raise HostError('Application executor unavailable')
    return host.request('native.permissions')


def require_system_permissions(operation: DesktopOperation, status):
    missing = missing_system_permissions(operation, status)
    if missing:
        raise SystemPermissionRequired(missing)


def denied_system_permissions(error):
    if isinstance(error, SystemPermissionRequired):
        return error.missing
    if isinstance(error, HostError) and (kind := SYSTEM_PERMISSION_CODES.get(str(error))):
        return [kind]
    return []


class DesktopPermissionError(ValueError):
    pass


def web_preview():
    # The authenticated Vite proxy and the desktop worker both use a local bearer token.
    return bool(os.environ.get('MOMO_WEB_ORIGIN')) and not getattr(sys, 'frozen', False)


def trusted_renderer(origin: str | None, credential: str | None) -> bool:
    """Only the app renderer may use a desktop capability, even with a valid proxy token."""
    return origin == "momo://app" and desktop_auth.valid(credential)


def native_desktop():
    return sys.platform == 'darwin' and bool(os.environ.get('MOMO_DESKTOP_TOKEN')) and not web_preview()


class AppPermissions:
    def __init__(self, path=None):
        self.path = Path(path) if path is not None else None
        self.lock = threading.RLock()
        self.version = 0

    def file(self):
        return self.path or state.DATA_DIR / 'desktop-access.json'

    def _read(self):
        try:
            fd = os.open(self.file(), os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return {'granted': None, 'blocked': {}}
        with os.fdopen(fd, encoding='utf-8') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 65536:
                raise DesktopPermissionError('Invalid desktop permission store')
            data = json.load(stream)
        if (not isinstance(data, dict) or type(data.get('granted')) not in (type(None), bool)
                or type(data.get('browserGranted', False)) is not bool
                or not isinstance(data.get('blocked'), dict)):
            raise DesktopPermissionError('Invalid desktop permission store')
        return data

    def _update(self, change):
        with self.lock:
            data = self._read()
            if not change(data):
                return False
            path = self.file()
            path.parent.mkdir(parents=True, exist_ok=True)
            fd, file = tempfile.mkstemp(prefix='.desktop-access-', dir=path.parent)
            try:
                with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                    json.dump(data, stream, ensure_ascii=False)
                os.replace(file, path)
            finally:
                Path(file).unlink(missing_ok=True)
            self.version += 1
            return True

    def status(self):
        with self.lock:
            data = self._read()
            return {'granted': data.get('granted'), 'browserGranted': data.get('browserGranted', False), 'blocked': [
                {'bundleId': bundle_id, 'name': name} for bundle_id, name in sorted(data['blocked'].items())
            ]}

    def granted(self, plugin='computer'):
        try:
            with self.lock:
                return self._read().get('browserGranted' if plugin == 'browser' else 'granted') is True
        except (OSError, ValueError):
            return False

    def consent(self, granted, plugin='computer'):
        key = 'browserGranted' if plugin == 'browser' else 'granted'

        def change(data):
            if data.get(key) is granted:
                return False
            data[key] = granted
            return True
        return self._update(change)

    def block(self, bundle_id, name, blocked):
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}', bundle_id):
            raise DesktopPermissionError('Invalid application bundle identifier')
        bundle_id = bundle_id.lower()

        def change(data):
            entries = data['blocked']
            if blocked and bundle_id not in entries:
                if len(entries) >= 128:
                    raise DesktopPermissionError('Application blocklist is full')
                entries[bundle_id] = name or bundle_id
                return True
            if not blocked and bundle_id in entries:
                del entries[bundle_id]
                return True
            return False
        return self._update(change)

    def before_action(self, target=None, version=None, *, plugin='computer'):
        with self.lock:
            data = self._read()
            browser_granted = data.get('browserGranted', False)
            granted = browser_granted if plugin == 'browser' else data.get('granted') is True
            if not granted:
                raise DesktopPermissionError('Application access has not been granted')
            if version is not None and version != self.version:
                raise DesktopPermissionError('Desktop access has changed')
            if target is not None and target['bundleId'].lower() in data['blocked']:
                raise DesktopPermissionError('Application is on the desktop blocklist')
            if target is not None and ((plugin == 'browser' and not is_browser(target))
                                       or (not browser_granted and is_browser(target))):
                raise DesktopPermissionError('Application is outside the granted scope')
            return self._screen_filter(data)

    def screen_filter(self, *, version=None):
        """The same window exclusions apply to a read-only desktop visit."""
        with self.lock:
            if version is not None and version != self.version:
                raise DesktopPermissionError('Desktop access has changed')
            return self._screen_filter(self._read())

    def _screen_filter(self, data):
        blocked = set(data['blocked'])
        if not data.get('browserGranted', False):
            blocked.update(BROWSER_BUNDLES)
        return self.version, sorted(blocked)


permissions = AppPermissions()


def access_snapshot(origin: str | None, credential: str | None):
    """The profile's choice is independent of a potentially slow OS permission probe."""
    if not native_desktop():
        return {"available": False}
    if not trusted_renderer(origin, credential):
        raise DesktopPermissionError("Local desktop required")
    return {"available": True, **permissions.status()}


def require_local_renderer(origin: str | None, credential: str | None):
    if not native_desktop() or not trusted_renderer(origin, credential):
        raise DesktopPermissionError("Local desktop required")


def system_snapshot(origin: str | None, credential: str | None, host):
    """Inspect macOS permissions only. Requesting a grant is a separate command."""
    require_local_renderer(origin, credential)
    return read_system_permissions(host)
