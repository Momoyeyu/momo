"""QQ account storage, effective policy, and the read-only connection snapshot.

Directory and prompt readers use the same account file and scope checks as
login. Reading a snapshot never starts a host or changes a login attempt.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path
import tempfile
import threading

from ..core import state
from ..core.private_profile import store_directory
from . import phone_events
from .plugin_session import runtime


class SocialError(ValueError):
    pass


class QQAccountChanged(SocialError):
    """The settings form refers to an outdated QQ account or policy."""


PROVIDERS = ("qq",)
BASE_CAPABILITIES = dict.fromkeys(("receive", "reply", "contacts", "history", "media"), True)
PERMISSIONS = {
    **BASE_CAPABILITIES,
    "proactive": False,
    "friendRequests": False,
    "groups": False,
    "groupManagement": False,
    "groupProactiveReply": False,
}
CAPABILITIES = {**dict.fromkeys(PERMISSIONS, True), "ownerBinding": True}
PROACTIVE_POLICY = {
    "recipientIds": [],
    "maxPerHour": 6,
    "minIntervalSeconds": 60,
    "quietStart": 22,
    "quietEnd": 8,
}


class AccountStore:
    # Only the currently selected profile is active. All tools, including
    # concurrent directory refreshes, share its read/modify/write boundary.
    lock = threading.RLock()

    def _path(self, data_dir=None):
        return store_directory(data_dir or state.DATA_DIR, "social") / "accounts.json"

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
                # Older accounts already have an explicit all/allowlist policy.
                # Keep it. A fresh profile cannot start replying before setup.
                # Preserve the original audience only for the one login which
                # actually owned it before we partitioned by QQ self ID.
                if "ownerOnly" not in account:
                    account.setdefault("legacyAudienceSelf", account.get("expectedSelfId") or None)
                account = {**self._default("qq"), "ownerOnly": False, **account}
                if type(account["ownerOnly"]) is not bool:
                    raise SocialError("Invalid QQ conversation scope")
                account["permissions"] = {
                    **PERMISSIONS,
                    **account.get("permissions", {}),
                    **BASE_CAPABILITIES,
                }
                account["proactivePolicy"] = {
                    **copy.deepcopy(PROACTIVE_POLICY),
                    **account.get("proactivePolicy", {}),
                }
                if not managed:
                    account["enabled"] = False
                account["transport"] = "managed"
                for key in ("endpoint", "token", "credentialRef", "ownerChallenge"):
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
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=path.parent, delete=False
            ) as out:
                temp = Path(out.name)
                os.chmod(temp, 0o600)
                json.dump(content, out, ensure_ascii=False)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp, path)
            phone_events.changed("account")
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)

    def _default(self, provider):
        if provider not in PROVIDERS:
            raise SocialError("Unsupported personal-account provider")
        return {
            "provider": provider,
            "id": "momo-" + provider,
            "accountId": provider + "-main",
            "expectedSelfId": "",
            "transport": "managed",
            "enabled": False,
            "permissions": dict(PERMISSIONS),
            "ownerOnly": True,
            "allowlistEnabled": False,
            "allowlist": [],
            "groupAllowlist": [],
            "proactivePolicy": copy.deepcopy(PROACTIVE_POLICY),
            "ownerPeerId": None,
            "policyRevision": 0,
            "quarantined": False,
        }

    def _account(self, provider):
        return self._read().get(provider, self._default(provider))

    def get(self, provider):
        with self.lock:
            account = copy.deepcopy(self._account(provider))
        value = {key: copy.deepcopy(account.get(key)) for key in self._default(provider)}
        value["capabilities"] = dict(CAPABILITIES)
        value["status"] = (
            "quarantined"
            if account.get("quarantined")
            else "disconnected"
            if account["enabled"]
            else "disabled"
        )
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
                    value["capabilities"] = {
                        k: bool(v and supported.get(k, k == "ownerBinding"))
                        for k, v in CAPABILITIES.items()
                    }
                    # Reply selection runs locally for every adapter that supports groups.
                    value["capabilities"]["groupProactiveReply"] = value["capabilities"]["groups"]
        return value

    def _health(self, provider):
        if not runtime.started or not runtime.host:
            return None
        try:
            return runtime.host.request("channels.health", {"pluginId": "momo-" + provider}, timeout=3)
        except Exception:
            return None

    @staticmethod
    def _allowed_people(account):
        """None is unrestricted. An empty list deliberately admits nobody."""
        if account.get("ownerOnly"):
            return [account["ownerPeerId"]] if account.get("ownerPeerId") else []
        if account["allowlistEnabled"]:
            return [row["peerId"] for row in account["allowlist"]]
        return None

    def _peer_allowed(self, account, peer):
        people = self._allowed_people(account)
        return people is None or peer in people

    def _group_allowed(self, account, group_id):
        return bool(
            account["permissions"].get("groups")
            and group_id in {p["peerId"] for p in account["groupAllowlist"]}
        )

    def _scope_allowed(self, account, peer):
        return (
            self._group_allowed(account, peer[6:])
            if peer.startswith("group:")
            else self._peer_allowed(account, peer)
        )

    def _audience(self, account, peer):
        if not peer.startswith("group:") and account.get("ownerPeerId") == peer:
            return "owner"
        route = [account["provider"], account["accountId"], peer]
        if not account.get("legacyAudienceSelf") or account["legacyAudienceSelf"] != account["expectedSelfId"]:
            route.append(account["expectedSelfId"])
        return "social:" + hashlib.sha256(json.dumps(route, separators=(",", ":")).encode()).hexdigest()


accounts = AccountStore()
