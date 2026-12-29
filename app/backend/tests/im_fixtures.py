"""Private IM transport fixtures. Shared by API and lifecycle tests, with no app startup."""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import threading
from typing import get_args

import pytest
from fastapi.testclient import TestClient

from app.contracts import im
from app.core import state
from app.core.private_profile import store_directory
from app.main import app
from app.services import mods, qq_names
from app.services.channel_ingress import ChannelInbox
from app.services.coordinator import runtime
from app.services.im_session import IMSession


ROOT = "/api/social/accounts"
BOT = ROOT + "/feishu"
OFFLINE = ROOT + "/fixture"
MOCK = json.loads((Path(__file__).resolve().parents[2] / "contracts/im.mock.json").read_text(encoding="utf-8"))
APP = "fixture-app-precision"
TENANT = "fixture-tenant-main"
SELF = "fixture-bot-actor"
OWNER = "fixture-private-owner"
SECRET = "fixture-secret-never-public"
SECOND = "fixture-replacement-never-public"
RAW = "private-transport-failure"
FORM = {"policyRevision": 0, "appId": APP, "tenantId": TENANT, "appSecret": SECRET}
GROUP = MOCK["configure"]["groupAllowlist"][0]
CODES = set(get_args(im.ErrorCode))


def descriptors():
    provider = MOCK["social"]["providers"][0]
    return [
        {
            "version": 1, "kind": "bot", "name": provider["name"], "provider": "feishu",
            "modId": "momo.feishu", "pluginId": "momo-feishu",
            "settings": {"auth": "appSecret", "fields": list(provider["fields"])},
            "capabilities": list(provider["capabilities"]),
        },
        {
            "version": 1, "kind": "bot", "name": "Offline", "provider": "fixture",
            "modId": "momo.fixture", "pluginId": "momo-fixture",
            "settings": {"auth": "none", "fields": ["selfId", "ownerPeerId"]},
            "capabilities": ["receive", "reply"],
        },
    ]


class Host:
    """Record only local test objects. Enforce the documented private port."""

    def __init__(self):
        self.closed = threading.Event()
        self.control = threading.RLock()
        self.host_instance = "fake-host"
        self.probes, self.connects, self.stops = [], [], []
        self.probe = {"actualSelfId": SELF}
        self.connected = {"status": "connected"}
        self.stopped = {"stopped": True}
        self.acks = []
        self.reported = threading.Condition()

    def close(self):
        self.closed.set()

    def request(self, method, params=None, timeout=None):
        body = deepcopy(params)
        if method == "channels.restore":
            if not body.get("events"):
                pytest.fail("missing route")
            return {"restored": len(body["events"])}
        if method == "channels.ack":
            with self.reported:
                self.acks.append(body)
                self.reported.notify_all()
            return {"acknowledged": True}
        if method == "channels.probe":
            self.probes.append(body)
            result = self.probe
        elif method == "channels.connect":
            self.connects.append(body)
            result = self.connected
        elif method == "channels.disconnect":
            self.stops.append(body)
            result = self.stopped
        else:
            pytest.fail(f"unexpected host method {method}")
        if isinstance(result, Exception):
            raise result
        return deepcopy(result)


@pytest.fixture
def host(monkeypatch, tmp_path):
    # TestClient's context manager would run the real startup/shutdown stack.
    assert state.DATA_DIR == tmp_path
    port = Host()
    catalog = descriptors()
    monkeypatch.setattr(mods, "im_providers", lambda: deepcopy(catalog), raising=False)
    monkeypatch.setattr(qq_names.cache, "resolve", lambda *_: (None, {}))
    monkeypatch.setattr(runtime, "im", IMSession(runtime))
    monkeypatch.setattr(runtime, "qq_inbox", ChannelInbox(runtime._record_channel))
    # An earlier lifespan test can leave references to its stopped worker
    # and released instance lock. Do not re-close them on a simulated restart.
    assert runtime.worker_thread is None or not runtime.worker_thread.is_alive()
    monkeypatch.setattr(runtime, "worker_thread", None)
    monkeypatch.setattr(runtime, "lock", None)
    monkeypatch.setattr(runtime, "host", port)
    monkeypatch.setattr(runtime, "started", True)
    monkeypatch.setattr(runtime, "closed", threading.Event())
    monkeypatch.setattr(runtime, "mode", "dormant")
    monkeypatch.setattr(runtime, "restoring", False)
    runtime.schema()
    yield port
    runtime.im.reset()
    workers = runtime.qq_inbox.withdraw()
    if workers:
        workers.join(timeout=5)


@pytest.fixture
def client(host, caplog):
    api = TestClient(app)
    yield api
    api.close()
    assert_private(caplog.text)
    # Private account metadata may contain a reference but never the secret.
    for root in (state.DATA_DIR, store_directory(state.DATA_DIR, "social")):
        for path in root.rglob("*"):
            if path.is_file():
                content = path.read_bytes()
                assert all(token.encode() not in content for token in (SECRET, SECOND, RAW)), path.name


def assert_private(text):
    for token in (APP, TENANT, SELF, OWNER, SECRET, SECOND, RAW, "credentialRef", "cred_"):
        assert token not in text


def ok(response):
    assert_private(response.text)
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    return response.json()


def denied(response, *codes):
    assert_private(response.text)
    assert 400 <= response.status_code < 500, response.text
    assert response.headers["Cache-Control"] == "no-store"
    error = response.json()
    code = error["detail"]["code"]
    assert code in CODES and error == {"detail": {"code": code}}
    if codes:
        assert code in codes


def select(account):
    return {k: account[k] for k in ("accountId", "policyRevision")}


def save(client, form=FORM, path=BOT):
    account = ok(client.post(path + "/credentials", json=form))
    im.IMAccount.model_validate(account)
    assert account["configured"] and not account["enabled"]
    return account


def grant(client, account, path=BOT, **changes):
    body = select(account) | changes
    updated = ok(client.put(path, json=body))
    im.IMAccount.model_validate(updated)
    assert updated["policyRevision"] > account["policyRevision"]
    assert updated["accountId"] == account["accountId"]
    return updated


def connect(client, account, path=BOT):
    result = ok(client.post(path + "/connect", json=select(account)))
    im.IMAccount.model_validate(result)
    assert result["enabled"] and result["accountId"] == account["accountId"]
    return result


def by_id(client):
    view = ok(client.get(ROOT))
    return {a["accountId"]: a for a in view["accounts"] if a["provider"] in ("fixture", "feishu")}


def credential_records():
    root = store_directory(state.DATA_DIR, "credentials")
    return [json.loads(path.read_text(encoding="utf-8")) for path in root.glob("cred_*.json")]


def channel(request):
    return {k: request["binding"][k] for k in ("pluginId", "accountId", "channelId")}
