"""Create and validate a content-only portrait mod with the player's installer."""
import argparse
from hashlib import sha256
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app.services.mod_bundle import MAX_CONTENT, PORTRAIT_PATH, stage


def pack(root: Path, ident: str, name: str, version: str) -> bytes:
    files: dict[str, str] = {}
    archive = io.BytesIO()
    with ZipFile(archive, "w") as bundle:
        for image in sorted((root / "portraits").glob("*/*")):
            if image.name.startswith("."):
                continue
            path = image.relative_to(root).as_posix()
            if not PORTRAIT_PATH.fullmatch(path) or not image.is_file() or image.resolve() != image:
                raise ValueError(f"Unexpected portrait file: {path}")
            if archive.tell() + image.stat().st_size > MAX_CONTENT:
                raise ValueError("Content exceeds extraction limit")
            data = image.read_bytes()
            files[path] = sha256(data).hexdigest()
            bundle.writestr(path, data)
        if not files:
            raise ValueError("Expected portraits/k1 or portraits/k2 inside the source directory")
        bundle.writestr("manifest.json", json.dumps({
            "formatVersion": 1, "kind": "content", "id": ident, "name": name,
            "version": version, "momoApi": "^1.0.0", "platforms": ["*"], "files": files,
            "resources": [{"type": "portrait", "path": path} for path in files],
        }))
    with TemporaryDirectory() as folder:
        stage(archive, Path(folder))
    return archive.getvalue()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--id", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--version", default="1.0.0")
    parser.add_argument("--output", required=True, type=Path)
    options = parser.parse_args()
    if options.output.suffix != ".momomod":
        parser.error("Output must end in .momomod")
    try:
        data = pack(options.source.resolve(), options.id, options.name, options.version)
        with options.output.open("xb") as target:
            target.write(data)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(f"Verified {options.output.name} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
