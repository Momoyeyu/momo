import base64
import hashlib
import io
import json
import threading
import zipfile
from contextlib import contextmanager

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from app.main import app
from app.services import activities, mod_bundle, mods, phone
from app.services.coordinator import runtime

client = TestClient(app)


def image():
    out = io.BytesIO()
    Image.new("RGB", (2, 3), (40, 60, 80)).save(out, "PNG")
    return out.getvalue()


def package(*, ident="artist.evening", version="1.0.0", files=None, key=None, **changes):
    files = {"images/evening.png": image()} if files is None else files
    manifest = {"formatVersion": 1, "id": ident, "name": "Evening", "version": version,
                "momoApi": "^1.0.0", "kind": "content", "platforms": ["*"],
                "files": {p: hashlib.sha256(data).hexdigest() for p, data in files.items()},
                "resources": [{"type": "background", "path": p} for p in files]}
    if key:
        del manifest["resources"]
        host = mod_bundle.current_platform()
        registration = mod_bundle.INTEGRATIONS[ident]
        if registration.get("legacyThrough") and tuple(map(int, version.split("."))) > (1, 1, 19):
            manifest.update(im={"modId": ident, **registration["im"]}, momoApi="^1.1.0")
        manifest.update(kind="integration", capabilities=[mod_bundle.OFFICIAL[ident]],
                        platforms=[host], entrypoints={host: registration["entry"]})
    manifest.update(changes)
    if key:
        canonical = json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        manifest["signature"] = base64.b64encode(key.sign(canonical)).decode()
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("manifest.json", json.dumps(manifest))
        for p, data in files.items():
            archive.writestr(p, data)
    return out


def test_content_lifecycle_and_http_assets():
    bundle = package()
    response = client.post("/api/mods", files={"file": ("test.momomod", bundle.getvalue())})
    assert response.status_code == 200, response.text
    record = response.json()
    url = record["resources"][0]["url"]
    assert record["source"] == "local" and not record["enabled"]
    assert client.get(url).status_code == 404
    assert client.patch("/api/mods/artist.evening", json={"enabled": True}).json()["enabled"]
    assert client.get(url).content == image()
    assert client.get(url).headers["content-type"] == "image/png"
    new = mods.install(package(version="1.1.0"))
    assert new["enabled"]
    assert client.get(url).status_code == 404
    assert client.get(new["resources"][0]["url"]).content == image()
    rolled_back = mods.install(package())
    assert rolled_back["enabled"] and rolled_back["version"] == "1.0.0"
    assert client.patch("/api/mods/artist.evening", json={"enabled": False}).is_success
    assert client.get(rolled_back["resources"][0]["url"]).status_code == 404
    assert client.delete("/api/mods/artist.evening").is_success
    assert client.get("/api/mods").json() == {"mods": []}


@pytest.mark.parametrize("case", ["platform", "api", "digest", "content-code", "reserved",
                                  "traversal", "windows", "limit", "media", "casefold", "malformed"])
def test_invalid_update_preserves_active_version(case, monkeypatch):
    mods.install(package())
    mods.set_enabled("artist.evening", True)
    kwargs = {"version": "2.0.0"}
    if case == "platform":
        monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
        kwargs["platforms"] = ["linux-x64"]
    elif case == "api":
        kwargs["momoApi"] = "^4.0.0"
    elif case == "digest":
        bundle = package(**kwargs)
        with zipfile.ZipFile(bundle) as z:
            data = json.loads(z.read("manifest.json"))
        data["files"]["images/evening.png"] = "0" * 64
        bundle = io.BytesIO()
        with zipfile.ZipFile(bundle, "w") as z:
            z.writestr("manifest.json", json.dumps(data))
            z.writestr("images/evening.png", image())
    elif case == "reserved":
        kwargs["ident"] = "momo.qq"
    elif case in {"content-code", "traversal", "windows", "media"}:
        path = {"content-code": "run.mjs", "traversal": "../outside.png", "windows": "LPT1.png", "media": "fake.png"}[case]
        kwargs["files"] = {path: b"fixture"}
    elif case == "limit":
        monkeypatch.setattr(mod_bundle, "MAX_CONTENT", 10)
    elif case == "casefold":
        kwargs["files"] = {"a.png": image(), "A.png": image()}
    elif case == "malformed":
        bundle = io.BytesIO(b"broken")
    if case not in {"digest", "malformed"}:
        bundle = package(**kwargs)
    with pytest.raises(ValueError):
        mods.install(bundle)
    assert [(r["id"], r["version"], r["enabled"]) for r in mods.installed_catalog()["mods"]] == [("artist.evening", "1.0.0", True)]


class Host:
    control = threading.RLock()

    def __init__(self):
        self.calls = []
        self.reject_stop = False

    def request(self, method, params, **kwargs):
        assert method == "mods.configure"
        self.calls.append(params)
        enabled = params["binding"] is not None
        if not enabled and self.reject_stop:
            raise RuntimeError("Unconfirmed")
        return {"id": params["id"], "enabled": enabled, "stopped": not enabled}


@pytest.fixture
def integration(monkeypatch):
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    signer = Ed25519PrivateKey.generate()
    monkeypatch.setattr(mod_bundle, "PUBLIC_KEY", base64.b64encode(signer.public_key().public_bytes_raw()).decode())
    host = Host()
    monkeypatch.setattr(runtime, "host", host)

    def build(ident="momo.minecraft", **fields):
        return package(ident=ident, files={mod_bundle.INTEGRATIONS[ident]["entry"]: b"export default 0"}, key=signer, **fields)
    return host, build


def test_official_signature_and_independent_stop(integration, tmp_path):
    host, build = integration
    with pytest.raises(ValueError, match="signature"):
        mods.install(package(ident="momo.qq", files={"src/entry.mjs": b""}, key=Ed25519PrivateKey.generate()))
    for ident in ("momo.minecraft", "momo.qq"):
        assert not mods.install(build(ident))["enabled"]
    assert host.calls == [] and not activities.snapshot()["enabled"]["minecraft"]
    for ident in ("momo.minecraft", "momo.qq"):
        mods.set_enabled(ident, True)
    assert activities.snapshot()["enabled"]["minecraft"]
    private = tmp_path / "mod-data/momo.minecraft/state"
    private.write_text("keep")
    host.reject_stop = True
    with pytest.raises(mods.ModRuntimeError, match="stop unconfirmed"):
        mods.uninstall("momo.minecraft")
    assert not mods.integration_root("momo.minecraft") and mods.integration_root("momo.qq")
    assert mods.installed_catalog()["mods"][0]["runtimeError"]
    host.reject_stop = False
    mods.uninstall("momo.minecraft")
    assert mods.integration_root("momo.qq") and private.read_text() == "keep"


@pytest.mark.parametrize("interleaving", ["none", "policy_change", "disable_mod"])
def test_signed_mod_settings_tool_runs_through_pi_and_updates_real_account(monkeypatch, interleaving):
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    from app.core import db, state
    from app.services import llm
    from app.services import intro, mod_settings_tools
    from app.services.social import social

    name = "mod_settings_qq_group_replies"
    signer = Ed25519PrivateKey.generate()
    monkeypatch.setattr(mod_bundle, "PUBLIC_KEY", base64.b64encode(signer.public_key().public_bytes_raw()).decode())
    entry = b"""
    export async function openQQ() {
      return { stop: () => ({ executorQuiescent: true }) };
    }
    export function prepareSettingsChange(name, args) {
      if (name !== 'mod_settings_qq_group_replies' || typeof args.enabled !== 'boolean'
          || Object.keys(args).length !== 1) throw new Error('Invalid arguments');
      return { setting: 'qq.groupProactiveReply', enabled: args.enabled };
    }
    """
    tool = {"name": name, "description": "Change proactive QQ group replies.",
            "parameters": {"type": "object", "properties": {"enabled": {"type": "boolean"}},
                           "required": ["enabled"], "additionalProperties": False}}
    mods.install(package(ident="momo.qq", files={"src/entry.mjs": entry}, key=signer,
                         momoApi="^1.1.0", settingsTools=[tool]))
    assert mod_settings_tools.declarations(source="meeting") == []
    cfg = state.load()
    cfg["settings"]["llm"] = {"url": "https://example.test", "model": "test", "key": ""}
    state.write_state(cfg)
    with db.tx() as connection:
        intro._save(connection, {"version": 1, "phase": "completed", "legacy": True, "languageConfirmed": True})
    social.put("qq", {"permissions": {"groups": True}})
    receipts = []

    def provider(_config, messages, tools=None, **_kwargs):
        result = next((row for row in messages if row["role"] == "tool"), None)
        if result is None:
            assert name in {item["function"]["name"] for item in tools}
            yield {"type": "tool_calls", "calls": [{"id": "policy", "type": "function",
                   "function": {"name": name, "arguments": '{"enabled":true}'}}]}
            return
        receipts.append(json.loads(result["content"]))
        yield {"type": "text", "delta": "Policy checked."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    with TestClient(app) as live:
        mods.set_enabled("momo.qq", True)
        assert mod_settings_tools.declarations(source="qq") == []
        assert json.loads(mod_settings_tools.execute(name, {"enabled": True}))["code"] == "SETTINGS_LOCAL_ONLY"
        request = runtime.host.request

        def host_request(method, params=None, **kwargs):
            result = request(method, params, **kwargs)
            if method == "mods.prepareSettingsChange":
                if interleaving == "policy_change":
                    social.put("qq", {"permissions": {"groups": False}})
                if interleaving == "disable_mod":
                    mods.set_enabled("momo.qq", False)
            return result

        monkeypatch.setattr(runtime.host, "request", host_request)
        owner = {"clientId": "mod-settings-test"}
        owner["leaseId"] = live.post("/api/meeting/enter", json=owner).json()["leaseId"]
        response = live.post("/api/chat", json={**owner, "text": "Enable proactive QQ group replies."})
        frames = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
        assert frames[-1]["t"] == "done", frames
        committed = interleaving == "none"
        assert social.get("qq")["permissions"]["groupProactiveReply"] is committed
        assert len(receipts) == 1 and receipts[0]["ok"] is committed
        mods.set_enabled("momo.qq", False)
        assert mod_settings_tools.declarations(source="meeting") == []


def test_restart_revalidates_executable_and_preserves_core(integration):
    host, build = integration
    mods.install(build())
    mods.set_enabled("momo.minecraft", True)
    restarted = Host()
    mods.restore(restarted)
    assert restarted.calls[0]["binding"]
    (mods.integration_root("momo.minecraft") / "src/minecraft-adapter.mjs").write_bytes(b"changed")
    mods.restore(restarted)
    assert not mods.integration_root("momo.minecraft")
    assert "checksum" in mods.installed_catalog()["mods"][0]["runtimeError"]
    assert restarted.calls[-1]["binding"] is None


def test_failed_upgrade_restores_previous_binding(integration, monkeypatch):
    host, build = integration
    mods.install(build())
    mods.set_enabled("momo.minecraft", True)
    old = mods.integration_root("momo.minecraft")
    original = host.request
    def fail_candidate(method, params, **kwargs):
        if params["binding"] and params["binding"]["modRoot"] != str(old):
            raise RuntimeError("bad release")
        return original(method, params, **kwargs)
    monkeypatch.setattr(host, "request", fail_candidate)
    with pytest.raises(mods.ModRuntimeError):
        mods.install(build(version="1.1.0"))
    assert mods.integration_root("momo.minecraft") == old
    assert host.calls[-1]["binding"]["modRoot"] == str(old)


@pytest.mark.parametrize("ident, other", [("momo.minecraft", "momo.qq"), ("momo.qq", "momo.minecraft")])
def test_fixed_official_catalog_checks_download_identity(integration, monkeypatch, ident, other):
    host, build = integration
    endpoint = f"/api/mods/official/{ident}"
    monkeypatch.setattr(mods.httpx, "stream", lambda *a, **kw: pytest.fail("Unexpected download"))
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "linux-x64")
    catalog = client.get("/api/mods/official").json()["mods"]
    assert sorted(row["id"] for row in catalog) == ["momo.minecraft", "momo.qq"]
    assert all(not row["compatible"] for row in catalog)
    assert client.post(endpoint).status_code == 400
    assert client.post("/api/mods/official/arbitrary").status_code == 404
    assert client.get("/api/mods").json() == {"mods": []}

    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    supported = client.get("/api/mods/official").json()["mods"]
    assert all(row["compatible"] for row in supported)
    version = next(row["version"] for row in supported if row["id"] == ident)
    expected_url = f"https://github.com/Momoyeyu/momo-plugin/releases/download/v{version}/{ident}-{version}.momomod"

    @contextmanager
    def stream(method, url, **kwargs):
        assert method == "GET" and url == expected_url
        yield mods.httpx.Response(200, content=payload, request=mods.httpx.Request(method, url))

    monkeypatch.setattr(mods.httpx, "stream", stream)
    # A valid signature alone must not let a different package or version through.
    for wrong_id, wrong_version in [(other, version), (ident, "0.0.0")]:
        payload = build(wrong_id, version=wrong_version).getvalue()
        assert client.post(endpoint).status_code == 400
        assert client.get("/api/mods").json() == {"mods": []}

    payload = build(ident, version=version).getvalue()
    installed = client.post(endpoint).json()
    assert (installed["id"], installed["version"], installed["enabled"]) == (ident, version, False)
    assert host.calls == []
    assert client.patch(f"/api/mods/{ident}", json={"enabled": True}).json()["enabled"]
    assert host.calls[-1]["id"] == ident and host.calls[-1]["binding"]


def test_official_refresh_upgrades_only_its_pinned_mod_and_preserves_newer_local_version(integration, monkeypatch):
    _, build = integration
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    original_versions = {row["id"]: row["version"] for row in mods.official_catalog()}
    monkeypatch.setattr(mods, "_OFFICIAL_CATALOG", tuple(
        {**row, "version": "1.10.0"} if row["id"] == "momo.qq" else row for row in mods._OFFICIAL_CATALOG))
    catalog = {row["id"]:row["version"] for row in mods.official_catalog()}
    assert catalog == {**original_versions, "momo.qq": "1.10.0"}
    offered = build("momo.qq", version="1.10.0").getvalue()

    @contextmanager
    def download(method, url, **kwargs):
        assert url.endswith("/v1.10.0/momo.qq-1.10.0.momomod")
        class Response:
            def raise_for_status(self): pass
            def iter_bytes(self, chunk): yield offered
        yield Response()

    monkeypatch.setattr(mods.httpx, "stream", download)
    mods.install(build("momo.qq", version="1.9.0"))
    assert mods.install_official("momo.qq")["version"] == "1.10.0"
    mods.install(build("momo.qq", version="1.11.0"))
    mods.set_enabled("momo.qq", True)
    before = mods.integration_root("momo.qq")
    assert mods.install_official("momo.qq")["version"] == "1.11.0"
    assert mods.integration_root("momo.qq") == before

def test_clean_profile_hides_phone_and_game(monkeypatch):
    monkeypatch.setattr(phone.social, "get", lambda p: {"enabled": True})
    assert phone.snapshot()["apps"] == []
    assert client.get("/api/minecraft/status").json() == {"available": False, "active": False}
    assert client.get("/api/minecraft/sessions").status_code == 409


def test_example_bundle_serves_decodable_original_audio_after_restart(tmp_path):
    import wave
    from pathlib import Path
    from app.services import archive
    example = Path(__file__).resolve().parents[2] / "docs/examples/evening-chimes.momomod"
    with example.open("rb") as src:
        record = mods.install(src)
    mods.set_enabled(record["id"], True)
    mods.restore(Host())
    response = client.get(record["resources"][0]["url"])
    assert response.headers["content-type"] == "audio/wav"
    with wave.open(io.BytesIO(response.content)) as song:
        assert song.getnframes() / song.getframerate() == 6 and song.getnchannels() == 1
        assert any(song.readframes(song.getnframes()))
    private = tmp_path / "mod-data/example.evening-chimes/preferences"
    private.parent.mkdir(parents=True)
    private.write_text("retained")
    snapshot = archive.export_data()
    with zipfile.ZipFile(io.BytesIO(snapshot)) as data:
        assert not any(name.startswith(("mods/", "mod-data/")) for name in data.namelist())
    archive.import_data(snapshot)
    assert private.read_text() == "retained" and client.get(record["resources"][0]["url"]).is_success


def test_oversized_chunked_request_rejected_while_spooling(monkeypatch):
    monkeypatch.setattr(mod_bundle, "MAX_BUNDLE", 100)
    start = b'--example\r\nContent-Disposition: form-data; name="file"; filename="x.momomod"\r\n\r\n'
    response = client.post("/api/mods", content=iter([start, b"x" * 70000, b"\r\n--example--\r\n"]),
                           headers={"Content-Type": "multipart/form-data; boundary=example"})
    assert response.status_code == 400 and "upload exceeds" in response.json()["detail"]


def test_process_interruption_before_or_after_index_commit(tmp_path):
    import subprocess
    import sys
    from pathlib import Path
    mods.install(package())
    mods.set_enabled("artist.evening", True)
    update = tmp_path / "candidate.momomod"
    update.write_bytes(package(version="2.0.0").getvalue())
    child = """
import os, sys
from pathlib import Path
from app.services import mods
from app.core import state
state.DATA_DIR = Path(sys.argv[1])
original_save = mods._save
def crash(record):
    if sys.argv[2] == 'after':
        original_save(record)
    os._exit(67)
mods._save = crash
with (state.DATA_DIR / 'candidate.momomod').open('rb') as f:
    mods.install(f)
"""
    for phase, version in (("before", "1.0.0"), ("after", "2.0.0")):
        result = subprocess.run([sys.executable, "-c", child, str(tmp_path), phase],
                                cwd=Path(__file__).resolve().parents[1])
        assert result.returncode == 67
        mods.restore(Host())
        active, = mods.installed_catalog()["mods"]
        assert active["enabled"] and active["version"] == version
        assert client.get(active["resources"][0]["url"]).content == image()
        assert len(list((tmp_path / "mods/packages").iterdir())) == 1


def test_qq_uninstall_reclaims_resource_cache_and_preserves_credentials(integration, tmp_path):
    _, build = integration
    mods.install(build("momo.qq"))
    mods.set_enabled("momo.qq", True)
    private = tmp_path / "mod-data/momo.qq"
    cache = private / "resources/qualified-version"
    cache.mkdir(parents=True)
    (cache / "vendored-runtime").write_text("fixture")
    (private / "account").write_text("private")
    mods.uninstall("momo.qq")
    assert not (private / "resources").exists()
    assert (private / "account").read_text() == "private"


def test_explicit_zip_directory_entries_are_portable():
    bundle = package()
    with zipfile.ZipFile(bundle, "a") as archive:
        archive.mkdir("images/")
    assert mods.install(bundle)["id"] == "artist.evening"


def portrait(size=(1024, 1536), fmt="PNG", alpha=None, animated=False):
    out = io.BytesIO()
    page = Image.new("RGBA", size, (11, 54, 240, alpha if alpha is not None else 255))
    if alpha is None:
        page.putpixel((0, 0), (0, 0, 0, 0))
    if animated:
        page.save(out, fmt, save_all=True, append_images=[Image.new("RGBA", size, "red")])
    else:
        page.save(out, fmt)
    return out.getvalue()


def costume(files):
    return package(files=files, resources=[{"type": "portrait", "path": path} for path in files])


def test_partial_portrait_mod_replacement_and_fallback(tmp_path):
    path = "portraits/k1/ear.png"
    data = portrait()
    installed = client.post("/api/mods", files={"file": ("coat.momomod", costume({path: data}).getvalue())})
    assert installed.is_success, installed.text
    previous = installed.json()["resources"][0]["url"]
    assert client.get(previous).status_code == 404
    mods.set_enabled("artist.evening", True)
    assert client.get(previous).content == data
    thumb = "portraits/k2/thumb.webp"
    replacement = {path: data, thumb: portrait((156, 156), fmt="WEBP")}
    changed = mods.install(costume(replacement))
    assert changed["enabled"] and client.get(previous).status_code == 404
    url = changed["resources"][1]["url"]
    assert client.get(url).headers["content-type"] == "image/webp"
    assert client.get(url).content == replacement[thumb]
    assert client.get(url.replace("k2", "k1")).status_code == 404
    # Missing or changed files are no longer the approved static asset.
    target = next((tmp_path / "mods" / "packages").glob("*/" + thumb))
    target.write_bytes(data)
    assert client.get(url).status_code == 404
    target.unlink()
    assert client.get(url).status_code == 404
    mods.set_enabled("artist.evening", False)
    assert client.get(changed["resources"][0]["url"]).status_code == 404


@pytest.mark.parametrize("path", [
    "portraits/k3/letter.png", "portraits/k1/idle.png", "portraits/k1/happy.PNG",
    "portraits/k2/letter.gif", "portraits/k2/ear.js", "k1/ear.png", "portraits/k2/private/ear.png",
])
def test_portrait_slots_are_closed(path):
    with pytest.raises(ValueError, match="portrait slot|media type"):
        mods.install(costume({path: image()}))


def test_duplicate_portrait_slot_rejected_across_formats():
    with pytest.raises(ValueError, match="duplicate portrait"):
        mods.install(costume({"portraits/k1/listen.png": image(), "portraits/k1/listen.webp": image()}))


@pytest.mark.parametrize("filename,options", [
    ("thumb.png", {}), ("thumb.png", {"size": (156, 156), "alpha": 255}),
    ("listen.png", {"size": (156, 156)}), ("listen.png", {"alpha": 0}),
    ("quiet.png", {"animated": True}), ("letter.webp", {"fmt": "WEBP", "animated": True}),
    ("play.png", {"fmt": "WEBP"}), ("ear.webp", {}),
])
def test_bad_portrait_image_never_replaces_installed_pack(filename, options):
    mods.install(package())
    mods.set_enabled("artist.evening", True)
    with pytest.raises(ValueError, match="portrait image"):
        mods.install(costume({"portraits/k1/" + filename: portrait(**options)}))
    previous = mods.installed_catalog()["mods"][0]
    assert previous["enabled"] and previous["resources"][0]["type"] == "background"


@pytest.mark.parametrize("kind",["background","bgm"])
def test_changed_content_resource_is_not_served_after_install(kind,tmp_path):
    from pathlib import Path
    source=package() if kind=="background" else io.BytesIO(
        (Path(__file__).resolve().parents[2]/"docs/examples/evening-chimes.momomod").read_bytes())
    record=mods.install(source)
    mods.set_enabled(record["id"],True)
    resource=record["resources"][0]
    assert resource["type"]==kind
    assert client.get(resource["url"]).is_success
    target=next((tmp_path/"mods"/"packages").glob("*/"+resource["path"]))
    original=target.read_bytes()
    target.write_bytes(bytes(len(original)))
    assert client.get(resource["url"]).status_code == 404
    target.write_bytes(original)
    assert client.get(resource["url"]).is_success


@pytest.mark.parametrize("failure", ["truncated", "gateway", "connect"])
def test_official_download_restarts_from_zero_and_installs_once(monkeypatch, failure):
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    version = next(row["version"] for row in mods.official_catalog() if row["id"] == "momo.minecraft")
    reads, installs = [], []

    @contextmanager
    def download(method, url, **kwargs):
        assert method == "GET"
        reads.append(url)
        if len(reads) == 1 and failure == "connect":
            raise mods.httpx.ConnectTimeout("offline")
        request = mods.httpx.Request(method, url)
        if len(reads) == 1 and failure == "gateway":
            yield mods.httpx.Response(503, request=request)
            return

        class Stream:
            def raise_for_status(self): pass

            def iter_bytes(self, _):
                if len(reads) == 1:
                    yield b"stale bytes"
                    raise mods.httpx.RemoteProtocolError("incomplete")
                yield b"complete"

        yield Stream()

    def install(bundle, *, expected_release, replace_revision):
        assert replace_revision is None
        bundle.seek(0)
        installs.append((bundle.read(), expected_release))
        return "done"

    monkeypatch.setattr(mods.httpx, "stream", download)
    monkeypatch.setattr(mods, "install", install)
    assert mods.install_official("momo.minecraft") == "done"
    assert len(reads) == 2 and reads[0] == reads[1]
    assert installs == [(b"complete", ("momo.minecraft", version))]


@pytest.mark.parametrize("status,headers,attempts", [
    (403, {}, 1), (404, {}, 1), (429, {}, 1), (503, {"Retry-After":"30"}, 1),
    (502, {}, 2), (504, {}, 2),
])
def test_official_download_stops_before_install(monkeypatch, status, headers, attempts):
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    reads=[]

    @contextmanager
    def download(method, url, **kwargs):
        reads.append(url)
        yield mods.httpx.Response(status, request=mods.httpx.Request(method, url), headers=headers)

    monkeypatch.setattr(mods.httpx, "stream", download)
    monkeypatch.setattr(mods, "install", lambda *a, **k: pytest.fail("No file was received"))
    with pytest.raises(mods.ModRuntimeError, match="download failed"):
        mods.install_official("momo.qq")
    assert len(reads) == attempts


def test_rejected_package_never_retries_the_install(monkeypatch):
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    calls = []

    @contextmanager
    def download(method, url, **kwargs):
        calls.append(method)
        yield mods.httpx.Response(200, content=b"invalid", request=mods.httpx.Request(method,url))

    monkeypatch.setattr(mods.httpx, "stream", download)
    with pytest.raises(ValueError):
        mods.install_official("momo.qq")
    assert calls == ["GET"]


@pytest.mark.parametrize("damage", ["truncated", "empty", "missing-name", "wrong-id", "not-enabled",
                                      "bad-resource", "duplicate-key", "invalid-utf8", "nested", "unpaired"])
def test_catalog_isolates_unreadable_records_and_repairs_only_after_validation(damage):
    from app.adapters import queries

    healthy = mods.install(package(ident="healthy.art"))
    mods.set_enabled("healthy.art", True)
    ident = "broken.art"
    mods.install(package(ident=ident))
    mods.set_enabled(ident, True)
    path = mods._record_path(ident)
    original = json.loads(path.read_bytes())
    old = mods._directory(original)
    manifest = original["manifest"]
    if damage == "missing-name":
        del manifest["name"]
    if damage == "wrong-id":
        manifest["id"] = "healthy.art"
    if damage == "not-enabled":
        original["enabled"] = "yes"
    if damage == "unpaired":
        manifest["name"] = "\ud800"
    if damage == "bad-resource":
        manifest["resources"][0]["path"] = 0
    damaged = {"truncated": b'{"manifest":', "empty": b"{}", "invalid-utf8": b"\xff",
               "nested": b"[" * 2000 + b"]" * 2000,
               "duplicate-key": b'{"enabled":false,' + path.read_bytes()[1:],
               }.get(damage, json.dumps(original).encode())
    path.write_bytes(damaged)

    mods.restore(Host())
    response = client.get("/api/mods")
    assert response.is_success and response.json() == queries._READS["mods.list"]()
    assert response.json()["unavailable"] == [ident]
    assert [item["id"] for item in response.json()["mods"]] == ["healthy.art"]
    assert client.get(healthy["resources"][0]["url"]).content == image()
    assert client.patch("/api/mods/" + ident, json={"enabled": True}).status_code == 400
    assert client.delete("/api/mods/" + ident).status_code == 400
    with pytest.raises(ValueError):
        mods.install(package(ident=ident, files={"bad.png": b"not an image"}))
    assert path.read_bytes() == damaged and old.is_dir()

    restored = mods.install(package(ident=ident, version="1.2.3"))
    assert not restored["enabled"] and restored["version"] == "1.2.3"
    assert old.is_dir()  # A broken record cannot designate a directory for removal.
    mods.restore(Host())
    assert client.get("/api/mods").json() == {"mods": [restored, {**healthy, "enabled": True}]}
    assert not old.exists()
    assert client.get(healthy["resources"][0]["url"]).content == image()


@pytest.mark.parametrize("ident", ["momo.qq", "momo.minecraft"])
def test_repair_stops_only_verified_package_id_and_does_not_inherit_grants(integration, tmp_path, ident):
    host, build = integration
    mods.install(build(ident))
    mods.set_enabled(ident, True)
    path = mods._record_path(ident)
    private = tmp_path / "mod-data" / ident / "player"
    private.write_bytes(b"keep")
    damaged = b'{"manifest":{"id":"other.mod"}}'
    path.write_bytes(damaged)
    host.calls.clear()
    with pytest.raises(ValueError, match="signature"):
        mods.install(package(ident=ident, files={mod_bundle.INTEGRATIONS[ident]["entry"]: b""}, key=Ed25519PrivateKey.generate()))
    assert host.calls == []
    host.reject_stop = True
    with pytest.raises(mods.ModRuntimeError, match="stop unconfirmed"):
        mods.install(build(ident))
    assert path.read_bytes() == damaged and private.read_bytes() == b"keep"
    host.reject_stop = False
    fixed = mods.install(build(ident), expected_release=(ident, "1.0.0"))
    assert not fixed["enabled"] and not mods.integration_root(ident)
    assert host.calls == [{"id": ident, "binding": None}] * 2
    assert private.read_bytes() == b"keep"
    assert client.get("/api/mods").json() == {"mods": [fixed]}


@pytest.mark.parametrize("platform", ["win32-x64", "win32-arm64"])
def test_moved_profile_keeps_portable_mods_without_activating_mac_integrations(integration, monkeypatch, platform):
    host, build = integration
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    originals = {}
    for ident in ("momo.qq", "momo.minecraft"):
        mods.install(build(ident))
        mods.set_enabled(ident, True)
        originals[ident] = mods._record_path(ident).read_bytes()
    mods.install(package())
    local = mods.set_enabled("artist.evening", True)
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: platform)
    other = Host()
    mods.restore(other)
    assert other.calls == []
    assert not any(item["compatible"] for item in mods.official_catalog())
    assert client.get("/api/mods").json() == {"mods": [local], "unavailable": sorted(originals)}
    assert client.get(local["resources"][0]["url"]).content == image()
    for ident, raw in originals.items():
        assert mods._record_path(ident).read_bytes() == raw
        assert mods.integration_root(ident) is None and not mods.integration_version(ident)
        assert client.post("/api/mods/official/" + ident).status_code == 400
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    mods.restore(host)
    assert all(mods.integration_root(ident) for ident in originals)


def test_verified_record_tracks_platform_key_and_exact_disk_content(integration, monkeypatch):
    _, build = integration
    ident = "momo.qq"
    mods.install(build(ident))
    mods.set_enabled(ident, True)
    path = mods._record_path(ident)
    original = path.read_bytes()
    first = mods.integration_root(ident)
    assert first and mods.integration_root(ident) == first
    with monkeypatch.context() as changed:
        changed.setattr(mod_bundle, "PUBLIC_KEY", base64.b64encode(Ed25519PrivateKey.generate().public_key().public_bytes_raw()).decode())
        assert mods.integration_root(ident) is None
    assert mods.integration_root(ident) == first
    path.write_bytes(original.replace(b'"Evening"', b'"Changed"'))
    assert mods.integration_root(ident) is None
    assert mods.installed_catalog() == {"mods": [], "unavailable": [ident]}
    path.write_bytes(original)
    assert mods.integration_root(ident) == first
    mods.set_enabled(ident, False)
    assert mods.integration_root(ident) is None


@pytest.mark.parametrize("action", ["update", "uninstall"])
def test_retiring_a_shared_package_never_breaks_the_remaining_owner(action):
    first = mods.install(package(ident="first.art"))
    mods.set_enabled("first.art", True)
    mods.install(package(ident="other.art"))
    path = mods._record_path("other.art")
    other = json.loads(path.read_bytes())
    other["package"] = mods._read("first.art")["package"]
    path.write_text(json.dumps(other))
    if action == "update":
        mods.install(package(ident="other.art", version="1.1.0"))
    else:
        mods.uninstall("other.art")
    mods.restore(Host())
    assert client.get(first["resources"][0]["url"]).content == image()


def test_recovery_keeps_packages_while_installed_index_is_missing(tmp_path):
    mods.install(package())
    record = mods.set_enabled("artist.evening", True)
    registry = tmp_path / "mods/installed"
    hidden = tmp_path / "saved-index"
    registry.rename(hidden)
    mods.restore(Host())
    assert mods.installed_catalog() == {"mods": []}
    hidden.rename(registry)
    assert client.get(record["resources"][0]["url"]).content == image()


def test_partial_directory_scan_cannot_delete_or_report_an_empty_catalog(monkeypatch):
    mods.install(package())
    record = mods.set_enabled("artist.evening", True)

    def unreadable():
        raise PermissionError("private path")

    with monkeypatch.context() as patch:
        patch.setattr(mods, "_selections", unreadable)
        mods.restore(Host())
        response = client.get("/api/mods")
        assert response.status_code == 409 and "private path" not in response.text

    assert client.get(record["resources"][0]["url"]).content == image()
