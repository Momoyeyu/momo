"""QQ display names from the signed adapter, scoped to one bound account."""
import json
import re
import threading
import time
from collections import OrderedDict

from .social import social
from ..core import state
from ..core.plugin_host import HostError


MAX_BATCH = 100
CACHE_SIZE = 512
TTL = 60
RETRY_DELAY = 5
_PEER = re.compile(r"(?:group:)?[1-9][0-9]{0,19}")


def private_name(profile, recorded=None):
    recorded = recorded or {}
    if profile:
        return profile.get("remark") or profile.get("nickname") or recorded.get("nickname") or recorded.get("groupCard")
    return recorded.get("remark") or recorded.get("nickname") or recorded.get("groupCard")


def conversation_name(peer, names, recorded=None):
    profile = names.get(peer, {})
    if peer.startswith("group:"):
        return profile.get("groupName") or (recorded or {}).get("groupName")
    return private_name(profile, recorded)


def recorded_names(account_id, self_id, targets):
    """Most recent usable QQ metadata in this account and conversation."""
    from ..core import db

    targets = list(dict.fromkeys((peer, sender) for peer, sender in targets if peer))
    if not targets or not self_id:
        return {}
    rows = db.query("""
        WITH targets AS (
          SELECT json_extract(value,'$[0]') AS peer, json_extract(value,'$[1]') AS sender FROM json_each(?)
        )
        SELECT peer,sender,(
          SELECT json_object('groupName',json_extract(i.qq_metadata,'$.groupName'),
                             'remark',json_extract(i.qq_metadata,'$.remark'),
                             'nickname',json_extract(i.qq_metadata,'$.nickname'),
                             'groupCard',json_extract(i.qq_metadata,'$.groupCard'))
          FROM inbox AS i WHERE i.source='qq' AND i.account_id=? AND i.self_id=? AND i.peer_id=targets.peer
            AND (targets.sender='' OR i.sender_id=targets.sender)
            AND CASE WHEN targets.sender='' AND targets.peer LIKE 'group:%'
                THEN json_extract(i.qq_metadata,'$.groupName') IS NOT NULL
                ELSE coalesce(json_extract(i.qq_metadata,'$.remark'),json_extract(i.qq_metadata,'$.nickname'),
                              json_extract(i.qq_metadata,'$.groupCard')) IS NOT NULL END
          ORDER BY i.seq DESC LIMIT 1
        ) AS display FROM targets
    """, (json.dumps(targets), account_id, self_id))
    return {(row["peer"], row["sender"]): json.loads(row["display"]) for row in rows if row["display"]}


class NameCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.scope = None
        self.flight = None
        self.entries = OrderedDict()
        self.self_name = None
        self.self_refresh = 0

    def forget(self, account_id, self_id, peer):
        with self.lock:
            if self.scope and self.scope[3:5] == (account_id, self_id):
                self.entries.pop(peer, None)
                self.flight = None  # A lookup begun before the change cannot restore the old label.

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
        from .coordinator import runtime
        from . import mods
        saved = social._account("qq")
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
                    self._store(result, scope[4], batch)
        finally:
            with self.lock:
                if self.flight is flight:
                    self.flight = None
                flight.set()

    def _store(self, result, identity, batch):
        now = time.monotonic()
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
            nickname = result.get("selfNickname")
            if isinstance(nickname, str) and nickname.strip():
                self.self_name = nickname[:160]
            self.self_refresh = now + (TTL if self.self_name else RETRY_DELAY)
            profiles = {}
            for row in result["conversations"][:MAX_BATCH]:
                if not isinstance(row, dict) or not isinstance(row.get("peerId"), str) or row["peerId"] not in batch:
                    continue
                keys = ("groupName",) if row["peerId"].startswith("group:") else ("remark", "nickname")
                profiles[row["peerId"]] = {k: v[:160] for k in keys if isinstance(v := row.get(k), str) and v.strip()}
            for peer in batch:
                profile = profiles.get(peer, {})
                self.entries[peer] = (now + (TTL if profile else RETRY_DELAY), profile)
        while len(self.entries) > CACHE_SIZE:
            self.entries.popitem(last=False)

    def resolve(self, account, peers, *, settings=False, wait=False):
        """Polls return immediately. One-shot reads may wait for the shared native batch."""
        from .coordinator import runtime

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
        ids = [peer for peer in ids if (account.get("enabled") and social._scope_allowed(account, peer)) or peer in configured]
        online = actual == identity and account.get("status") == "connected"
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
    from . import mods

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
    account = social.get('qq') if rows and mods.integration_root("momo.qq") else None
    targets = []
    current_runs = set()
    for run, row in rows.items():
        if (account and account.get("enabled") and account.get("permissions") and account.get("expectedSelfId")
            and (row["account_id"], row["self_id"]) == (account["accountId"], account["expectedSelfId"])
            and social._scope_allowed(account, row["peer_id"])):
            targets.extend((row["peer_id"], row["sender_id"]))
            current_runs.add(run)
    # The UI opens on recent messages; cap live directory work for a full transcript.
    self_name, names = cache.resolve(account, list(dict.fromkeys(reversed(targets)))[:200], wait=wait) if current_runs else (None, {})
    fallback = {}
    for row in list(rows.values())[-200:]:
        display = json.loads(row["qq_metadata"])
        scope = (row["account_id"], row["self_id"])
        if not conversation_name(row["peer_id"], {}, display):
            fallback.setdefault(scope, set()).add((row["peer_id"], ""))
        if row["sender_id"] and not private_name(None, display):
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
        label = conversation_name(peer, current, details) or conversation_name(peer, {}, previous.get((peer, "")))
        if label:
            message["conversationName"] = label
        if peer:
            message["peerId"] = peer
        if message["role"] == "user":
            sender = row["sender_id"] or (peer if not peer.startswith("group:") else "")
            speaker = private_name(current.get(sender), details) or private_name(None, previous.get((peer, sender)))
        else:
            sender = row["self_id"]
            speaker = self_name if active else None
        if sender:
            message["senderId"] = sender
        if speaker:
            message["speakerName"] = speaker
