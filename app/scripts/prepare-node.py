"""Stage a self-contained Node runtime for the two fixed desktop endpoints."""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = "24.24.0"
# From the Node distribution's SHASUMS256.txt, pinned independently of downloads.
DIGESTS = {
    "darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
    "darwin-x64": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
    "linux-x64": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    "win-x64": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
}


def verify(file: Path, target: str):
    with file.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != DIGESTS[target]:
            raise ValueError(f"Invalid Node archive for {target}")


def prepare(target: str, archive: Path | None, destination: Path):
    windows = target.startswith("win-")
    prefix = f"node-v{VERSION}-{target}"
    name = prefix + (".zip" if windows else ".tar.gz")
    binary = "node.exe" if windows else "bin/node"
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".node-") as temp:
        work = Path(temp)
        if not archive:
            cache = ROOT / "target" / "downloads"
            cache.mkdir(parents=True, exist_ok=True)
            archive = cache / name
            if not archive.is_file():
                download = work / name
                with urllib.request.urlopen(f"https://nodejs.org/dist/v{VERSION}/{name}", timeout=90) as source:
                    with download.open("wb") as output:
                        shutil.copyfileobj(source, output)
                verify(download, target)
                os.replace(download, archive)
        verify(archive, target)
        staging = work / "runtime"
        with (zipfile.ZipFile(archive) if windows else tarfile.open(archive, "r:gz")) as package:
            for filename in (binary, "LICENSE"):
                member = prefix + "/" + filename
                path = staging / filename
                path.parent.mkdir(parents=True, exist_ok=True)
                stream = package.open(member) if windows else package.extractfile(member)
                with stream, path.open("wb") as output:
                    shutil.copyfileobj(stream, output)
        (staging / binary).chmod(0o755)
        previous = work / "previous"
        if destination.exists():
            destination.rename(previous)
        try:
            staging.rename(destination)
        except OSError:
            if previous.exists():
                previous.rename(destination)
            raise
    print(f"Verified Node {VERSION} for {target}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node-archive", type=Path)
    args = parser.parse_args()
    os_name = "win" if sys.platform == "win32" else sys.platform
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}.get(platform.machine().lower(), platform.machine().lower())
    target = f"{os_name}-{arch}"
    if target not in DIGESTS:
        raise SystemExit(f"Unsupported Node platform: {target}")
    prepare(target, args.node_archive, ROOT / "resources/node")


if __name__ == "__main__":
    main()
