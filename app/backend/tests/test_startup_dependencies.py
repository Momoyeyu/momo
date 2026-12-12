"""Resource status and a usable profile must not depend on starting neural inference."""

import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

import pytest

from app.core import db


def test_idle_profile_and_resource_status_do_not_load_media_runtimes(tmp_path):
    backend = Path(__file__).resolve().parents[1]
    script = """
import sys
sys.path.insert(0, sys.argv[1])
from app.main import app
from app.core import db
from app.services import resources
assert app.routes
assert resources.status()["asr"]["ready"] is False
assert not {"numpy", "sherpa_onnx", "onnxruntime", "tokenizers", "av", "PIL.Image"}.intersection(sys.modules)
db.reset()
"""
    env = {name: value for name, value in os.environ.items() if not name.startswith("MOMO_")}
    env.update(MOMO_DATA_DIR=str(tmp_path / "profile"), MOMO_RESOURCES_DIR=str(tmp_path / "resources"))
    subprocess.run([sys.executable, "-IB", "-c", script, str(backend)], env=env, check=True, timeout=40)


@pytest.mark.parametrize(("platform", "suffix"), [("win32", ".dll"), ("darwin", ".dylib"), ("linux", ".so")])
def test_ondir_vector_library_uses_package_directory_not_process_directory(tmp_path, monkeypatch, platform, suffix):
    package = tmp_path / "应用程序" / "_internal" / "sqlite_vec"
    package.mkdir(parents=True)
    (package / ("vec0" + suffix)).touch()
    spec = SimpleNamespace(origin=str(package / "__init__.pyc"), submodule_search_locations=[str(package)])
    monkeypatch.setattr(db, "find_spec", lambda name: spec)
    monkeypatch.setattr(db, "sys", SimpleNamespace(platform=platform))
    loaded = []
    db._vector_library().load(SimpleNamespace(load_extension=loaded.append))
    assert loaded == [str(package / "vec0")]


def test_nonstandard_vector_layout_preserves_vendor_loader(monkeypatch):
    vendor = SimpleNamespace(load=lambda connection: None)
    monkeypatch.setattr(db, "find_spec", lambda name: SimpleNamespace(origin=None))
    monkeypatch.setitem(sys.modules, "sqlite_vec", vendor)
    assert db._vector_library() is vendor


def test_native_vector_library_matches_wheel_path_and_remains_available_after_reopen():
    vendor = pytest.importorskip("sqlite_vec")
    if db.sqlite_vec is not vendor:
        assert db.sqlite_vec.path == Path(vendor.loadable_path())
    if not hasattr(sqlite3.Connection, "enable_load_extension"):
        pytest.skip("SQLite lacks extension support")
    for _ in range(2):
        result = db.conn().execute("SELECT vec_version()").fetchone()[0]
        assert result.removeprefix("v") == vendor.__version__
        db.reset()


def test_vector_load_failure_restores_extension_policy(monkeypatch):
    transitions = []

    def rejected(connection):
        raise sqlite3.OperationalError("Library unavailable")

    monkeypatch.setattr(db, "sqlite_vec", SimpleNamespace(load=rejected))
    db._enable_vectors(SimpleNamespace(enable_load_extension=transitions.append))
    assert transitions == [True, False]


def test_connection_is_not_published_if_extension_permission_cannot_be_revoked(monkeypatch):
    closed = []

    def toggle(enabled):
        if not enabled:
            raise sqlite3.OperationalError("Cannot revoke permission")

    candidate = SimpleNamespace(enable_load_extension=toggle, close=lambda: closed.append(True))
    monkeypatch.setattr(db, "sqlite_vec", SimpleNamespace(load=lambda conn: None))
    monkeypatch.setattr(db, "_prepare_database", lambda: None)
    monkeypatch.setattr(db, "_connect", lambda path: candidate)
    with pytest.raises(sqlite3.OperationalError, match="revoke"):
        db.conn()
    assert closed == [True]
    assert db._conn is None
