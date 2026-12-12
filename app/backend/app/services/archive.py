"""Explicit, bounded data transfer with SQLite online backup and verified staging."""

from contextlib import closing, nullcontext
import hashlib
import io
import json
import logging
import os
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import tempfile
import time
from typing import BinaryIO
import zipfile
import yaml
import uuid
from ..core import db, state
from ..models import first_meeting
from . import memory

LIMIT = 512 * 1024 * 1024
MAX_FILES = 2048
CHUNK_SIZE = 256 * 1024
logger = logging.getLogger(__name__)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def temporary_file() -> BinaryIO:
    """Keep all transfer files on the data volume and outside the directory being replaced."""
    parent = state.DATA_DIR.parent
    parent.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryFile(mode="w+b", dir=parent)


def _copy(source: BinaryIO, target: BinaryIO | None, limit: int) -> dict:
    size = 0
    checksum = hashlib.sha256()
    while chunk := source.read(CHUNK_SIZE):
        size += len(chunk)
        if size > limit:
            raise ValueError("Archive exceeds size limit")
        checksum.update(chunk)
        if target is not None:
            target.write(chunk)
    return {"size": size, "sha256": checksum.hexdigest()}


def _snapshot(directory: Path) -> dict[str, Path]:
    """Capture one generation. Compression and hashing happen after releasing both locks."""
    database = directory / "momo.db"
    config = directory / "momo.yaml"
    files = {"momo.db": database, "momo.yaml": config}
    with db._lock, state.configuration_lock:
        with closing(sqlite3.connect(database)) as dest:
            db.conn().backup(dest)
        config.write_bytes(state.export_yaml())
        size = database.stat().st_size + config.stat().st_size
        if size > LIMIT:
            raise ValueError("Export exceeds size limit")
        references = state.DATA_DIR / "tts"
        if references.is_dir() and not references.is_symlink():
            for item in references.iterdir():
                if item.is_symlink() or not item.is_file():
                    continue
                size += item.stat().st_size
                if size > LIMIT or len(files) + 2 > MAX_FILES:
                    raise ValueError("Export exceeds size limit")
                # Use neutral local names. Only the archive carries the reference name.
                copy = directory / f"audio-{len(files)}"
                shutil.copyfile(item, copy)
                files["tts/" + item.name] = copy
    return files


def _write_archive(output: BinaryIO, files: dict[str, Path]) -> None:
    records = {}
    remaining = LIMIT
    stamp = time.localtime()[:6]
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, path in files.items():
            entry = zipfile.ZipInfo(name, stamp)
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o600 << 16
            with path.open("rb") as source, archive.open(entry, "w") as target:
                record = _copy(source, target, remaining)
            records[name] = record
            remaining -= record["size"]
        manifest = json.dumps({"format": "momo-data", "version": 1, "files": records})
        if len(manifest) > remaining:
            raise ValueError("Export exceeds size limit")
        archive.writestr("manifest.json", manifest)
    if output.tell() > LIMIT:
        raise ValueError("Export exceeds size limit")


def export_file() -> BinaryIO:
    """Return a seekable, private ZIP. The response owns and closes it."""
    output = temporary_file()
    try:
        with tempfile.TemporaryDirectory(prefix=".momo-export-", dir=state.DATA_DIR.parent) as tmp:
            _write_archive(output, _snapshot(Path(tmp)))
        output.seek(0)
        return output
    except BaseException:
        output.close()
        raise


def export_data() -> bytes:
    """Byte adapter for offline tools. The live API streams export_file() instead."""
    with export_file() as output:
        return output.read()


def _inventory(archive: zipfile.ZipFile):
    entries = archive.infolist()
    names = {entry.filename for entry in entries}
    if len(entries) > MAX_FILES or len(entries) != len(names) or sum(entry.file_size for entry in entries) > LIMIT:
        raise ValueError("Archive exceeds limits or contains duplicates")
    for entry in entries:
        name = entry.filename
        path = PurePosixPath(name)
        if (
            entry.is_dir() or path.is_absolute() or ".." in path.parts
            or name != entry.orig_filename or str(path) != name or "\\" in name or ":" in name
            or (entry.external_attr >> 16) & 0o170000 == 0o120000
        ):
            raise ValueError("Invalid archive path")
        if name in ("momo.db", "momo.yaml", "manifest.json"):
            continue
        if len(path.parts) != 2 or not (name.startswith("tts/") or (name.startswith("avatars/") and name.endswith(".zip"))):
            raise ValueError("Unsupported archive entry")

    # Only the small index is decoded as a whole. Allow 2 KiB per possible entry,
    # including escaped Unicode filenames and the SHA-256 record.
    if "manifest.json" not in names or archive.getinfo("manifest.json").file_size > MAX_FILES * 2048:
        raise ValueError("Invalid archive manifest")
    manifest = json.loads(archive.read("manifest.json"))
    if not isinstance(manifest, dict) or manifest.get("format") != "momo-data" or manifest.get("version") != 1:
        raise ValueError("Unsupported archive version")
    records = manifest.get("files")
    if not isinstance(records, dict) or set(records) != names - {"manifest.json"} or "momo.db" not in records:
        raise ValueError("Archive manifest mismatch")
    return records


def _output(name: str, stage: Path | None, collect: bool):
    if collect:
        return io.BytesIO()
    # Avatars belong to IndexedDB. Verify their entire contents without writing
    # another copy into the backend profile.
    if stage is None or name.startswith("avatars/"):
        return nullcontext(None)
    target = stage / name
    target.parent.mkdir(parents=True, exist_ok=True)
    return target.open("xb")


def _read_archive(raw: bytes | BinaryIO, *, stage: Path | None = None, collect=False):
    source = io.BytesIO(raw) if isinstance(raw, (bytes, bytearray)) else raw
    if source.seek(0, os.SEEK_END) > LIMIT:
        raise ValueError("Archive exceeds size limit")
    source.seek(0)
    files = {}
    with zipfile.ZipFile(source) as archive:
        records = _inventory(archive)
        for name, expected in records.items():
            info = archive.getinfo(name)
            if not isinstance(expected, dict) or info.file_size != expected.get("size"):
                raise ValueError("Archive integrity check failed")
            with archive.open(info) as entry, _output(name, stage, collect) as target:
                actual = _copy(entry, target, info.file_size)
                if actual["size"] != info.file_size or actual["sha256"] != expected.get("sha256"):
                    raise ValueError("Archive integrity check failed")
                if collect:
                    files[name] = target.getvalue()
    return files if collect else records


def validate(raw):
    """Inspect a backup and return the files to callers that explicitly need bytes."""
    return _read_archive(raw, collect=True)


def verify_file(source: BinaryIO) -> list[dict]:
    """Return only the verified records the IndexedDB owner needs to extract."""
    records = _read_archive(source)
    return [{"name": name, "size": item["size"], "sha256": item["sha256"]}
            for name, item in records.items() if name.startswith("avatars/")]


def _withdraw_extensions():
    from .coordinator import runtime

    if runtime.started:
        from . import extend

        extend.hub.close()
        extend.hub.configure([])


def _reconcile_restored_extensions():
    """Replace live authority while the maintenance barrier still owns attention.

    Never wait for host RPC while holding the SQLite lock: the pipe reader may
    need that same lock to persist a final execution receipt before replying.
    """
    from .coordinator import runtime

    if not runtime.started:
        return
    from . import extend

    extend.hub.close()
    try:
        if not extend.configure(state.section("extensions")):
            raise RuntimeError("Plugin host did not acknowledge restored capabilities")
    except BaseException as error:
        # This publishes an empty, configured gate even if the host is gone;
        # an old turn snapshot cannot initialize the retired configuration again.
        _withdraw_extensions()
        raise RuntimeError(
            "Restore could not reconcile capabilities; momo remains paused"
        ) from error


def import_data(raw):
    from .coordinator import runtime

    if runtime.started and not runtime.restoring:
        raise RuntimeError("Pause momo through data maintenance before restoring")
    root = state.DATA_DIR
    root.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".momo-import-", dir=root.parent, ignore_cleanup_errors=True) as tmp:
        stage = Path(tmp) / "new"
        stage.mkdir(mode=0o700)
        _read_archive(raw, stage=stage)
        with closing(sqlite3.connect(stage / "momo.db")) as test:
            if test.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("Invalid SQLite database")
            required = {"meta", "memories", "sessions", "messages"}
            if not required.issubset(
                {
                    r[0]
                    for r in test.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    )
                }
            ):
                raise ValueError("Unsupported database schema")
        if (stage / "momo.yaml").exists():
            if not isinstance(
                yaml.safe_load((stage / "momo.yaml").read_text(encoding="utf-8")), dict
            ):
                raise ValueError("Invalid configuration")
        else:
            # Early empty-profile backups omitted YAML; make their defaults explicit
            # so browser persistence cannot resurrect settings from before restore.
            (stage / "momo.yaml").write_text(
                yaml.safe_dump(state.DEFAULT_STATE, allow_unicode=True),
                encoding="utf-8",
            )
        _replace_profile(root, stage)


def _activate_profile(previous_generation):
    """Reopen both stores and retire handles created against either earlier generation."""
    db.conn()
    state.load()
    with db.tx() as connection:
        generation = max(previous_generation, first_meeting.generation(connection)) + 1
        connection.execute(
            "UPDATE sessions SET generation=?,summary_version=summary_version+1 WHERE id=?",
            (generation, db.LIVE_ID),
        )
        first_meeting.rebind_generation(connection)
        connection.execute(
            "UPDATE runs SET status='interrupted',updated_at=? WHERE status IN ('processing','generated')",
            (db.now_iso(),),
        )
    return generation


def _resume_index():
    # A background scheduling failure cannot undo a published profile.
    try:
        memory.schedule_index()
    except (OSError, RuntimeError, sqlite3.Error):
        logger.warning("Could not schedule memory indexing after profile replacement")


def _replace_profile(root, stage):
    # Keep the original outside temporary storage even if rollback runs out of disk space.
    backup = root.parent / (root.name + ".pre-import-" + uuid.uuid4().hex)
    kept = []
    moved = installed = reconciled = False
    desktop = state.begin_restore()
    try:
        # The worker owns SQLite handles too. Close it outside the DB lock
        # while the maintenance barrier still excludes new model turns.
        from . import pi_transport
        memory.shutdown_index()
        pi_transport.shutdown()
        with db._lock, state.configuration_lock:
            generation = first_meeting.generation(db.conn())
            state.close_settings()
            db.reset()
            os.replace(root, backup)
            moved = True
            os.replace(stage, root)
            installed = True
            generation = _activate_profile(generation)

        # Archives neither distribute installed code nor replace private Mod accounts.
        for name in ("mods", "mod-data"):
            source = backup / name
            if source.is_dir() and not source.is_symlink():
                os.replace(source, root / name)
                kept.append(name)
        _reconcile_restored_extensions()
        reconciled = True
        if desktop:
            state.finish_restore()
    except BaseException:
        # A rejected publication must also withdraw the just-admitted capabilities.
        try:
            if reconciled:
                _withdraw_extensions()
        finally:
            with db._lock, state.configuration_lock:
                if moved:
                    state.close_settings()
                    db.reset()
                    for name in kept:
                        os.replace(root / name, backup / name)
                    if installed:
                        os.replace(root, stage)
                    os.replace(backup, root)
                    if installed:
                        _activate_profile(generation)
                if desktop:
                    state.finish_restore()
            _resume_index()
        raise

    # Publication is the commit point. Do not tell the renderer to restore its
    # old IndexedDB files if an antivirus or another process still holds a file.
    try:
        shutil.rmtree(backup)
    except OSError:
        logger.warning("Could not remove the previous profile after successful restore")
    _resume_index()
