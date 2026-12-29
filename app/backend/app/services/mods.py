"""Profile-scoped Mod inventory with immutable installations and atomic selection."""
from collections.abc import Callable
from contextlib import nullcontext
from functools import lru_cache
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import tempfile
import threading
import time
import uuid
from urllib.parse import quote

import httpx

from ..core import state
from . import mod_bundle, phone_events
from .plugin_session import runtime

_lock = threading.RLock()
_retiring = set()
_stop_minecraft: Callable[[], None] | None = None
_invalidate_qq: Callable[[], None] | None = None
_invalidate_im: Callable[[str], None] | None = None


def bind_im_stop(invalidate: Callable[[str], None]) -> None:
    """The account service owns grants and credentials for all text adapters."""
    global _invalidate_im
    _invalidate_im = invalidate


def _social(ident):
    return "im" in mod_bundle.INTEGRATIONS.get(ident, {})


def bind_minecraft_stop(stop: Callable[[], None]) -> None:
    """Only a loaded game service can own live Minecraft inputs."""
    global _stop_minecraft
    _stop_minecraft = stop


def bind_qq_stop(invalidate: Callable[[], None]) -> None:
    """The QQ account service owns its private login and policy revisions."""
    global _invalidate_qq
    _invalidate_qq = invalidate


class ModRuntimeError(RuntimeError):
    pass


class IMReplacementRequired(ModRuntimeError):
    """Replacing an enabled bot retires every local account for that mod."""

    def __init__(self, manifest, revision):
        super().__init__("Confirm IM account revocation before replacement")
        self.ident = manifest["id"]
        self.name = mod_bundle.INTEGRATIONS[self.ident]["name"]
        self.version = manifest["version"]
        self.revision = revision


def _root():
    return state.DATA_DIR.resolve() / "mods"


def _record_path(ident):
    return _root() / "installed" / (mod_bundle.mod_id(ident) + ".json")


class InvalidRecord(ValueError):
    """Unreadable selection. Neither its enabled bit nor its package path can be trusted."""


def _read(ident):
    path = _record_path(ident)
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    # Re-read disk on every call. Share validation, never a mutable record or
    # a decision to activate a plugin. Package files are rehashed on binding.
    if ident in mod_bundle.OFFICIAL and len(raw) <= 64 * 1024:
        _check_selection(ident, raw, mod_bundle.current_platform(), mod_bundle.PUBLIC_KEY)
        return json.loads(raw)
    return _decode_selection(ident, raw)


@lru_cache(maxsize=4)
def _check_selection(ident, raw, platform, public_key):
    _decode_selection(ident, raw)


def _decode_selection(ident, raw):
    try:
        record = mod_bundle.read_json(raw)
        if (not isinstance(record, dict) or not isinstance(record.get("manifest"), dict)
                or record["manifest"].get("id") != ident or type(record.get("enabled")) is not bool
                or not isinstance(record.get("package"), str) or not re.fullmatch(r"[0-9a-f]{32}", record["package"])):
            raise ValueError("Invalid installed Mod record")
        mod_bundle.validate_manifest(record["manifest"])
        error = record.get("runtimeError")
        if error is not None:
            if not isinstance(error, str):
                raise ValueError("Invalid Mod state")
            error.encode("utf-8")
        return record
    except (ValueError, TypeError, RecursionError) as exc:
        raise InvalidRecord("Invalid installed Mod record") from exc


def _save(record):
    target = _record_path(record["manifest"]["id"])
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=target.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(record, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, target)
        ident = record["manifest"]["id"]
        if _social(ident) and ident not in _retiring:
            phone_events.changed("account")
    finally:
        Path(name).unlink(missing_ok=True)


def _directory(record):
    return _root() / "packages" / uuid.UUID(hex=record["package"]).hex


def _selections():
    # Path.glob suppresses directory read errors. Absence or a partial scan
    # must never be mistaken for an authoritative empty inventory.
    return sorted(p.stem for p in (_root() / "installed").iterdir() if p.suffix.lower() == ".json")


def _retire_package(record):
    # The selection was already changed under _lock. Never remove a directory
    # still referenced by another mod, or guess when the index is incomplete.
    try:
        for ident in _selections():
            current = _read(ident)
            if not current or current["package"] == record["package"]:
                return
    except (OSError, ValueError):
        return
    shutil.rmtree(_directory(record), ignore_errors=True)


def _public(record):
    m = record["manifest"]
    return {**{k: m[k] for k in ("id", "kind", "version", "name", "platforms")},
            "source": "official" if m["kind"] == "integration" else "local",
            "enabled": record["enabled"], "capabilities": m.get("capabilities", []),
            "runtimeError": record.get("runtimeError"),
            "resources": [{**r, "url": f"/api/mods/{m['id']}/assets/{quote(r['path'])}?v={record['package']}"}
                          for r in m.get("resources", [])]}


def installed_catalog():
    """A damaged selection must not hide working integrations or content packs."""
    items, unavailable = [], []
    with _lock:
        try:
            selections = _selections()
        except FileNotFoundError:
            return {"mods": []}
        except OSError as error:
            raise ModRuntimeError("Installation directory inaccessible") from error
        for ident in selections:
            try:
                record = _read(ident)
                if record:
                    items.append(_public(record))
            except (InvalidRecord, OSError):
                unavailable.append(ident)
            except ValueError:
                continue  # Foreign filename, not a valid mod ID.
    return {"mods": items, "unavailable": unavailable} if unavailable else {"mods": items}


def _active_integration(ident):
    if ident not in mod_bundle.OFFICIAL or ident in _retiring:
        return None
    # Reader and host callbacks must never wait for a pending stop RPC.
    try:
        record = _read(ident)
    except (OSError, ValueError):
        return None
    if record and record["enabled"] and record["manifest"].get("kind") == "integration":
        return record
    return None


def integration_root(ident):
    record = _active_integration(ident)
    return _directory(record) if record else None


def integration_version(ident):
    record = _active_integration(ident)
    if not record:
        return ()
    return tuple(map(int, record["manifest"]["version"].split(".")))


def im_providers():
    """Pure projection. Reading this list must never start or load a provider."""
    providers = []
    for ident, spec in mod_bundle.INTEGRATIONS.items():
        if "im" in spec and (record := _active_integration(ident)):
            if im := record["manifest"].get("im"):
                providers.append({**im, "name": spec["name"]})
    return providers


def _verified_root(record):
    m = record["manifest"]
    # _read or stage already verified the signed inventory. Recheck the files
    # against it before the host is allowed to load an entrypoint.
    root = _directory(record)
    files = m["files"]
    if (root.resolve() != root.absolute() or not root.is_dir()
            or any(p.is_symlink() or (not p.is_dir() and p.relative_to(root).as_posix() not in files)
                   for p in root.rglob("*"))):
        raise ValueError("Installed integration has unexpected files")
    for path, expected in files.items():
        target = root / path
        if target.resolve() != target or not target.is_file() or target.stat().st_nlink != 1:
            raise ValueError("Invalid installed integration file")
        with target.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                raise ValueError("Installed integration checksum mismatch")
    return root


def _binding(record):
    root = _verified_root(record)
    m = record["manifest"]
    private = state.DATA_DIR.resolve() / "mod-data" / m["id"]
    private.mkdir(mode=0o700, parents=True, exist_ok=True)
    entry = m["entrypoints"][mod_bundle.current_platform()]
    result = {"modRoot": str(root), "modEntrypoint": str(root / entry), "privateRoot": str(private.resolve()),
              "entryHash": m["files"][entry]}
    if "im" in m:
        result["im"] = m["im"]
    if "settingsTools" in m:
        result["settingsTools"] = [tool["name"] for tool in m["settingsTools"]]
        result["packageRevision"] = record["package"]
    if private.resolve() != private.absolute():
        raise ValueError("Invalid integration data directory")
    private.chmod(0o700)
    return result


def _configure(ident, binding, host=None):
    host = host or runtime.host
    if not host:
        raise ModRuntimeError("Integration host unavailable")
    enabled = binding is not None
    # QQ resource preparation may take minutes. Keep desktop revocation and
    # Minecraft input on the coordinator control lane available meanwhile.
    with host.control if ident == "momo.minecraft" else nullcontext():
        if not enabled and ident == "momo.minecraft" and _stop_minecraft:
            _stop_minecraft()
        reply = host.request("mods.configure", {"id": ident, "binding": binding},
                     timeout=240 if enabled else 45)
        if reply.get("id") != ident or reply.get("enabled") is not enabled or (not enabled and reply.get("stopped") is not True):
            raise ModRuntimeError("Unconfirmed integration transition")


def _stop_integration(ident):
    try:
        # A failed transport shutdown must not keep private bot grants alive.
        try:
            _configure(ident, None)
        finally:
            if mod_bundle.OFFICIAL[ident] == "im" and _invalidate_im:
                _invalidate_im(ident)
        if ident == "momo.qq":
            if _invalidate_qq is None:
                raise ModRuntimeError("QQ account service unavailable")
            _invalidate_qq()
    except Exception as error:
        raise ModRuntimeError("Integration stop unconfirmed") from error


def _stop(record, *, updating=False):
    disabled = {**record, "enabled": False}
    disabled.pop("runtimeError", None)
    pending = {**disabled, "runtimeError": "Integration stop unconfirmed"}
    # An interrupted upgrade boots the previous selected package. A user's
    # explicit disable must survive restart even before the transport replies.
    if not updating:
        _save(pending)
    try:
        _stop_integration(record["manifest"]["id"])
    except ModRuntimeError:
        _save(pending)
        raise
    if not updating:
        _save(disabled)
    return disabled


def _enable(record, host=None, *, fallback=None):
    try:
        _configure(record["manifest"]["id"], _binding(record), host)
        enabled = {**record, "enabled": True}
        enabled.pop("runtimeError", None)
        _save(enabled)
        return enabled
    except Exception as error:
        disabled = {**(fallback or record), "enabled": False, "runtimeError": f"Integration activation failed: {error}"}
        try:
            _configure(record["manifest"]["id"], None, host)
        except Exception:
            disabled["runtimeError"] += "; stop unconfirmed"
            _save(disabled)
            raise ModRuntimeError(disabled["runtimeError"]) from error
        if fallback and fallback["enabled"]:
            _enable(fallback, host)
        else:
            _save(disabled)
        raise ModRuntimeError(disabled["runtimeError"]) from error


def restore(host):
    """Run once on a fresh host, before requests can stage another installation."""
    with _lock:
        pinned = set()
        can_clean = True
        try:
            selections = _selections()
        except OSError:
            return
        for ident in selections:
            try:
                record = _read(ident)
                if record is None:
                    can_clean = False
                    continue
                pinned.add(record["package"])
                if ident in mod_bundle.OFFICIAL and record["enabled"]:
                    _enable(record, host)
                if record.get("runtimeError"):
                    can_clean = False
            except (KeyError, TypeError, ValueError, OSError, ModRuntimeError):
                # Keep all files on ambiguous state. A failed integration cannot
                # prevent chat startup or cause cleanup of an unconfirmed executor.
                can_clean = False
        if can_clean:
            for directory in (_root() / "packages").glob("*"):
                managed = re.fullmatch(r"[a-f0-9]{32}|\.stage-[a-zA-Z0-9_-]+", directory.name)
                if managed and directory.name not in pinned and directory.is_dir() and not directory.is_symlink():
                    shutil.rmtree(directory, ignore_errors=True)


# Published assets from the independent momo-plugin repository.
_OFFICIAL_CATALOG = tuple(
    {"id": ident, "name": spec["name"], "version": spec["release"], "platforms": tuple(spec["platforms"])}
    for ident, spec in mod_bundle.INTEGRATIONS.items() if spec.get("release")
)


def official_catalog():
    platform = mod_bundle.current_platform()
    return [{**row, "compatible": platform in row["platforms"]}
            for row in _OFFICIAL_CATALOG]


def _same_im_package(old, manifest):
    if old.get("runtimeError") or old["manifest"] != manifest:
        return False
    try:
        _verified_root(old)
    except (OSError, ValueError):
        return False  # A verified re-import can repair an incomplete installation.
    return True


def install(bundle, *, expected_release=None, replace_revision=None):
    packages = _root() / "packages"
    packages.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=packages, prefix=".stage-") as stage:
        root = Path(stage) / "files"
        root.mkdir()
        manifest = mod_bundle.stage(bundle, root)
        ident = manifest["id"]
        if expected_release and (manifest["kind"] != "integration" or (ident, manifest["version"]) != expected_release):
            raise ValueError("Official release identity mismatch")
        with _lock:
            damaged = False
            try:
                old = _read(ident)
            except InvalidRecord:
                # Never reuse an untrusted pointer, even if the incoming package matches.
                damaged = True
                old = None
            if expected_release and old:
                current = tuple(map(int, old["manifest"]["version"].split(".")))
                offered = tuple(map(int, manifest["version"].split(".")))
                if current >= offered:
                    return _public(old)
            retiring = old and (old["enabled"] or old.get("runtimeError"))
            if retiring and _social(ident) and _same_im_package(old, manifest):
                return _public(old)
            # Only a verified incoming bot can request a confirmation. Bind it to
            # both inventories, including same-version builds, before any teardown.
            if mod_bundle.OFFICIAL.get(ident) == "im" and (retiring or damaged):
                previous = _record_path(ident).read_bytes()
                revision = hashlib.sha256(previous + b"\0" + manifest["signature"].encode()).hexdigest()
                if replace_revision != revision:
                    raise IMReplacementRequired(manifest, revision)
            elif replace_revision is not None:
                raise ModRuntimeError("The selected integration changed")
            if damaged and manifest["kind"] == "integration":
                _stop_integration(ident)
            record = {"manifest": manifest, "package": uuid.uuid4().hex, "enabled": False}
            directory = _directory(record)
            root.rename(directory)
            _retiring.add(ident)
            try:
                if retiring and manifest["kind"] == "integration":
                    _stop(old, updating=True)
                    if old["enabled"]:
                        record = _enable(record, fallback=old)
                    else:
                        _save(record)
                else:
                    record["enabled"] = bool(old and old["enabled"])
                    _save(record)
            except Exception:
                if not old or "stop unconfirmed" not in ((_read(ident) or {}).get("runtimeError") or ""):
                    shutil.rmtree(directory, ignore_errors=True)
                raise
            finally:
                _retiring.discard(ident)
                if _social(ident):
                    phone_events.changed("account")
                if old and ident == "momo.qq" and integration_root(ident):
                    runtime.refresh_social_plugins()
            if old:
                _retire_package(old)
            return _public(record)


def set_enabled(ident, enabled):
    if type(enabled) is not bool:
        raise ValueError("Expected boolean enabled")
    with _lock:
        record = _read(ident)
        if not record:
            raise KeyError(ident)
        if record["enabled"] == enabled and not record.get("runtimeError"):
            return _public(record)
        if record["manifest"]["kind"] == "integration":
            if record.get("runtimeError"):
                record = _stop(record)
            if enabled:
                record = _enable(record)
                if ident == "momo.qq":
                    runtime.refresh_social_plugins()
            elif record["enabled"]:
                record = _stop(record)
        else:
            record["enabled"] = enabled
            _save(record)
        return _public(record)


def uninstall(ident):
    with _lock:
        record = _read(ident)
        if not record:
            raise KeyError(ident)
        if record["manifest"]["kind"] == "integration" and (record["enabled"] or record.get("runtimeError")):
            _stop(record)
        if ident == "momo.qq":
            private = state.DATA_DIR.resolve() / "mod-data" / ident
            cache = private / "resources"
            if private.resolve() == private and cache.exists() and not cache.is_symlink():
                shutil.rmtree(cache)
        _record_path(ident).unlink()
        if _social(ident):
            phone_events.changed("account")
        _retire_package(record)
        return {"ok": True}


def asset(ident, path, version=None):
    with _lock:
        record = _read(ident)
        if record and record["enabled"] and (not version or record["package"] == version):
            for resource in record["manifest"].get("resources", []):
                if resource["path"] == path:
                    target = _directory(record) / path
                    try:
                        if (target.resolve() != target.absolute() or not target.is_file()
                                or target.stat().st_size > mod_bundle.MAX_CONTENT):
                            break
                        data = target.read_bytes()
                    except OSError:
                        break
                    if hashlib.sha256(data).hexdigest() != record["manifest"]["files"].get(path):
                        break
                    return data, mod_bundle.MEDIA[resource["type"]][target.suffix.lower()]
        raise KeyError(path)


_DOWNLOAD_SECONDS = 60


def _interrupted_download(error: httpx.HTTPError) -> bool:
    if isinstance(error, httpx.HTTPStatusError):
        return (error.response.status_code in (408, 500, 502, 503, 504)
                and "Retry-After" not in error.response.headers)
    return isinstance(error, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError))


def _download_release(url, bundle):
    """Retry the public GET once. Never replay verification or installation."""
    deadline = time.monotonic() + _DOWNLOAD_SECONDS
    for attempt in range(2):
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise httpx.ReadTimeout("Download timed out")
            timeout = httpx.Timeout(remaining, connect=min(10, remaining), read=min(20, remaining))
            with httpx.stream("GET", url, follow_redirects=True, timeout=timeout) as response:
                response.raise_for_status()
                for chunk in response.iter_bytes(64 * 1024):
                    if time.monotonic() >= deadline:
                        raise httpx.ReadTimeout("Download timed out")
                    if bundle.tell() + len(chunk) > mod_bundle.MAX_BUNDLE:
                        raise ValueError("Official release exceeds size limit")
                    bundle.write(chunk)
            bundle.seek(0)
            return
        except httpx.HTTPError as error:
            if attempt or not _interrupted_download(error) or time.monotonic() + 1 >= deadline:
                raise ModRuntimeError("Official release download failed. Retry or import the signed package locally.") from error
            bundle.seek(0)
            bundle.truncate()
            time.sleep(0.35)


def install_official(ident, *, replace_revision=None):
    listing = next((row for row in official_catalog() if row["id"] == ident), None)
    if listing is None:
        raise KeyError(ident)
    if not listing["compatible"]:
        raise ValueError("Incompatible platform")
    version = listing["version"]
    url = f"https://github.com/Momoyeyu/momo-plugin/releases/download/v{version}/{ident}-{version}.momomod"
    with tempfile.TemporaryFile() as bundle:
        _download_release(url, bundle)
        return install(bundle, expected_release=(ident, version), replace_revision=replace_revision)
