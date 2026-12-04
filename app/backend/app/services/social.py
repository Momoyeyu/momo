"""Reviewed personal-account channels: private configuration and final policy gates.

The account file lives outside the life archive; native login is runtime-owned.
Events are trusted only after host authentication; platform identity, recipient,
permissions and their revision are still checked here before inference or send.
"""
from __future__ import annotations

from . import mods

import copy
import hashlib
import json
import os
import sys
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time
import uuid

from ..core import db, state


class SocialError(ValueError):
    pass


class QQBindingError(SocialError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


QQ_RUNTIME_ERRORS = {
    "OWNER_ACTION_REQUIRED": "QQ login requires an explicit local owner action",
    "PLATFORM_UNSUPPORTED": "QQ is not supported on this platform",
    "RESOURCE_UNAVAILABLE": "Managed QQ resources are not available",
    "RESOURCE_INVALID": "Managed QQ resources are not qualified",
    "INPUT": "Invalid QQ login action",
    "ATTEMPT_CANCELLED": "QQ login attempt was cancelled or replaced",
    "RUNTIME_FAILED": "Managed QQ runtime failed",
    "RUNTIME_TIMEOUT": "Managed QQ runtime did not respond",
    "RUNTIME_NOT_QUIESCENT": "Managed QQ runtime has not stopped",
    "RUNTIME_STOPPED": "Managed QQ runtime stopped",
    "RUNTIME_UNAVAILABLE": "Managed QQ runtime is unavailable",
    "IPC_LIMIT": "Managed QQ runtime exceeded its communication limit",
    "IPC_PROTOCOL": "Managed QQ runtime returned an invalid response",
    "ACCOUNT_MISMATCH": "The logged-in QQ account does not match the bound account",
    "FORGET_UNAVAILABLE": "Managed QQ session removal is unavailable",
    "FORGET_FAILED": "Managed QQ session could not be removed",
}
QQ_RUNTIME_STATES = {
    "idle", "preparing", "connecting", "qr_pending", "awaiting_confirmation", "verifying",
    "expired", "connected", "identity_mismatch", "cancelled", "stopping", "stopped",
    "disconnected", "error",
}


class QQRuntimeError(SocialError):
    def __init__(self, code):
        self.code = code if code in QQ_RUNTIME_ERRORS else "RUNTIME_UNAVAILABLE"
        super().__init__(QQ_RUNTIME_ERRORS[self.code])


def _public_qq_runtime_status(value):
    """Whitelist the private host reply; native diagnostics never enter HTTP."""
    if (not isinstance(value, dict) or value.get("provider") != "qq"
        or not isinstance(value.get("status"), str) or value["status"] not in QQ_RUNTIME_STATES
        or any(type(value.get(key)) is not bool for key in ("running", "connected", "executorQuiescent"))):
        raise QQRuntimeError("IPC_PROTOCOL")
    identity = value.get("actualSelfId")
    if identity is not None and (not isinstance(identity, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", identity)):
        raise QQRuntimeError("IPC_PROTOCOL")
    attempt = value.get("attemptId")
    if attempt is not None:
        try:
            if not isinstance(attempt, str) or str(uuid.UUID(attempt)) != attempt:
                raise ValueError
        except (ValueError, AttributeError):
            raise QQRuntimeError("IPC_PROTOCOL") from None
    if (value["connected"] != (value["status"] == "connected")
        or value["connected"] and (not value["running"] or not identity)
        or value["running"] and value["executorQuiescent"]):
        raise QQRuntimeError("IPC_PROTOCOL")
    result = {key: value[key] for key in ("provider", "status", "running", "connected", "executorQuiescent")}
    error = value.get("error")
    result.update({"actualSelfId": identity, "attemptId": attempt,
                   "error": error if isinstance(error, str) and error in QQ_RUNTIME_ERRORS else "RUNTIME_FAILED" if error is not None else None,
                   "qr": None})
    qr = value.get("qr")
    if qr is not None:
        if (not isinstance(qr, dict) or not isinstance(qr.get("dataUrl"), str)
            or len(qr["dataUrl"]) > 384 * 1024
            or not re.fullmatch(r"data:image/png;base64,[A-Za-z0-9+/]+={0,2}", qr["dataUrl"])
            or type(qr.get("expiresAt")) is not int):
            raise QQRuntimeError("IPC_PROTOCOL")
        now = int(time.time() * 1000)
        if qr["expiresAt"] > now + 10 * 60 * 1000:
            raise QQRuntimeError("IPC_PROTOCOL")
        if not value["connected"] and qr["expiresAt"] > now:
            result["qr"] = {"dataUrl": qr["dataUrl"], "expiresAt": qr["expiresAt"]}
        elif not value["connected"] and result["status"] == "qr_pending":
            result["status"] = "expired"
    return result


PROVIDERS = ("qq",)
BASE_CAPABILITIES = dict.fromkeys(("receive", "reply", "contacts", "history", "media"), True)
PERMISSIONS = {**BASE_CAPABILITIES, "proactive": False, "friendRequests": False,
               "groups": False, "groupManagement": False, "groupProactiveReply": False}
CAPABILITIES = {**dict.fromkeys(PERMISSIONS, True), "ownerBinding": True}
PROACTIVE_POLICY = {"recipientIds": [], "maxPerHour": 6, "minIntervalSeconds": 60,
                    "quietStart": 22, "quietEnd": 8}


def _identifier(value, label="identity"):
    if not isinstance(value, str) or not value.strip() or len(value) > 160 or any(ord(c) < 32 for c in value):
        raise SocialError(f"Invalid {label}")
    return value.strip()


# The native login owner keeps its QR/retry intent alive for up to five minutes.
QQ_LOGIN_TIMEOUT = 300
QQ_LOGIN_POLL = 0.75


class SocialAccounts:
    def __init__(self):
        self.lock = threading.RLock()
        self._qq_logging_out = False
        self._qq_login_revision = 0
        self._qq_proof_lock = threading.Lock()

    def _path(self, data_dir=None):
        # macOS exposes /var through /private/var. Canonicalize the configured
        # life root before checking our private tree for redirected files.
        root = (data_dir or state.DATA_DIR).resolve()
        profile = hashlib.sha256(str(root).encode()).hexdigest()[:20]
        return root.parent / ".workbuddy" / "social" / profile / "accounts.json"

    def _read(self):
        path = self._path()
        if path.is_symlink() or any(p.is_symlink() for p in path.parents):
            raise SocialError("Private account storage is unavailable")
        try:
            if os.name != "nt" and path.stat().st_mode & 0o077:
                raise SocialError("Private account storage permissions are unsafe")
            content = json.loads(path.read_text())
            if not isinstance(content, dict):
                raise SocialError("Private account storage is invalid")
            account = content.get("qq")
            if isinstance(account, dict):
                # Disposable bridge configuration cannot enable the native
                # account or carry an old gateway credential into the host.
                managed = account.get("transport") == "managed"
                account = {**self._default("qq"), **account}
                account["permissions"] = {**PERMISSIONS, **account.get("permissions", {}), **BASE_CAPABILITIES}
                account["proactivePolicy"] = {**copy.deepcopy(PROACTIVE_POLICY), **account.get("proactivePolicy", {})}
                if not managed:
                    account["enabled"] = False
                account["transport"] = "managed"
                for key in ("endpoint", "token", "credentialRef"):
                    account.pop(key, None)
                content["qq"] = account
            return content
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as error:
            raise SocialError("Private account storage is unavailable") from error

    def _write(self, content):
        path = self._path()
        if path.is_symlink() or any(p.is_symlink() for p in path.parents):
            raise SocialError("Private account storage is unavailable")
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(path.parent, 0o700)
        temp = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
                temp = Path(out.name)
                os.chmod(temp, 0o600)
                json.dump(content, out, ensure_ascii=False)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp, path)
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)

    def _default(self, provider):
        if provider not in PROVIDERS:
            raise SocialError("Unsupported personal-account provider")
        return {"provider": provider, "id": "momo-" + provider,
                "accountId": provider + "-main", "expectedSelfId": "",
                "transport": "managed",
                "enabled": False, "permissions": dict(PERMISSIONS), "allowlistEnabled": False,
                "allowlist": [], "groupAllowlist": [], "proactivePolicy": copy.deepcopy(PROACTIVE_POLICY),
                "ownerPeerId": None, "policyRevision": 0, "quarantined": False}

    def _account(self, provider):
        return self._read().get(provider, self._default(provider))

    def get(self, provider):
        with self.lock:
            account = copy.deepcopy(self._account(provider))
        value = {key: copy.deepcopy(account.get(key)) for key in self._default(provider)}
        value["capabilities"] = dict(CAPABILITIES)
        value["status"] = "quarantined" if account.get("quarantined") else "disconnected" if account["enabled"] else "disabled"
        value["actualSelfId"] = None
        # The host reader may be persisting an incoming event. Never hold the
        # account lock while awaiting a reply that only that reader can deliver.
        if account["enabled"] and not account.get("quarantined"):
            health = self._health(provider)
            if health:
                value["actualSelfId"] = health.get("actualSelfId")
                value["executorQuiescent"] = health.get("executorQuiescent") is True
                value["status"] = health.get("status", "disconnected")
                if health.get("error"):
                    value["error"] = "Channel connection is unavailable"
                supported = health.get("capabilities", {})
                if isinstance(supported, dict):
                    value["capabilities"] = {k: bool(v and supported.get(k, k == "ownerBinding")) for k, v in CAPABILITIES.items()}
                    # Reply selection runs locally for every adapter that supports groups.
                    value["capabilities"]["groupProactiveReply"] = value["capabilities"]["groups"]
        return value

    def list_accounts(self):
        from .qq_names import cache
        accounts = [self.get(p) for p in PROVIDERS]
        for account in accounts:
            nickname, _ = cache.resolve(account, [])
            if nickname:
                account["selfNickname"] = nickname
        return {"accounts": accounts,
                "providers": [{"id": p, "name": "QQ",
                               "auth": "personal_native", "oauthMessaging": False,
                               "capabilities": dict(CAPABILITIES)} for p in PROVIDERS]}

    def invalidate_mod_authority(self):
        with self.lock:
            self._qq_login_revision += 1
            data = self._read()
            if "qq" in data:
                data["qq"]["policyRevision"] += 1
                self._write(data)

    def native_restore_binding(self):
        """Restore only an eligible stored identity, never its previous grants."""
        if not mods.integration_root("momo.qq"):
            return None
        with self.lock:
            if not self._path().is_file():
                return None
            account = self._account("qq")
            identity = account.get("expectedSelfId")
            if (account.get("transport") != "managed" or account.get("enabled") is not True
                or account.get("quarantined") or not isinstance(identity, str)
                or not re.fullmatch(r"[1-9][0-9]{0,19}", identity)):
                return None
            return {key: account.get(key) for key in ("id", "accountId", "expectedSelfId", "transport")}

    def managed_qq_runtime(self, action="status"):
        """Explicit login connects the verified QQ account using its saved policy."""
        from .coordinator import runtime
        if os.environ.get("MOMO_DESKTOP_TOKEN") and sys.platform != "darwin":
            raise QQRuntimeError("PLATFORM_UNSUPPORTED")
        if action in {"begin", "refresh"}:
            with self.lock:
                if self._qq_logging_out:
                    raise QQRuntimeError("RUNTIME_NOT_QUIESCENT")
                self._qq_login_revision += 1
                host = runtime.host
                owner = (host, getattr(host, "host_instance", None), self._qq_login_revision)
            result = self._request_qq_runtime(action)
            if result["connected"] and result["attemptId"]:
                self.connect("qq", _login_owner=owner, _attempt=result["attemptId"])
            elif result["running"]:
                threading.Thread(target=self._await_login, args=(owner,),
                                 name="momo-qq-login", daemon=True).start()
            return result
        if action != "forget":
            if action in {"cancel", "stop"}:
                with self.lock:
                    self._qq_login_revision += 1
            return self._request_qq_runtime(action, bind_identity=action == "status")
        with self.lock:
            if self._qq_logging_out:
                raise QQRuntimeError("RUNTIME_NOT_QUIESCENT")
            data = self._read()
            account = data.get("qq")
            if account is not None:
                account["enabled"] = False
                account["policyRevision"] = int(account["policyRevision"]) + 1
                self._write(data)
            self._qq_logging_out = True
            self._qq_login_revision += 1
        try:
            # Withdraw Python's event/send/Boot gates before the native stop.
            # Do not wait for unrelated MCP configuration to release QQ.
            return self._request_qq_runtime(action)
        finally:
            with self.lock:
                self._qq_logging_out = False

    def _owns_login(self, owner):
        from .coordinator import runtime
        host, instance, revision = owner
        return (runtime.started and host is not None and runtime.host is host
                and getattr(host, "host_instance", None) == instance
                and not runtime.closed.is_set() and not self._qq_logging_out
                and self._qq_login_revision == revision)

    def _await_login(self, owner):
        # A QR may be scanned after the user closes settings. Read only the
        # native status here; an HTTP status poll never expresses login intent.
        deadline = time.monotonic() + QQ_LOGIN_TIMEOUT
        from .coordinator import runtime
        while time.monotonic() < deadline and not runtime.closed.wait(QQ_LOGIN_POLL):
            with self.lock:
                if not self._owns_login(owner):
                    return
            try:
                status = self._request_qq_runtime("status")
                if status["connected"] and status["attemptId"]:
                    self.connect("qq", _login_owner=owner, _attempt=status["attemptId"])
                    return
                if status["status"] in {"idle", "cancelled", "stopped", "identity_mismatch"}:
                    return
            except SocialError:
                return

    def _request_qq_runtime(self, action, *, bind_identity=False):
        from .coordinator import runtime
        if action not in {"status", "begin", "refresh", "cancel", "stop", "forget"}:
            raise QQRuntimeError("INPUT")
        if not runtime.started or not runtime.host:
            raise QQRuntimeError("RUNTIME_UNAVAILABLE")
        host = runtime.host
        host_instance = getattr(host, "host_instance", None)
        with self.lock:
            login_revision = self._qq_login_revision
        params = {"authenticatedDetail": True} if action == "status" else {"ownerAction": True}
        if action == "begin":
            with self.lock:
                expected = self._account("qq").get("expectedSelfId") or None
            if expected is not None and not re.fullmatch(r"[1-9][0-9]{0,19}", expected):
                raise QQRuntimeError("INPUT")
            params["expectedSelfId"] = expected
        timeout = 3 if action == "status" else 35 if action in {"begin", "refresh"} else 20
        try:
            value = host.request("qq.runtime." + action, params, timeout=timeout)
        except Exception as error:
            # HostError already strips native diagnostics. Preserve only the
            # finite public codes even if a future transport regresses that rule.
            code = str(error)
            raise QQRuntimeError(code if code in QQ_RUNTIME_ERRORS else "RUNTIME_UNAVAILABLE") from None
        result = _public_qq_runtime_status(value)
        if action == "forget" and (result["status"] != "idle" or result["running"]
            or not result["executorQuiescent"] or result["actualSelfId"] is not None
            or result["attemptId"] is not None or result["qr"] is not None):
            raise QQRuntimeError("IPC_PROTOCOL")
        if bind_identity and result["connected"] and result["attemptId"] is not None:
            with self.lock:
                closed = getattr(host, "closed", None)
                if (not runtime.started or runtime.host is not host
                    or getattr(host, "host_instance", None) != host_instance
                    or closed is not None and closed.is_set()
                    or self._qq_logging_out or login_revision != self._qq_login_revision):
                    return result
                data = self._read()
                account = data.get("qq", self._default("qq"))
                if not account["expectedSelfId"]:
                    # Only the manager's genuine current authenticated attempt
                    # supplies this pin. Cached metadata and channel health do not.
                    account["expectedSelfId"] = result["actualSelfId"]
                    account["policyRevision"] = int(account["policyRevision"]) + 1
                    data["qq"] = account
                    self._write(data)
        return result

    def _health(self, provider):
        from .coordinator import runtime
        if not runtime.started or not runtime.host:
            return None
        try:
            return runtime.host.request("channels.health", {"pluginId": "momo-" + provider}, timeout=3)
        except Exception:
            return None

    def _refresh(self):
        from .coordinator import runtime
        if runtime.started:
            runtime.refresh_social_plugins()

    def put(self, provider, values):
        if not isinstance(values, dict):
            raise SocialError("Account configuration must be an object")
        allowed = {"enabled", "accountId", "expectedSelfId", "permissions", "allowlistEnabled", "allowlist", "groupAllowlist", "proactivePolicy"}
        if set(values) - allowed:
            raise SocialError("Unknown account field; owner identity requires a verified challenge")
        with self.lock:
            data = self._read()
            old = data.get(provider, self._default(provider))
            account = copy.deepcopy(old)
            if values.get("enabled") is True:
                raise SocialError("Use the verified QQ connection action to enable managed chat")
            for flag in ("enabled", "allowlistEnabled"):
                if flag in values:
                    if not isinstance(values[flag], bool):
                        raise SocialError("Permission switches must be boolean")
                    account[flag] = values[flag]
            for key in ("accountId", "expectedSelfId"):
                if key in values:
                    account[key] = _identifier(values[key], key) if values[key] else ""
            if "permissions" in values:
                grants = values["permissions"]
                if not isinstance(grants, dict) or set(grants) - set(PERMISSIONS):
                    raise SocialError("Unknown permission")
                if any(not isinstance(value, bool) or value and not CAPABILITIES[key] for key, value in grants.items()):
                    raise SocialError("A requested permission is not supported")
                account["permissions"] = {**account["permissions"], **grants, **BASE_CAPABILITIES}
            for list_key in ("allowlist", "groupAllowlist"):
                if list_key not in values:
                    continue
                entries = values[list_key]
                if not isinstance(entries, list) or len(entries) > 200:
                    raise SocialError("Use at most 200 allowed contacts or groups")
                normalized = {}
                for entry in entries:
                    if not isinstance(entry, dict) or set(entry) - {"peerId", "label"}:
                        raise SocialError("Invalid allowed contact or group")
                    peer = _identifier(entry.get("peerId"), "contact identity")
                    if list_key == "groupAllowlist" and not re.fullmatch(r"[1-9][0-9]{0,19}", peer):
                        raise SocialError("Invalid QQ group number")
                    label = entry.get("label", "")
                    if not isinstance(label, str) or len(label) > 160:
                        raise SocialError("Invalid contact label")
                    normalized[peer] = {"peerId": peer, "label": label}
                account[list_key] = list(normalized.values())
            if "proactivePolicy" in values:
                proposed = values["proactivePolicy"]
                if not isinstance(proposed, dict) or set(proposed) - set(PROACTIVE_POLICY):
                    raise SocialError("Invalid proactive policy")
                policy = {**account["proactivePolicy"], **proposed}
                recipients = policy["recipientIds"]
                if (not isinstance(recipients, list) or len(recipients) > 200
                    or any(not isinstance(peer, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", peer) for peer in recipients)):
                    raise SocialError("Invalid proactive recipient list")
                policy["recipientIds"] = list(dict.fromkeys(recipients))
                for field, lower, upper in (("maxPerHour", 1, 60), ("minIntervalSeconds", 0, 86400),
                                             ("quietStart", 0, 23), ("quietEnd", 0, 23)):
                    if type(policy[field]) is not int or not lower <= policy[field] <= upper:
                        raise SocialError("Invalid proactive rate or quiet hours")
                account["proactivePolicy"] = policy
            required = ("accountId", "expectedSelfId")
            if account["enabled"] and not all(account[k] for k in required):
                raise SocialError("Configure the account identity first")
            if any(p != provider and row.get("accountId") == account["accountId"] for p, row in data.items()):
                raise SocialError("Each channel account needs a distinct identity")
            rebound = any(account[k] != old[k] for k in ("accountId", "expectedSelfId"))
            if rebound or values.get("enabled") is False:
                self._qq_login_revision += 1
            if rebound:
                account["ownerPeerId"] = None
                account.pop("ownerChallenge", None)
            # Old clients may keep submitting switches for the built-in QQ
            # capabilities. Such writes must not revoke active conversations.
            refresh = set(values) != {"permissions"} or account["permissions"] != old["permissions"]
            if refresh:
                account["policyRevision"] = int(old["policyRevision"]) + 1
            data[provider] = account
            self._write(data)
        if refresh:
            self._refresh()
        return self.get(provider)

    def host_configs(self):
        if os.environ.get("MOMO_DESKTOP_TOKEN") and sys.platform != "darwin":
            return []
        with self.lock:
            result = []
            for provider, row in self._read().items():
                if provider not in PROVIDERS or not row.get("enabled") or row.get("quarantined"):
                    continue
                result.append({"id": row["id"], "type": provider, "transport": "managed", "enabled": True,
                    "accountId": row["accountId"], "expectedSelfId": row["expectedSelfId"],
                    "permissions": row["permissions"],
                    "policyRevision": row["policyRevision"], "allowlistEnabled": row["allowlistEnabled"],
                    "allowlist": [p["peerId"] for p in row["allowlist"]],
                    "groupAllowlist": [p["peerId"] for p in row["groupAllowlist"]],
                    "proactivePolicy": copy.deepcopy(row["proactivePolicy"])})
            return result

    def _peer_allowed(self, account, peer):
        return not account["allowlistEnabled"] or peer in {p["peerId"] for p in account["allowlist"]}

    def _group_allowed(self, account, group_id):
        return bool(account["permissions"].get("groups") and group_id in {p["peerId"] for p in account["groupAllowlist"]})

    def _scope_allowed(self, account, peer):
        return self._group_allowed(account, peer[6:]) if peer.startswith("group:") else self._peer_allowed(account, peer)

    def _audience(self, account, peer):
        return "owner" if not peer.startswith("group:") and account.get("ownerPeerId") == peer else "social:" + hashlib.sha256(
            json.dumps([account["provider"], account["accountId"], peer], separators=(",", ":")).encode()).hexdigest()

    def authorize_event(self, event, *, group_relevant=False):
        if not mods.integration_root("momo.qq"):
            return None
        with self.lock:
            provider = event.get("source")
            if provider not in PROVIDERS:
                return None
            account = self._account(provider)
            peer, sender = event.get("peerId"), event.get("senderId")
            kind = event.get("conversationKind")
            if (not account["enabled"] or account.get("quarantined") or not account["permissions"]["receive"]
                or event.get("accountId") != account["accountId"] or event.get("selfId") != account["expectedSelfId"]
                or not isinstance(peer, str) or not peer or not isinstance(sender, str) or not sender
                or sender == account["expectedSelfId"] or not self._peer_allowed(account, sender)
                or not isinstance(event.get("text"), str) or len(event["text"]) > 16000
                or not isinstance(event.get("externalMessageId"), str) or not event["externalMessageId"]):
                return None
            if kind == "private":
                if sender != peer or peer.startswith("group:"):
                    return None
            elif kind == "group":
                group = event.get("groupId")
                if (not isinstance(group, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", group)
                    or peer != "group:" + group or not self._group_allowed(account, group)):
                    return None
            else:
                return None
            if "displayText" in event and (not isinstance(event["displayText"],str) or len(event["displayText"])>16000):
                return None
            attachments = event.get("attachments", [])
            if not isinstance(attachments, list) or len(attachments) > 10:
                return None
            if attachments:
                for item in attachments:
                    if (not isinstance(item, dict) or set(item) - {"mediaId", "elementId", "messageId", "kind", "name", "size", "mime"}
                        or not any(isinstance(item.get(key), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,160}", item[key]) for key in ("mediaId", "elementId"))
                        or any(key in item and (not isinstance(item[key], str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", item[key])) for key in ("mediaId", "elementId", "messageId"))
                        or item.get("kind") not in {"image", "audio", "video", "file"}
                        or not isinstance(item.get("name", ""), str) or len(item.get("name", "")) > 160
                        or type(item.get("size", 0)) is not int or not 0 <= item.get("size", 0) <= 9007199254740991):
                        return None
            if not event["text"].strip() and not attachments:
                return None
            event = {**event, "text": event["text"] or "[QQ attachment: " + ", ".join(item["kind"] for item in attachments) + "]"}
            revision = event.get("policyRevision")
            if revision is not None and revision != account["policyRevision"]:
                return None
            # The dedicated verification listener handles this credential. A
            # business-channel copy (including a replay) never enters dialogue.
            if re.fullmatch(r"momo-link-[A-Za-z0-9_-]{24}", event["text"].strip()):
                return None
            from .qq_context import accepted_quote, metadata
            details = metadata(event)
            reply = account["permissions"]["reply"]
            review = False
            self_quote = False
            if kind == "group" and reply and not details.get("mentionedSelf"):
                reply = False
                if account["permissions"].get("groupProactiveReply") is True:
                    from .qq_group_relevance import candidate
                    self_quote = accepted_quote(account, peer, details.get("replyMessageId"), details.get("replySequence"))
                    if candidate(details, self_quote=self_quote, text=event["text"]):
                        reply = group_relevant
                        review = not reply
            audience = self._audience(account, peer)
            return {**event, "qqMetadata": details, "policyRevision": account["policyRevision"], "audience": audience,
                    "pluginId": account["id"], "allowReply": reply, "reviewGroupRelevance": review, "quotesSelf": self_quote}

    def authorize_send(self, account_id, peer_id, revision, *, audience):
        if not mods.integration_root("momo.qq"):
            raise SocialError("Enable the QQ Mod first")
        with self.lock:
            account = next((row for provider, row in self._read().items()
                            if provider in PROVIDERS and row.get("provider") == provider and row.get("accountId") == account_id), None)
            if (not account or not account["enabled"] or account.get("quarantined")
                or not account["permissions"]["reply"] or account["policyRevision"] != revision
                or not self._scope_allowed(account, peer_id) or peer_id == account["expectedSelfId"]
                or audience != self._audience(account, peer_id)):
                raise SocialError("Reply permission or recipient scope changed")
            return {k: copy.deepcopy(v) for k, v in account.items() if k not in {"credentialRef", "ownerChallenge"}}

    def authorize_action(self, action, params, *, account_id=None, revision=None,
                         audience="owner", local_owner=False, consume=False, command_id=None):
        if not mods.integration_root("momo.qq"):
            raise SocialError("Enable the QQ Mod first")
        from .social_actions import authorize_action
        return authorize_action(self, action, params, account_id=account_id, revision=revision,
                                audience=audience, local_owner=local_owner, consume=consume, command_id=command_id)

    def filter_action_result(self, authorization, result):
        from .social_actions import filter_action_result
        return filter_action_result(self, authorization, result)

    def _proof_rpc(self, method, params):
        from .coordinator import runtime
        from ..core.plugin_host import HostError
        if not runtime.started or not runtime.host or not mods.integration_root("momo.qq"):
            raise QQBindingError("QQ_LISTENER_UNAVAILABLE")
        host = runtime.host
        try:
            result = host.request(method, params, timeout=45 if method == "qq.runtime.watchOwnerProof" else 3)
            if runtime.host is not host or not runtime.started:
                raise QQBindingError("QQ_LISTENER_UNAVAILABLE")
            return result
        except HostError as error:
            code = "QQ_LOGIN_REQUIRED" if str(error) in {"QQ_LOGIN_REQUIRED", "ACCOUNT_MISMATCH"} else "QQ_LISTENER_UNAVAILABLE"
            raise QQBindingError(code) from error

    def owner_challenge(self, provider, peer_id):
        from .social_actions import _id
        from .coordinator import runtime
        try:
            peer = _id(peer_id, "contact number")
        except SocialError as error:
            raise QQBindingError("QQ_BINDING_DENIED") from error
        with self._qq_proof_lock:
            with self.lock:
                account = self._account(provider)
                self_id = account["expectedSelfId"]
                if not account["enabled"] or not self_id:
                    raise QQBindingError("QQ_LOGIN_REQUIRED")
                if (account.get("quarantined") or self._qq_logging_out or peer == self_id
                    or not self._peer_allowed(account, peer)):
                    raise QQBindingError("QQ_BINDING_DENIED")
                login_revision = self._qq_login_revision
                snapshot = (account["accountId"], self_id, account["policyRevision"])
            code = "momo-link-" + secrets.token_urlsafe(18)
            digest = hashlib.sha256(code.encode()).hexdigest()
            expires_ms = int((time.time() + 300) * 1000)
            ready = self._proof_rpc("qq.runtime.watchOwnerProof", {
                "accountId": snapshot[0], "selfId": self_id, "peerId": peer,
                "proofHash": digest, "expiresAt": expires_ms,
            })
            if ready.get("ready") is not True or not ready.get("hostInstance"):
                raise QQBindingError("QQ_LISTENER_UNAVAILABLE")
            with self.lock:
                data = self._read()
                account = data.get(provider)
                if (not account or login_revision != self._qq_login_revision or not account["enabled"]
                    or account.get("quarantined") or self._qq_logging_out or
                    (account["accountId"], account["expectedSelfId"], account["policyRevision"]) != snapshot):
                    raise QQBindingError("QQ_BINDING_DENIED")
                rebind = account.get("ownerPeerId") is not None
                if rebind:
                    account["ownerPeerId"] = None
                    account["policyRevision"] += 1
                account["ownerChallenge"] = {"peerId": peer, "hash": digest, "expiresAt": expires_ms / 1000,
                                             "policyRevision": account["policyRevision"], "hostInstance": ready["hostInstance"]}
                self._write(data)
            if rebind and runtime.mode == "meeting":
                self._refresh()
        return {"challenge": code, "expiresAt": expires_ms / 1000}

    def handle_owner_proof(self, event):
        if not isinstance(event, dict) or not mods.integration_root("momo.qq"):
            return
        with self.lock:
            data = self._read()
            account = data.get("qq")
            challenge = account and account.get("ownerChallenge")
            sender = event.get("senderPeerId")
            if (not challenge or not account["enabled"] or account.get("quarantined") or self._qq_logging_out
                or challenge.get("policyRevision") != account["policyRevision"]
                or challenge["expiresAt"] <= time.time() or event.get("accountId") != account["accountId"]
                or event.get("selfId") != account["expectedSelfId"] or event.get("peerId") != challenge["peerId"]
                or not challenge.get("hostInstance") or challenge["hostInstance"] != event.get("hostInstance")
                or not isinstance(sender, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", sender)
                or sender == account["expectedSelfId"] or not self._peer_allowed(account, sender)
                or not self._peer_allowed(account, challenge["peerId"])
                or not isinstance(event.get("proofHash"), str) or not re.fullmatch(r"[0-9a-f]{64}", event["proofHash"])
                or not secrets.compare_digest(challenge["hash"], event["proofHash"])):
                return
            if sender == challenge["peerId"]:
                account["ownerPeerId"] = sender
                del account["ownerChallenge"]
            elif not challenge.get("senderMismatch"):
                challenge.update(senderMismatch=True, senderPeerId=sender)
            elif challenge.get("senderPeerId") and challenge["senderPeerId"] != sender:
                # More than one sender has the code; no unique correction can be suggested.
                del challenge["senderPeerId"]
            else:
                return
            self._write(data)

    def owner_binding_status(self, provider):
        snapshot = self._account(provider).get("ownerChallenge")
        listening = False
        if snapshot and snapshot["expiresAt"] > time.time():
            try:
                state = self._proof_rpc("qq.runtime.ownerProofStatus", {"proofHash": snapshot["hash"]})
                listening = state.get("listening") is True
            except QQBindingError:
                pass
        # A proof, logout, replacement or policy change may have arrived during
        # the RPC. Only the current eligible challenge may expose its sender.
        with self.lock:
            account = self._account(provider)
            challenge = account.get("ownerChallenge")
            result = {"ownerPeerId": account.get("ownerPeerId"), "challengeStatus": "idle",
                      "peerId": None, "senderPeerId": None, "expiresAt": None}
            if not challenge:
                return result
            result.update(peerId=challenge["peerId"], expiresAt=challenge["expiresAt"])
            if challenge["expiresAt"] <= time.time():
                result["challengeStatus"] = "expired"
            elif (not listening or not snapshot or snapshot["hash"] != challenge["hash"]
                  or not account["enabled"] or account.get("quarantined")
                  or challenge.get("policyRevision") != account["policyRevision"]):
                result["challengeStatus"] = "unavailable"
            elif challenge.get("senderMismatch"):
                result.update(challengeStatus="sender_mismatch", senderPeerId=challenge.get("senderPeerId"))
            else:
                result["challengeStatus"] = "waiting"
            return result

    def quarantine(self, provider):
        with self.lock:
            self._qq_login_revision += 1
            data = self._read()
            account = data.get(provider, self._default(provider))
            account["quarantined"] = True
            account["policyRevision"] += 1
            data[provider] = account
            self._write(data)
        self._refresh()

    def connect(self, provider, *, transport=None, _login_owner=None, _attempt=None):
        if os.environ.get("MOMO_DESKTOP_TOKEN") and sys.platform != "darwin":
            raise SocialError("QQ is not supported on this platform")
        from .coordinator import runtime
        with self.lock:
            if _login_owner is not None and not self._owns_login(_login_owner):
                raise QQRuntimeError("ATTEMPT_CANCELLED")
            if self._qq_logging_out:
                raise SocialError("QQ logout is in progress; log in again before enabling chat")
            data = self._read()
            original = copy.deepcopy(data.get(provider, self._default(provider)))
        if transport not in {None, "managed"}:
            raise SocialError("Unsupported QQ transport")
        if _login_owner is not None and original.get("quarantined"):
            raise SocialError("Reconcile and resume this QQ account before messaging")
        # No account lock is held while the RPC reader may admit messages.
        # Bind and enable together below, preserving this snapshot's strict CAS.
        native = self._request_qq_runtime("status")
        if _attempt is not None and native["attemptId"] != _attempt:
            raise QQRuntimeError("ATTEMPT_CANCELLED")
        if not native["connected"] or not native.get("actualSelfId"):
            raise SocialError("Log in to the managed QQ account before enabling chat")
        if original["expectedSelfId"] and native["actualSelfId"] != original["expectedSelfId"]:
            raise SocialError("The logged-in QQ account does not match the bound account")
        if runtime.started:
            for row in runtime._unresolved_commands():
                try:
                    payload = json.loads(row["payload"])
                    params = payload.get("params", payload)
                    blocked = params.get("accountId") == original["accountId"]
                except (ValueError, TypeError, AttributeError):
                    blocked = True
                if blocked:
                    raise SocialError("Reconcile this account's pending operation before changing its connection")
        if _login_owner is not None and original["enabled"]:
            active = self.get(provider)
            if (active["status"] == "connected" and active.get("actualSelfId") == native["actualSelfId"]
                and active["policyRevision"] == original["policyRevision"]):
                return active
        with self.lock:
            if _login_owner is not None and not self._owns_login(_login_owner):
                raise QQRuntimeError("ATTEMPT_CANCELLED")
            if self._qq_logging_out:
                raise SocialError("QQ logout is in progress; log in again before enabling chat")
            data = self._read()
            current = data.get(provider, self._default(provider))
            if _login_owner is not None and current.get("quarantined"):
                raise SocialError("Reconcile and resume this QQ account before messaging")
            if _login_owner is None and current != original:
                raise SocialError("QQ settings changed while verifying the account; try connecting again")
            # An explicit QR may complete while a status poll pins this same
            # identity or the player edits their grants. Keep the latest policy.
            if current.get("expectedSelfId") not in ("", native["actualSelfId"]):
                raise QQRuntimeError("ACCOUNT_MISMATCH")
            account = current
            if not account["expectedSelfId"]:
                account["expectedSelfId"] = native["actualSelfId"]
                account["ownerPeerId"] = None
                account.pop("ownerChallenge", None)
            account.update({"transport": "managed", "enabled": True, "quarantined": False,
                            "policyRevision": int(current["policyRevision"]) + 1})
            data[provider] = account
            self._write(data)
        try:
            self._refresh()
            result = self.get(provider)
            if (result["status"] == "connected" and result.get("actualSelfId") == account["expectedSelfId"]
                and result["policyRevision"] == account["policyRevision"] and result["transport"] == "managed"):
                return result
        except Exception:
            pass
        # Authentication and transport health are distinct. Preserve the bound
        # account and policy, but never leave a failed business connection enabled.
        with self.lock:
            data = self._read()
            current = data.get(provider, self._default(provider))
            if current["policyRevision"] == account["policyRevision"]:
                current["enabled"] = False
                current["quarantined"] = original.get("quarantined", False)
                current["policyRevision"] += 1
                data[provider] = current
                self._write(data)
        try:
            self._refresh()
        except Exception:
            pass
        raise SocialError("Managed QQ chat connection could not be verified; it remains disabled")

    def disconnect(self, provider):
        return self.put(provider, {"enabled": False})

    def resume(self, provider):
        """Compatibility entry; use the same verified enable action as the UI."""
        with self.lock:
            account = self._account(provider)
            if not account.get("quarantined"):
                raise SocialError("This account is not awaiting explicit resumption")
        return self.connect(provider, transport="managed")

    def records(self, provider):
        account = self.get(provider)
        if not db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox'"):
            return {"records": []}
        records = []
        bound_records = []
        for row in db.query("SELECT * FROM outbox ORDER BY at DESC LIMIT 500"):
            try:
                payload = json.loads(row["payload"])
                params = payload.get("params", payload)
                if params.get("accountId") != account["accountId"] or params.get("pluginId") != account["id"]:
                    continue
                receipt = json.loads(row["receipt"] or "{}")
                records.append({"commandId": row["command_id"], "status": row["status"],
                    "peerId": params.get("peerId"), "createdAt": row["at"], "action": params.get("action") or "automatic.reply",
                    "executorQuiescent": account.get("executorQuiescent") is True,
                    "evidence": receipt.get("evidence") or receipt.get("deliveryEvidence")})
                if account["expectedSelfId"] and params.get("selfId") == account["expectedSelfId"] and isinstance(params.get("peerId"), str):
                    bound_records.append(records[-1])
                if len(records) >= 100:
                    break
            except (ValueError, AttributeError):
                continue
        if bound_records:
            from .qq_names import cache, conversation_name, recorded_names
            peers = [record["peerId"] for record in bound_records]
            _, names = cache.resolve(account, peers)
            prior = recorded_names(account["accountId"], account["expectedSelfId"],
                                   [(peer, "") for peer in peers if peer not in names])
            for record in bound_records:
                peer = record["peerId"]
                label = conversation_name(peer, names, prior.get((peer, "")))
                if label:
                    record["peerName"] = label
        return {"records": records}


social = SocialAccounts()
