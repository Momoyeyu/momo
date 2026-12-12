"""One authenticated plugin session over Electron IPC or standalone stdio."""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
from pathlib import Path
import secrets
import shutil
import stat
import sys
import subprocess
import threading
import uuid

from . import worker_link


def _minecraft_validation(value):
    if not isinstance(value, dict) or not {'path','rule'} <= value.keys() or set(value)-{'path','rule','minimum','maximum','choices'}:
        return None
    path, rule = value.get('path'), value.get('rule')
    if not isinstance(path,str) or len(path)>160 or not re.fullmatch(r'(?:args|skill)(?:\.[A-Za-z][A-Za-z0-9_]{0,40}|\[\d{1,3}\])*',path):
        return None
    if not isinstance(rule,str) or rule not in {'object','unknown_field','required','array','integer','string','enum','schema','conditional_fields','supported_skill','duplicate_cell','build_extent','bytes'}:
        return None
    for key in ('minimum','maximum'):
        if key in value and (type(value[key]) is not int or not -2147483647 <= value[key] <= 2147483647):
            return None
    if 'minimum' in value and 'maximum' in value and value['minimum']>value['maximum']:
        return None
    if 'choices' in value and (not isinstance(value['choices'],list) or not 1<=len(value['choices'])<=32 or any(not isinstance(x,str) or len(x)>80 or any(ord(c)<32 or ord(c)>126 for c in x) for x in value['choices'])):
        return None
    return dict(value)


class HostError(RuntimeError):
    def __init__(self, message, *, validation=None):
        super().__init__(message)
        self.validation = _minecraft_validation(validation) if message=='MINECRAFT_INPUT' else None


def managed_qq_runtime_config():
    """Read a fixed private startup binding, never an account request or model tool."""
    if sys.platform == "win32" or (sys.platform != "darwin" and (getattr(sys, "frozen", False) or os.environ.get("MOMO_DESKTOP_TOKEN"))):
        return None  # Native QQ runtime is currently macOS-only.
    configured = os.environ.get("MOMO_QQ_RUNTIME_CONFIG")
    if not configured:
        # Installer/developer-owned local binding, not a browser/account setting.
        # Preserve prepared resources across ordinary launcher restarts.
        from .state import DATA_DIR
        binding = DATA_DIR / "qq-runtime-binding.json"
        try:
            fd = os.open(binding, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return None
        except OSError:
            raise HostError("Managed QQ startup binding is invalid") from None
        try:
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                        or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > 8192):
                    raise ValueError()
                value = json.loads(stream.read(8193))
                if not isinstance(value, dict) or set(value) != {"configPath"} or not isinstance(value["configPath"], str):
                    raise ValueError()
                configured = value["configPath"]
                if not configured:
                    raise ValueError()
        except (OSError, ValueError, TypeError):
            raise HostError("Managed QQ startup binding is invalid") from None
    try:
        path = Path(configured)
        if not path.is_absolute() or str(path) != configured or path.resolve() != path:
            raise ValueError()
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as source:
            before = os.fstat(source.fileno())
            if (
                not stat.S_ISREG(before.st_mode)
                or before.st_uid != os.getuid()
                or before.st_nlink != 1
                or before.st_mode & 0o077
                or before.st_size > 16 * 1024
            ):
                raise ValueError()
            content = source.read(16 * 1024 + 1)
            after = os.fstat(source.fileno())
        current = path.lstat()
        snapshot = lambda value: (
            value.st_dev, value.st_ino, value.st_size,
            value.st_mtime_ns, value.st_ctime_ns, value.st_mode,
        )
        if snapshot(before) != snapshot(after) or snapshot(after) != snapshot(current):
            raise ValueError()
        value = json.loads(content)
        fields = {
            "privateRoot", "resourceRoot", "manifestPath",
            "dataRoot", "controlRoot", "canaryPath",
        }
        if not isinstance(value, dict) or set(value) != fields:
            raise ValueError()
        for entry in value.values():
            if (
                not isinstance(entry, str) or not entry or len(entry) > 4096
                or any(ord(character) < 32 or ord(character) == 127 for character in entry)
                or not Path(entry).is_absolute() or str(Path(entry)) != entry
            ):
                raise ValueError()
        private = Path(value["privateRoot"])
        if path == private or not path.is_relative_to(private):
            raise ValueError()
        for field in fields - {"privateRoot"}:
            child = Path(value[field])
            if child == private or not child.is_relative_to(private):
                raise ValueError()
        return value
    except (OSError, ValueError, TypeError, AttributeError):
        raise HostError("Managed QQ startup configuration is invalid") from None


class PluginHost:
    def __init__(self, core_instance: str, on_event, epoch, *, probe=False):
        self.core_instance = core_instance
        self.on_event = on_event
        self.epoch = epoch
        self._probe = probe
        self.token = secrets.token_urlsafe(32)
        self.host_instance = ""
        self.process = None
        self.channel = None
        self.pending = {}
        self.lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._close_lock = threading.Lock()
        self._reader_thread = None
        self._disconnected = False
        self._pause_reported = False
        self.closed = threading.Event()
        self.control = threading.RLock()

    def _start_stdio(self):
        root = Path(__file__).resolve().parents[3]
        resources = Path(
            os.environ.get("MOMO_RESOURCES_DIR", root / "resources/models")
        ).parent
        entry = Path(
            os.environ.get("MOMO_PLUGIN_HOST", resources / "plugin-host/src/index.mjs")
        )
        if not entry.exists():
            entry = root / "plugin-host/src/index.mjs"
        node = os.environ.get("MOMO_NODE") or (None if getattr(sys, "frozen", False) else shutil.which("node"))
        if not node:
            raise HostError("Plugin runtime is unavailable")
        if not entry.is_file():
            raise HostError(
                "Plugin host is missing; install locked plugin-host dependencies"
            )
        self.process = subprocess.Popen(
            [node, str(entry)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )

    def start(self):
        self.channel = worker_link.open_channel("plugin", probe=self._probe)
        if self.channel is None:
            self._start_stdio()
        self._reader_thread = threading.Thread(
            target=self._reader, name="momo-host-pipe", daemon=True
        )
        self._reader_thread.start()
        result = self.request(
            "hello",
            {
                "coreInstance": self.core_instance,
                "token": self.token,
                "heartbeatMs": 5000,
            },
        )
        self.host_instance = result["hostInstance"]
        self.request("heartbeat", {"activityEpoch": self.epoch()})
        threading.Thread(
            target=self._heartbeat, name="momo-host-heartbeat", daemon=True
        ).start()

    def _packets(self):
        if self.channel is not None:
            for packet, _ in self.channel.packets():
                yield packet
        else:
            for line in self.process.stdout:
                yield json.loads(line)

    def _pause_once(self, reason):
        # A lost channel can wake a pending heartbeat and the reader at once.
        # Only one of them may withdraw the coordinator's attention epoch.
        with self.lock:
            if self.closed.is_set() or self._pause_reported:
                return
            self._pause_reported = True
        self.on_event("host.paused", {"reason": reason})

    def _reader(self):
        try:
            for packet in self._packets():
                if packet.get("v") != 1:
                    raise HostError("Plugin protocol version mismatch")
                if "event" in packet:
                    self.on_event(packet["event"], packet.get("data", {}))
                    continue
                with self.lock:
                    future = self.pending.pop(packet.get("id"), None)
                if future and not future.done():
                    if packet.get("ok"):
                        future.set_result(packet.get("result"))
                    else:
                        future.set_exception(
                            HostError(
                                str(packet.get("error", {}).get("code", "host_error")),
                                validation=packet.get("error", {}).get("validation"),
                            )
                        )
        except Exception:
            pass
        finally:
            with self.lock:
                self._disconnected = True
                pending, self.pending = self.pending, {}
            for future in pending.values():
                if not future.done():
                    future.set_exception(HostError("Plugin host disconnected"))
            if self.channel is not None:
                self.channel.close()
            self._pause_once("disconnected")

    def request(self, method, params=None, timeout=12):
        request_id = uuid.uuid4().hex
        future = concurrent.futures.Future()
        with self._write_lock:
            # The reader must be free to deliver earlier results while a large
            # outbound request waits for pipe capacity.
            with self.lock:
                connected = (not self.channel.closed if self.channel is not None
                             else self.process is not None and self.process.poll() is None)
                if self._disconnected or not connected or self.closed.is_set() and method != "shutdown":
                    raise HostError("Plugin host is unavailable")
                self.pending[request_id] = future
            packet = {"v": 1, "id": request_id, "token": self.token, "method": method, "params": params or {}}
            try:
                if self.channel is not None:
                    self.channel.send(packet)
                else:
                    self.process.stdin.write(json.dumps(packet) + "\n")
                    self.process.stdin.flush()
            except Exception as error:
                with self.lock:
                    self.pending.pop(request_id, None)
                raise HostError("Plugin pipe failed") from error
        try:
            return future.result(timeout=timeout)
        except concurrent.futures.TimeoutError as error:
            with self.lock:
                self.pending.pop(request_id, None)
            raise HostError("Plugin host timed out") from error

    def _heartbeat(self):
        while not self.closed.wait(1):
            try:
                with self.control:
                    self.request(
                        "heartbeat", {"activityEpoch": self.epoch()}, timeout=2
                    )
            except HostError as error:
                if str(error) in {"EPOCH_MISMATCH", "STALE_EPOCH"}:
                    continue
                self._pause_once("heartbeat_failed")
                return

    def permit(self, run_id):
        import time

        return {
            "coreInstance": self.core_instance,
            "hostInstance": self.host_instance,
            "activityEpoch": self.epoch(),
            "runId": run_id,
            "commandId": uuid.uuid4().hex,
            "expiresAt": int(time.time() * 1000) + 4000,
        }

    def close(self):
        with self._close_lock:
            if self.closed.is_set():
                return
            self.closed.set()
            try:
                # The host has a five-second bounded drain. Keep its channel
                # alive until the last delivery receipts have been observed.
                self.request("shutdown", timeout=5.5 if self.channel else 3)
            except HostError:
                pass
            if self.channel is not None:
                self.channel.close()
            if self.process:
                try:
                    self.process.stdin.close()
                    self.process.wait(timeout=3)
                except (subprocess.TimeoutExpired, OSError):
                    self.process.kill()
                    self.process.wait(timeout=2)
            if self._reader_thread and self._reader_thread is not threading.current_thread():
                self._reader_thread.join(timeout=.5)
