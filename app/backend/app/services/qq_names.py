"""QQ display names from the signed adapter, scoped to one bound account."""
import hashlib
import json
import os
import stat
import re
import threading
import time
from collections import OrderedDict

from .social_accounts import accounts
from . import mods, phone_events
from .plugin_session import runtime
from ..core import state
from ..core.plugin_host import HostError
from ..core.qq_install import _write_private


MAX_BATCH = 100
CACHE_SIZE = 512
TTL = 60
RETRY_DELAY = 5
_PEER = re.compile(r"(?:group:)?[1-9][0-9]{0,19}")


def _clean(value):
    if isinstance(value, str):
        return value.strip()[:160] or None
    return None


def _display_name(value, peer):
    name = _clean(value)
    return name if name not in {peer, peer.removeprefix("group:")} else None


def _preferred(peer, *candidates):
    for value in candidates:
        if name := _display_name(value, peer):
            return name
    return None


def _clean_profile(peer, row):
    keys = ("groupName",) if peer.startswith("group:") else ("remark", "nickname")
    return {k: name for k in keys if (name := _display_name(row.get(k), peer))}


def private_name(peer, profile, recorded=None):
    recorded = recorded or {}
    candidates = ((profile.get("remark"), profile.get("nickname"), recorded.get("nickname"), recorded.get("groupCard"))
                  if profile else (recorded.get("remark"), recorded.get("nickname"), recorded.get("groupCard")))
    return _preferred(peer, *candidates)


def conversation_name(peer, names, recorded=None):
    profile = names.get(peer, {})
    if peer.startswith("group:"):
        return _preferred(peer, profile.get("groupName"), (recorded or {}).get("groupName"))
    return private_name(peer, profile, recorded)


def recorded_names(account_id, self_id, targets):
    """Most recent usable QQ metadata in this account and conversation."""
    from ..core import db

    targets = list(dict.fromkeys((peer, sender) for peer, sender in targets if peer))
    if not targets or not self_id:
        return {}
    rows = db.query("""
        WITH targets AS (
          SELECT json_extract(value,'$[0]') AS peer, json_extract(value,'$[1]') AS sender FROM json_each(?)
        ), labels AS (
          SELECT seq,peer_id,sender_id,
                 nullif(nullif(nullif(trim(json_extract(qq_metadata,'$.groupName')),''),peer_id),substr(peer_id,7)) AS group_name,
                 nullif(nullif(trim(json_extract(qq_metadata,'$.remark')),''),coalesce(nullif(sender_id,''),peer_id)) AS remark,
                 nullif(nullif(trim(json_extract(qq_metadata,'$.nickname')),''),coalesce(nullif(sender_id,''),peer_id)) AS nickname,
                 nullif(nullif(trim(json_extract(qq_metadata,'$.groupCard')),''),coalesce(nullif(sender_id,''),peer_id)) AS card
          FROM inbox WHERE source='qq' AND account_id=? AND self_id=?
        )
        SELECT peer,sender,(
          SELECT json_object('groupName',group_name,'remark',remark,'nickname',nickname,'groupCard',card)
          FROM labels WHERE peer_id=targets.peer AND (targets.sender='' OR sender_id=targets.sender)
            AND CASE WHEN targets.sender='' AND targets.peer LIKE 'group:%' THEN group_name IS NOT NULL
                     ELSE coalesce(remark,nickname,card) IS NOT NULL END
          ORDER BY seq DESC LIMIT 1
        ) AS display FROM targets
    """, (json.dumps(targets), account_id, self_id))
    return {(row["peer"], row["sender"]): json.loads(row["display"]) for row in rows if row["display"]}


class NameCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.file_lock = threading.Lock()
        self.scope = None
        self.flight = None
        self.entries = OrderedDict()
        self.self_name = None
        self.self_refresh = 0

    def _snapshot_path(self, account_id, identity, directory=None):
        directory = accounts._path(directory).parent
        key = hashlib.sha256(json.dumps([account_id, identity]).encode()).hexdigest()
        return directory / f"qq-names-{key}.json"

    def _read_snapshot(self, account_id, identity, directory=None):
        path = self._snapshot_path(account_id, identity, directory)
        try:
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 2 * 1024 * 1024
                or os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077)
                or any(parent.is_symlink() for parent in path.parents)):
                return {}
            saved = json.loads(path.read_bytes())
            if not isinstance(saved, dict) or (saved.get("accountId"), saved.get("selfId")) != (account_id, identity):
                return {}
            return saved
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _write_snapshot(path, snapshot):
        try:
            if path.parent.is_dir() and not any(parent.is_symlink() for parent in path.parents):
                _write_private(path, json.dumps(snapshot, ensure_ascii=False).encode())
        except OSError:
            pass  # Display names still work in memory on a read-only or full disk.

    def _restore(self, scope):
        saved = self._read_snapshot(scope[3], scope[4], scope[0])
        self.self_name = _display_name(saved.get("selfNickname"), scope[4])
        profiles = saved.get("names")
        if not isinstance(profiles, dict):
            return
        for peer, row in list(profiles.items())[-CACHE_SIZE:]:
            if _PEER.fullmatch(peer) and isinstance(row, dict):
                cleaned = _clean_profile(peer, row)
                if row.get("remark") == "" and not peer.startswith("group:"):
                    cleaned["remark"] = ""
                if cleaned:
                    self.entries[peer] = (0, cleaned)

    def _persist(self, scope):
        # Never hold the in-memory lock during fsync or a native request.
        with self.file_lock:
            with self.lock:
                if scope != self.scope:
                    return
                saved = {"accountId": scope[3], "selfId": scope[4], "selfNickname": self.self_name,
                         "names": {peer: profile for peer, (_, profile) in self.entries.items() if profile}}
            if self._current(scope):
                self._write_snapshot(self._snapshot_path(scope[3], scope[4], scope[0]), saved)

    def update_remark(self, account_id, self_id, peer, remark):
        """Keep an acknowledged native clear distinct from a cache miss."""
        directory = state.DATA_DIR
        if remark and not _display_name(remark, peer):
            remark = ""
        with self.file_lock:
            saved = self._read_snapshot(account_id, self_id, directory)
            names = saved.get("names")
            if not isinstance(names, dict):
                names = {}
            prior = names.get(peer)
            entry = {**(_clean_profile(peer, prior) if isinstance(prior, dict) else {}), "remark": remark}
            with self.lock:
                if self.scope and self.scope[3:5] == (account_id, self_id):
                    entry = {**self.entries.get(peer, (0, entry))[1], "remark": remark}
                    self.entries[peer] = (0, entry)
                    self.flight = None
            names.pop(peer, None)
            names[peer] = entry
            snapshot = {**saved, "accountId": account_id, "selfId": self_id, "names": dict(list(names.items())[-CACHE_SIZE:])}
            self._write_snapshot(self._snapshot_path(account_id, self_id, directory), snapshot)
        phone_events.changed("conversation")

    @staticmethod
    def _scope(host, account):
        return (state.DATA_DIR, host, getattr(host, "host_instance", None), account.get("accountId"),
                account.get("expectedSelfId"), account.get("policyRevision"), account.get("enabled"))

    @staticmethod
    def _settings_peers(account):
        peers = {row["peerId"] for row in account.get("allowlist", [])}
        peers.update("group:" + row["peerId"] for row in account.get("groupAllowlist", []))
        peers.update(account.get("proactivePolicy", {}).get("recipientIds", []))
        peers.add(account.get("ownerPeerId"))
        return peers

    def _current(self, scope):
        saved = accounts._account("qq")
        return (not saved.get("quarantined") and mods.integration_root("momo.qq")
                and self._scope(runtime.host, saved) == scope)

    def _refresh(self, scope, flight, missing, settings_ids):
        try:
            for offset in range(0, max(1, len(missing)), MAX_BATCH):
                if not self._current(scope):
                    return
                batch = missing[offset:offset + MAX_BATCH]
                params = {"accountId": scope[3], "selfId": scope[4], "policyRevision": scope[5], "peerIds": batch}
                configured = [peer for peer in batch if peer in settings_ids]
                if configured:
                    params["settingsPeerIds"] = configured
                try:
                    result = scope[1].request("channels.conversationNames", params, timeout=4)
                except HostError:
                    result = None
                if not self._current(scope):
                    return
                with self.lock:
                    if self.scope != scope or self.flight is not flight:
                        return
                    changed = self._store(result, scope[4], batch)
                if changed:
                    self._persist(scope)
                    phone_events.changed("conversation")
        finally:
            with self.lock:
                if self.flight is flight:
                    self.flight = None
                flight.set()

    def _store(self, result, identity, batch):
        now = time.monotonic()
        changed = False
        if isinstance(result, dict) and result.get("selfId") != identity:
            self.entries.clear()
            self.self_name = None
            self.self_refresh = now + RETRY_DELAY
            return
        if not isinstance(result, dict) or not isinstance(result.get("conversations"), list):
            self.self_refresh = now + RETRY_DELAY
            for peer in batch:
                self.entries[peer] = (now + RETRY_DELAY, self.entries.get(peer, (0, {}))[1])
        else:
            nickname = _preferred(identity, result.get("selfNickname"), self.self_name)
            changed = self.self_name != nickname
            self.self_name = nickname
            self.self_refresh = now + (TTL if self.self_name else RETRY_DELAY)
            profiles = {}
            for row in result["conversations"][:MAX_BATCH]:
                if not isinstance(row, dict) or not isinstance(row.get("peerId"), str) or row["peerId"] not in batch:
                    continue
                profiles[row["peerId"]] = _clean_profile(row["peerId"], row)
            for peer in batch:
                previous = self.entries.get(peer, (0, {}))[1]
                fresh = profiles.get(peer)
                # An incomplete directory or an ID-only placeholder contains no
                # evidence that the account holder removed a previously known name.
                profile = fresh or previous
                changed |= previous != profile
                self.entries[peer] = (now + (TTL if fresh else RETRY_DELAY), profile)
        while len(self.entries) > CACHE_SIZE:
            self.entries.popitem(last=False)
        return changed

    def resolve(self, account, peers, *, settings=False, wait=False, owner_preview=False):
        """Polls return immediately. One-shot reads may wait for the shared native batch."""

        empty = (None, {})
        identity = account.get("expectedSelfId")
        host = runtime.host
        if (not identity or not host or not runtime.started or type(account.get("policyRevision")) is not int
            or account.get("status") == "quarantined"):
            return empty
        scope = self._scope(host, account)
        actual = account.get("actualSelfId")
        if actual and actual != identity:
            with self.lock:
                if self.scope == scope:
                    self.scope = None
            return empty
        ids = list(dict.fromkeys(peer for peer in peers if isinstance(peer, str) and _PEER.fullmatch(peer)
                                 and peer != identity))
        configured = self._settings_peers(account) if settings else set()
        online = actual == identity and account.get("status") == "connected"
        if settings and owner_preview and online and len(ids) == 1 and ids[0].isdigit():
            # One typed number in the authenticated local form. This does not
            # grant a channel, add a friend, or change a model-visible scope.
            configured.add(ids[0])
        ids = [peer for peer in ids if (account.get("enabled") and accounts._scope_allowed(account, peer)) or peer in configured]
        wait = wait or settings
        deadline = time.monotonic() + 8 if wait else 0
        while self._current(scope):
            with self.lock:
                if self.scope != scope:
                    self.scope = scope
                    self.flight = None
                    self.entries.clear()
                    self.self_name = None
                    self.self_refresh = 0
                    self._restore(scope)
                now = time.monotonic()
                missing = [peer for peer in ids if (online or peer in configured) and
                           (peer not in self.entries or self.entries[peer][0] <= now)]
                if missing or self.self_refresh <= now:
                    if self.flight is None:
                        self.flight = threading.Event()
                        threading.Thread(target=self._refresh, args=(scope, self.flight, missing, configured),
                                         name="momo-qq-names", daemon=True).start()
                    flight = self.flight
                else:
                    flight = None
                names = {peer: dict(self.entries[peer][1]) for peer in ids if peer in self.entries and self.entries[peer][1]}
                result = (self.self_name, names)
            if not wait or not flight or now >= deadline or not flight.wait(deadline - now):
                return result if self._current(scope) else empty
        return empty


cache = NameCache()


def label_history(messages, *, wait=False):
    """Historical attribution always comes from the original run's QQ inbox row."""
    from ..core import db

    qq_messages = [message for message in messages if message.get("source") == "qq" and message.get("runId")]
    if not qq_messages or not db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox'"):
        return
    run_ids = list(dict.fromkeys(message["runId"] for message in qq_messages))
    rows = {}
    # The live transcript can be longer than SQLite's bind-parameter limit.
    for offset in range(0, len(run_ids), 500):
        batch = run_ids[offset:offset + 500]
        marks = ",".join("?" for _ in batch)
        rows.update((row["run_id"], row) for row in db.query(
            "SELECT run_id,account_id,self_id,peer_id,sender_id,qq_metadata FROM inbox "
            f"WHERE source='qq' AND run_id IN ({marks}) ORDER BY seq", tuple(batch)))
    account = accounts.get('qq') if rows and mods.integration_root("momo.qq") else None
    targets = []
    current_runs = set()
    for run, row in rows.items():
        if (account and account.get("enabled") and account.get("permissions") and account.get("expectedSelfId")
            and (row["account_id"], row["self_id"]) == (account["accountId"], account["expectedSelfId"])
            and accounts._scope_allowed(account, row["peer_id"])):
            targets.extend((row["peer_id"], row["sender_id"]))
            current_runs.add(run)
    # The UI opens on recent messages; cap live directory work for a full transcript.
    self_name, names = cache.resolve(account, list(dict.fromkeys(reversed(targets)))[:200], wait=wait) if current_runs else (None, {})
    fallback = {}
    for row in list(rows.values())[-200:]:
        display = json.loads(row["qq_metadata"])
        scope = (row["account_id"], row["self_id"])
        if not _display_name(conversation_name(row["peer_id"], {}, display), row["peer_id"]):
            fallback.setdefault(scope, set()).add((row["peer_id"], ""))
        if row["sender_id"] and not _display_name(private_name(row["sender_id"], None, display), row["sender_id"]):
            fallback.setdefault(scope, set()).add((row["peer_id"], row["sender_id"]))
    prior = {scope: recorded_names(*scope, pairs) for scope, pairs in fallback.items()}
    for message in qq_messages:
        row = rows.get(message["runId"])
        if row is None:
            continue
        peer = row["peer_id"] or message.get("peerId", "")
        details = json.loads(row["qq_metadata"])
        previous = prior.get((row["account_id"], row["self_id"]), {})
        active = message["runId"] in current_runs
        current = names if active else {}
        label = _preferred(peer, conversation_name(peer, current, details), conversation_name(peer, current, previous.get((peer, ""))))
        if label:
            message["conversationName"] = label
        if peer:
            message["peerId"] = peer
        if message["role"] == "user":
            sender = row["sender_id"] or (peer if not peer.startswith("group:") else "")
            speaker = _preferred(sender, private_name(sender, current.get(sender), details),
                                 private_name(sender, current.get(sender), previous.get((peer, sender))))
        else:
            sender = row["self_id"]
            speaker = self_name if active else None
        if sender:
            message["senderId"] = sender
        if speaker:
            message["speakerName"] = speaker
