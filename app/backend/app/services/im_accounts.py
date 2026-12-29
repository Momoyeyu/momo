"""Private registration and grant snapshots for reviewed text adapters.

The channel lifecycle lives in the coordinator. No live transport, secret or
login token belongs in a portable save, the bot descriptor or a list response.
"""
from __future__ import annotations

from typing import get_args
import threading
import uuid

from pydantic import ValidationError

from ..contracts import im
from ..core.credentials import credentials, CredentialError
from . import im_identity, mods
from .social_accounts import PrivateAccounts, SocialError

CODES = frozenset(get_args(im.ErrorCode))
STATUSES = frozenset(get_args(im.Status))
SCOPES = ("receive", "reply")
CAPABILITIES = {*SCOPES, "groups", "directMention", "threads"}


class IMError(SocialError):
    def __init__(self, code="CONFIG"):
        self.code = code if isinstance(code, str) and code in CODES else "CONNECTION_FAILED"
        super().__init__(self.code)


def providers():
    """A descriptor comes from the active trusted package registry only."""
    registrations = getattr(mods, "im_providers", None)
    if registrations is None:
        return {}
    found = {}
    for descriptor in registrations():
        if descriptor["kind"] != "bot":
            continue
        key = descriptor["provider"]
        if (key in im_identity.RESERVED or descriptor["pluginId"] in {"momo-qq", "momo-wechat"}
                or descriptor["version"] != im.VERSION or key in found):
            raise IMError()
        caps = {name: True for name in descriptor["capabilities"] if name in CAPABILITIES}
        if not all(cap in caps for cap in SCOPES):
            raise IMError()
        if "directMention" not in caps:
            caps.pop("groups", None)
        settings = descriptor["settings"]
        found[key] = im.IMProvider(
            id=key, version=im.VERSION, name=descriptor["name"], modId=descriptor["modId"],
            pluginId=descriptor["pluginId"], kind="bot", auth=settings["auth"], fields=settings["fields"],
            capabilities=caps,
        ).model_dump()
    return found


def selected(catalog, provider):
    if provider not in catalog:
        raise IMError()
    return catalog[provider]


def _supports(account, descriptor):
    return (descriptor is not None and descriptor["modId"] == account["modId"]
            and descriptor["pluginId"] == account["pluginId"] and descriptor["auth"] == account["auth"])


def policy(account):
    """Transmit only the grants. Group display labels are not identities."""
    return {
        "permissions": dict(account["permissions"]),
        **({"ownerPeerId": account["ownerPeerId"]} if account["ownerPeerId"] else {}),
        "groupAllowlist": [{"peerId": group["peerId"], "memberIds": list(group["memberIds"])}
                           for group in account["groupAllowlist"]],
    }


def public(account, descriptor, state=None):
    hints = {k + "Hint": im_identity.hint(account.get(k)) for k in descriptor["fields"] if account["configured"]}
    connected = state or {}
    return im.IMAccount(
        id=account["provider"], provider=account["provider"], name=descriptor["name"],
        accountId=account["accountId"], policyRevision=account["policyRevision"],
        slotNumber=account.get("slotNumber"), accountLabel=hints.get("appIdHint") or hints.get("selfIdHint"),
        enabled=account["enabled"], status=connected.get("status", "disconnected"), code=connected.get("code"),
        configured=account["configured"], hasCredential=bool(account.get("credentialRef")),
        permissions=account["permissions"], groupAllowlist=account["groupAllowlist"], **hints,
    ).model_dump(exclude_none=True)


def bind(account, channel_id):
    return im.IMBinding(
        source=account["provider"], channelId=channel_id,
        **{k: account[k] for k in ("pluginId", "accountId", "appId", "tenantId", "selfId", "policyRevision")},
    ).model_dump()


def _erase(account):
    ref = account.get("credentialRef")
    if not ref:
        return
    try:
        credentials.revoke(ref, plugin_id=account["pluginId"], provider=account["provider"],
                           account_key=im_identity.account_key(account))
    except CredentialError:
        # Missing, revoked and foreign records must never be resolved or overwritten.
        pass


def secret(account):
    if account["auth"] == "none":
        return {}
    try:
        value = credentials.resolve(account["credentialRef"], plugin_id=account["pluginId"],
                                    provider=account["provider"], account_key=im_identity.account_key(account),
                                    required_scopes=SCOPES, activity_scopes=SCOPES)
        raw = value.get("appSecret")
        if (not isinstance(raw, str) or not raw.strip() or len(raw) > 4096 or not raw.isprintable()
                or not raw.isascii()):
            raise IMError("AUTH_FAILED")
        return {"credential": raw}
    except (KeyError, CredentialError, OSError, TypeError, ValueError, AttributeError):
        raise IMError("AUTH_FAILED") from None


def _cleared(account):
    return {
        **account, "configured": False, "enabled": False,
        "credentialRef": None, "ownerPeerId": None, "groupAllowlist": [],
        "permissions": {"receive": False, "reply": False, "groups": False},
        "policyRevision": account["policyRevision"] + 1,
    }


class IMAccounts(PrivateAccounts):
    """One slot per application. Keep the slot for dedup and unknown receipts after clearing."""

    filename = "im-v1.json"
    lock = threading.RLock()

    def _read(self):
        # Registration order is durable. Count all slots, including cleared and
        # disconnected ones, before reducing the collection for the phone.
        rows = super()._read()
        counts = {}
        for row in rows.values():
            key = row["provider"]
            counts[key] = counts.get(key, 0) + 1
            row["slotNumber"] = counts[key]
        return rows

    def _snapshot(self, descriptor, selection):
        account = self._read().get(selection.accountId)
        if (not account or not _supports(account, descriptor) or account["provider"] != descriptor["id"]
                or account["accountId"] != selection.accountId or account["policyRevision"] != selection.policyRevision):
            raise IMError("STALE_CONFIG")
        return account

    def read(self, descriptor, selection):
        with self.lock:
            return self._snapshot(descriptor, selection)

    def rows(self, catalog):
        with self.lock:
            if not catalog:
                return []
            return [row for key, row in self._read().items() if key == row["accountId"]
                    and _supports(row, catalog.get(row["provider"]))]

    def phone_accounts(self):
        catalog = providers()
        return [
            public(row, catalog[row["provider"]], self.state(row)) |
            {"capabilities": catalog[row["provider"]]["capabilities"]} |
            {key: row[key] for key in ("pluginId", "appId", "tenantId", "selfId", "ownerPeerId")}
            for row in self.rows(catalog) if row["configured"] and row["enabled"]
        ]

    def listing(self):
        catalog = providers()
        return {
            "providers": list(catalog.values()),
            "accounts": [public(a, catalog[a["provider"]], self.state(a)) for a in self.rows(catalog)],
        }

    def state(self, account):
        from .plugin_session import runtime
        return runtime.im_status(account)

    def registration(self, descriptor, form):
        """Normalize only missing schema fields, never repair a missing required value."""
        fields = descriptor["fields"]
        if descriptor["auth"] == "appSecret" and not {"appId", "tenantId"} <= set(fields):
            raise IMError()
        generated = {}
        for name in ("appId", "tenantId", "selfId"):
            value = getattr(form, name)
            if name in fields:
                if value is None and not (name == "selfId" and descriptor["auth"] == "appSecret"):
                    raise IMError()
            elif name in form.model_fields_set:
                raise IMError()
            else:
                generated[name] = None
        if generated:
            old = self.read(descriptor, form) if form.accountId else None
            for name in generated:
                generated[name] = old[name] if old else "local_" + uuid.uuid4().hex
            form = form.model_copy(update=generated)
        self.check_registration(descriptor, form)
        return form

    def check_registration(self, descriptor, form):
        with self.lock:
            if form.accountId is None:
                if form.policyRevision != 0 or len(self._read()) >= 64:
                    raise IMError()
                old = None
            else:
                old = self._snapshot(descriptor, form)
                if old["appId"] != form.appId or old["tenantId"] != form.tenantId:
                    raise IMError("IDENTITY_MISMATCH")
            if any(row["provider"] == descriptor["id"] and row["accountId"] != form.accountId
                   and (row["appId"] == form.appId or "appId" not in descriptor["fields"]
                        and row["selfId"] == form.selfId and ("tenantId" not in descriptor["fields"]
                        or row["tenantId"] == form.tenantId)) for row in self._read().values()):
                raise IMError("STALE_CONFIG")
            if descriptor["auth"] == "appSecret":
                raw = form.appSecret.get_secret_value() if form.appSecret else ""
                if not raw.strip() or not raw.isprintable() or not raw.isascii():
                    raise IMError("AUTH_FAILED")
            elif form.appSecret is not None or not form.selfId:
                raise IMError()
            return old

    def register(self, descriptor, form: im.IMCredentials, self_id: str):
        with self.lock:
            old = self.check_registration(descriptor, form)
            if old and old["selfId"] != self_id or form.selfId is not None and form.selfId != self_id:
                raise IMError("IDENTITY_MISMATCH")
            ordinal = old["slotNumber"] if old else 1 + sum(
                saved["provider"] == descriptor["id"] for saved in self._read().values())
            account = {
                "slotNumber": ordinal,
                "accountId": form.accountId or uuid.uuid4().hex, "provider": descriptor["id"],
                "pluginId": descriptor["pluginId"], "modId": descriptor["modId"], "auth": descriptor["auth"],
                "appId": form.appId, "tenantId": form.tenantId, "selfId": self_id,
                "policyRevision": form.policyRevision + 1, "configured": True, "enabled": False,
                "permissions": {"receive": True, "reply": True, "groups": False},
                "ownerPeerId": None, "groupAllowlist": [], "credentialRef": None,
            }
            try:
                bind(account, "probe")
            except ValidationError:
                raise IMError("IDENTITY_MISMATCH") from None
            if form.appSecret:
                account["credentialRef"] = credentials.put(
                    provider=account["provider"], account_key=im_identity.account_key(account),
                    plugin_id=account["pluginId"], secret={"appSecret": form.appSecret.get_secret_value()},
                    declared_scopes=SCOPES, granted_scopes=SCOPES)
            try:
                self._write(self._read() | {account["accountId"]: account})
            except Exception:
                _erase(account)
                raise
            if old:
                _erase(old)
            return account

    def update(self, descriptor, selection, *, enabled=False):
        with self.lock:
            row = self._snapshot(descriptor, selection)
            if isinstance(selection, im.IMClear):
                updated = _cleared(row)
            else:
                if not row["configured"]:
                    raise IMError("AUTH_FAILED")
                updated = {**row, "enabled": enabled, "policyRevision": row["policyRevision"] + 1}
                if isinstance(selection, im.IMConfigure):
                    fields = selection.model_dump(exclude_unset=True)
                    if not fields.keys() & {"ownerPeerId", "permissions", "groupAllowlist"}:
                        raise IMError()
                    if "ownerPeerId" in fields and "ownerPeerId" not in descriptor["fields"]:
                        raise IMError("UNSUPPORTED")
                    for key in ("groupAllowlist", "ownerPeerId"):
                        if key in fields:
                            updated[key] = fields[key]
                    if "permissions" in fields:
                        updated["permissions"] = {**row["permissions"], **fields["permissions"]}
                self.check_grants(descriptor, updated)
            self._write(self._read() | {updated["accountId"]: updated})
            if isinstance(selection, im.IMClear):
                _erase(row)
            return updated

    @staticmethod
    def check_grants(descriptor, row):
        if not row["configured"] or not _supports(row, descriptor):
            raise IMError("STALE_CONFIG")
        groups = row["permissions"]["groups"]
        if (groups or row["groupAllowlist"]) and not all(
                descriptor["capabilities"].get(cap) for cap in ("groups", "directMention")):
            raise IMError("UNSUPPORTED")
        if row["selfId"] == row["ownerPeerId"] or any(
                row["selfId"] in group["memberIds"] for group in row["groupAllowlist"]):
            raise IMError()
        if row["enabled"] and (not row["ownerPeerId"] and not (groups and row["groupAllowlist"])):
            raise IMError("PERMISSION_DENIED")

    def forget_mod(self, mod_id):
        with self.lock:
            data = self._read()
            old = [row for row in data.values() if row["modId"] == mod_id and row["configured"]]
            if old:
                self._write(data | {row["accountId"]: _cleared(row) for row in old})
                for row in old:
                    _erase(row)
            return old


accounts = IMAccounts()
