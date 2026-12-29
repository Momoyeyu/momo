"""Exercise a real v0.3.2 profile through two packaged desktop installations.

Only synthetic data in a fresh directory is ever passed to either application.
The old Python sources come from the tagged release. For offline Windows
builds, supply the same git archive via --baseline.
"""
from contextlib import closing
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import wave
import zipfile

APP = Path(__file__).resolve().parents[1]
BASELINE = "52699057f8be64a9726a87298b5f71f639d3bd31"
SOURCE_DIGEST = "9e572103b3907f93163565b90b71c78c9fffed350f1ced97cefd9eaee076023a"


def seed(directory: Path, baseline: Path | None) -> Path:
    blob = baseline.read_bytes() if baseline else subprocess.check_output([
        "git", "archive", "--format=zip", BASELINE, "app/backend/app",
        "app/backend/resources/soul.md",
    ], cwd=APP.parent)
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        # Check the actual sources before executing them. ZIP timestamps and
        # compression may differ across systems, so hash names and file data.
        digest = hashlib.sha256()
        for name in sorted(archive.namelist()):
            digest.update(name.encode() + b"\0" + hashlib.sha256(archive.read(name)).digest())
        if archive.comment.decode() != BASELINE or digest.hexdigest() != SOURCE_DIGEST:
            raise ValueError("The baseline does not match the v0.3.2 release sources.")
        archive.extractall(directory / "previous")
    old = directory / "previous/app/backend"
    data = directory / "用户 01/momo/data"
    data.mkdir(parents=True)
    subprocess.run([sys.executable, "-c", """
from app.core import db, state
from app.services import checkpoint, memory

memory.schedule_index = lambda: None
document = state.load()
document['settings']['general'].update(lang='ja', sfxVolume=19)
document['settings']['tts'].update(voice='fixture.wav', prompt='テスト')
state.write_state(document)
gen, at = checkpoint.generation(), '2026-11-19T01:00:00+00:00'
checkpoint.begin_turn('周六去哪？', gen, at)
checkpoint.append_sentence('一起去看海。', gen, at)
checkpoint.acknowledge(checkpoint.current_run(gen, at), '一起去看海。', gen)
checkpoint.finish_turn(gen, at)
memory.add_memory('周六去看海', pinned=True)
db.reset()
"""], check=True, cwd=old, env={**os.environ, "MOMO_DATA_DIR": str(data), "PYTHONUTF8": "1"})
    (data / "tts").mkdir()
    with wave.open(str(data / "tts/fixture.wav"), "wb") as clip:
        clip.setparams((1, 2, 16000, 0, "NONE", ""))
        clip.writeframes(bytes(4 * 16000 * 2))
    return data


def exercise(resources: Path, data: Path, mode: str) -> None:
    cmd = ["node", "--experimental-transform-types", str(APP / "scripts/frozen-core.mjs"),
           str(resources.resolve()), str(data), mode]
    result = subprocess.run(cmd, cwd=resources, input=b"", stdout=subprocess.PIPE,
                            check=True, timeout=180)
    assert json.loads(result.stdout)["verified"]
    for filename in ("settings.sqlite", "momo.db"):
        path = data / filename
        assert path.is_file()
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("PRAGMA quick_check").fetchone() == ("ok",)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("resources", type=Path)
    parser.add_argument("--reinstall", type=Path, help="Resources under the second installation")
    parser.add_argument("--baseline", type=Path, help="Trusted v0.3.2 source ZIP from git archive")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="momo upgrade ") as tmp:
        data = seed(Path(tmp), args.baseline)
        def originals():
            return [hashlib.sha256((data / name).read_bytes()).digest()
                    for name in ("momo.yaml", "tts/fixture.wav")]
        before = originals()
        exercise(args.resources, data, "--upgrade")
        backups = sorted((data / "migrations").glob("pre-pi-*.sqlite3"))
        assert len(backups) == 1
        exercise(args.reinstall or args.resources, data, "--reopen")
        assert sorted((data / "migrations").glob("pre-pi-*.sqlite3")) == backups
        assert originals() == before
    print("PASS v0.3.2 upgrade and reopen, dialogue, pin, settings, voice and single rollback point")


if __name__ == "__main__":
    main()
