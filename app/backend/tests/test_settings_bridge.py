"""Real SQLite service behind the Python settings gateway, isolated from player data."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import shutil
import sqlite3
from contextlib import closing
import subprocess
from threading import Lock

from fastapi.testclient import TestClient
import pytest
import yaml

from app.core import db, runtime_link, state
from app.main import app
from app.services import archive, checkpoint, coordinator, preferences_tools
from app.services import state as settings


# Only the framing is synthetic. The worker uses the same SettingsService class as Electron.
CORE = """
import { createInterface } from "node:readline";
const { createApplication } = await import(process.argv[1]);
const events = [];
const application = createApplication({
  dataDir: process.argv[2],
  settingsChanged: value => events.push(value),
  localeChanged: () => {},
});
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, payload } = JSON.parse(line);
  try {
    const result = application.call(method, payload);
    const view = application.read("settings.read");
    const projection = view && {
      revision: Number(view.headers["x-momo-settings-revision"]),
      state: JSON.parse(new TextDecoder().decode(view.body)),
    };
    console.log(JSON.stringify({ id, ok: true, result, projection, events: events.splice(0) }));
  } catch {
    console.log(JSON.stringify({ id, ok: false, events: events.splice(0) }));
  }
}
application.close();
"""


@pytest.fixture
def views():
    return []


@pytest.fixture
def bridge(views):
    node = shutil.which("node")
    if not node:
        pytest.skip("The desktop settings integration requires Node")
    entry = Path(__file__).resolve().parents[2] / "core" / "application.ts"
    command = [
        node,
        "--experimental-transform-types",
        "--input-type=module",
        "-e",
        CORE,
        entry.as_uri(),
        str(state.DATA_DIR),
    ]
    events = []
    transport_lock = Lock()
    with subprocess.Popen(
        command, text=True, encoding="utf-8", stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as child:

        def send(frame):
            if frame["type"] != "call":
                return
            with transport_lock:
                child.stdin.write(json.dumps(frame) + "\n")
                child.stdin.flush()
                receipt = json.loads(child.stdout.readline())
                events.extend(receipt.pop("events"))
                views.append(receipt.pop("projection", None))
                runtime_link.receive(receipt)

        runtime_link.install(send)
        try:
            yield events
        finally:
            try:
                state.close_settings()
            finally:
                runtime_link.shutdown()
                child.stdin.close()
                assert child.wait(timeout=10) == 0


def test_player_and_pi_commit_against_one_private_profile(bridge, monkeypatch):
    state.STATE_PATH.write_text(
        yaml.safe_dump(
            {
                "avatarId": "old-skin",
                "avatars": [{"id": "old-skin"}],
                "future": {"preserve": True},
                "settings": {"llm": {"key": "fixture-model-key"}, "embedding": {"key": "retired"}},
            }
        )
    )
    client = TestClient(app)
    first = client.get("/api/state")
    assert first.status_code == 200
    assert "embedding" not in first.json()["settings"]
    assert first.json()["avatarId"] == "momo-k1" and "avatars" not in first.json()
    assert (state.DATA_DIR / "settings.sqlite").is_file()
    old = first.headers["x-momo-settings-revision"]
    result = client.patch(
        "/api/state",
        headers={"if-match": f'"{old}"'},
        json={"general": {"lang": "en", "voiceMuted": True, "textSpeed": 87}},
    )
    assert result.status_code == 204
    player = int(result.headers["x-momo-settings-revision"])
    assert bridge == [{"revision": player}]

    runtime = coordinator.Coordinator()
    runtime.schema()
    monkeypatch.setattr(coordinator, "runtime", runtime)
    lease = runtime.enter("settings-player")["leaseId"]
    received = []
    with runtime.run("settings-run", client="settings-player", lease=lease):
        token = coordinator.current_run.set("settings-run")
        try:
            with preferences_tools.invocation(
                "settings-run",
                checkpoint.generation(),
                "settings_update",
                received.append,
                session=runtime,
                notify=settings.notify,
            ):
                answer = preferences_tools.execute(
                    "settings_update", {"audio": {"voice": {"enabled": True}}}
                )
                assert json.loads(answer)["ok"]
        finally:
            coordinator.current_run.reset(token)
    assert received == [{"t": "settings_changed", "patch": {"general": {"voiceMuted": False}}}]
    assert bridge == [{"revision": player}, {"revision": player + 1}]
    stale = client.patch(
        "/api/state", headers={"if-match": str(player)}, json={"general": {"voiceMuted": True}}
    )
    assert stale.status_code == 409
    state.close_settings()
    # A stale rollback YAML must never override a newer SQLite record.
    state.STATE_PATH.write_text("settings: {general: {lang: ja}}")
    saved = client.get("/api/state").json()
    assert saved["settings"]["general"]["lang"] == "en"
    assert saved["settings"]["general"]["voiceMuted"] is False
    assert saved["settings"]["general"]["textSpeed"] == 87
    assert saved["future"]["preserve"]
    assert saved["settings"]["llm"]["key"] == "fixture-model-key"
    assert all(event.keys() == {"revision"} for event in bridge)


def test_concurrent_edits_have_exactly_one_winner_per_revision(bridge):
    base = state.revision()

    def save(volume):
        try:
            settings.apply({"general": {"voiceVolume": volume}}, base)
            return volume
        except state.RevisionConflict:
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        winners = [value for value in pool.map(save, range(24)) if value is not None]
    assert winners == [state.load()["settings"]["general"]["voiceVolume"]]
    assert bridge == [{"revision": base + 1}]


def test_archive_round_trip_and_failed_restore_reopen_the_correct_profile(bridge, views, monkeypatch):
    saved = settings.apply({"general": {"lang": "ja"}, "llm": {"key": "fixture"}}, state.revision())
    backup = archive.export_data()
    files = archive.validate(backup)
    assert set(files) == {"momo.yaml", "momo.db"}
    assert yaml.safe_load(files["momo.yaml"])["settings"]["llm"]["key"] == "fixture"
    changed = settings.apply({"general": {"lang": "en"}}, saved)
    archive.import_data(backup)
    assert state.revision() > changed
    assert state.load()["settings"]["general"]["lang"] == "ja"
    with pytest.raises(state.RevisionConflict):
        settings.apply({"general": {"lang": "en"}}, saved)
    rollback = settings.apply({"general": {"lang": "zh"}}, state.revision())

    held = views[-1]
    before = len(bridge)

    def fail():
        # A browser read cannot observe the candidate while extension checks run.
        assert state.load()["settings"]["general"]["lang"] == "ja"
        assert views[-1] == held
        assert len(bridge) == before
        raise RuntimeError("Restore rejected")

    monkeypatch.setattr(archive, "_reconcile_restored_extensions", fail)
    with pytest.raises(RuntimeError, match="Restore rejected"):
        archive.import_data(backup)
    assert state.revision() > rollback
    assert len(bridge) == before + 1
    assert views[-1] == {"revision": state.revision(), "state": state.get_state()}
    assert state.load()["settings"]["general"]["lang"] == "zh"
    assert state.load()["settings"]["llm"]["key"] == "fixture"
    revisions = [event["revision"] for event in bridge]
    assert revisions == sorted(set(revisions))


def test_native_projection_matches_web_and_restarts_without_reopening_yaml(bridge, views, monkeypatch):
    assert settings.snapshot() == (0, {})
    assert views[-1] == {"revision": 0, "state": {}}
    for document in (
        {},
        {"future": {"a": True}, "settings": {"general": {"lang": "ja"}, "llm": {"thinking": "false"}}},
        {
            "avatarId": "momo-k2",
            "settings": {"llm": {"thinking": True}, "tts": {"voice": "声.wav"}},
        },
        {"settings": {"llm": None, "asr": {"key": "retired"}}, "avatarId": "momo-k1"},
    ):
        settings.replace(document)
        assert views[-1] == {"revision": state.revision(), "state": state.get_state()}

    expected = state.get_state()
    state.close_settings()
    monkeypatch.setattr(
        state, "_yaml_snapshot", lambda: pytest.fail("SQLite must supersede the legacy file")
    )
    assert state.get_state() == expected
    assert views[-1] == {"revision": state.revision(), "state": expected}


def test_unreadable_or_invalid_legacy_profile_is_never_replaced_with_empty_settings(
    bridge, views, monkeypatch
):
    path = state.STATE_PATH
    path.write_text("settings: {general: {lang: ja}}")

    def blocked(*args, **kwargs):
        raise PermissionError("private details")

    with monkeypatch.context() as patch:
        patch.setattr(Path, "read_text", blocked)
        with pytest.raises(OSError, match="momo.yaml") as error:
            state.get_state()
        assert "private details" not in str(error.value)
    for invalid in (b"settings: [fixture-key", b"[fixture-key]", b"settings: {value: .nan}", b"\xff"):
        path.write_bytes(invalid)
        with pytest.raises((ValueError, OSError), match="momo.yaml") as error:
            state.get_state()
        assert "fixture-key" not in str(error.value)
        assert path.read_bytes() == invalid
        assert views[-1] is None
        with closing(sqlite3.connect(state.DATA_DIR / "settings.sqlite")) as db_reader:
            assert db_reader.execute("SELECT count(*) FROM settings").fetchone()[0] == 0
    path.write_text("settings: {general: {lang: ja}}\nimportedAt: 2025-11-20")
    assert state.get_state()["settings"]["general"]["lang"] == "ja"
    assert state.get_state()["importedAt"] == "2025-11-20"
    assert bridge == []


def test_failed_publication_restores_settings_database_mods_and_capabilities(bridge, views, monkeypatch):
    state.write_state({"profile": "imported"})
    with db.tx() as connection:
        connection.execute("INSERT INTO meta(key, value) VALUES('profile', 'imported')")
    saved = archive.export_data()
    state.write_state({"profile": "current"})
    with db.tx() as connection:
        connection.execute("UPDATE meta SET value='current' WHERE key='profile'")
    for folder in ("mods", "mod-data"):
        (state.DATA_DIR / folder).mkdir()
        (state.DATA_DIR / folder / "local").write_text(folder)
    call = runtime_link.call
    events = len(bridge)
    previous = views[-1]
    withdrawals = []
    rejected = False

    def reject_first_publication(method, payload):
        nonlocal rejected
        if method == "settings.finishRestore" and not rejected:
            rejected = True
            assert views[-1] == previous
            assert state.read_state()["profile"] == db.meta_get("profile") == "imported"
            assert list(state.DATA_DIR.parent.glob(state.DATA_DIR.name + ".pre-import-*"))
            raise RuntimeError("Publication rejected")
        return call(method, payload)

    monkeypatch.setattr(runtime_link, "call", reject_first_publication)
    monkeypatch.setattr(archive, "_withdraw_extensions", lambda: withdrawals.append(True))
    with pytest.raises(RuntimeError, match="Publication rejected"):
        archive.import_data(saved)
    assert withdrawals == [True]
    assert state.read_state()["profile"] == db.meta_get("profile") == "current"
    assert views[-1] == {"revision": state.revision(), "state": state.get_state()}
    assert len(bridge) == events + 1
    for folder in ("mods", "mod-data"):
        assert (state.DATA_DIR / folder / "local").read_text() == folder
    assert call("settings.restoreStatus", {}) == {"restoring": False, "revision": state.revision()}


def test_lost_restore_acknowledgments_are_reconciled_without_duplicate_publication(
    bridge, views, monkeypatch
):
    state.write_state({"profile": "imported"})
    saved = archive.export_data()
    state.write_state({"profile": "current"})
    events = len(bridge)
    call = runtime_link.call
    lost = {"settings.beginRestore", "settings.finishRestore"}

    def drop_reply(method, payload):
        result = call(method, payload)
        if method in lost:
            lost.remove(method)
            raise RuntimeError("Lost receipt")
        return result

    monkeypatch.setattr(runtime_link, "call", drop_reply)
    with pytest.raises(RuntimeError, match="Lost receipt"):
        archive.import_data(saved)
    assert state.read_state()["profile"] == "current"
    assert call("settings.restoreStatus", {})["restoring"] is False
    assert len(bridge) == events
    lost.add("settings.finishRestore")
    archive.import_data(saved)
    assert state.read_state()["profile"] == "imported"
    assert views[-1] == {"revision": state.revision(), "state": state.get_state()}
    assert len(bridge) == events + 1


def test_cleanup_error_after_commit_does_not_report_a_failed_restore(bridge, views, monkeypatch):
    state.write_state({"profile": "imported"})
    saved = archive.export_data()
    state.write_state({"profile": "current"})
    events = len(bridge)
    remove = shutil.rmtree
    retained = []

    def cannot_delete(path, *args, **kwargs):
        if ".pre-import-" in str(path):
            assert len(bridge) == events + 1
            assert views[-1]["state"]["profile"] == "imported"
            retained.append(Path(path))
            raise PermissionError("File is still in use")
        return remove(path, *args, **kwargs)

    monkeypatch.setattr(shutil, "rmtree", cannot_delete)
    archive.import_data(saved)
    assert state.read_state()["profile"] == "imported"
    assert len(retained) == 1
    assert (retained[0] / "settings.sqlite").is_file()
    remove(retained[0])
