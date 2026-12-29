"""Collect readable upstream notices from the isolated, locked build environment."""
from importlib import metadata
from pathlib import Path
import sys
import sysconfig

# Some wheels provide a license expression, but no license file. These four
# are available under Apache-2.0. Preserve the shared text and source URLs.
APACHE = {
    "flatbuffers": "https://github.com/google/flatbuffers",
    "tokenizers": "https://github.com/huggingface/tokenizers",
    "sherpa-onnx-core": "https://github.com/k2-fsa/sherpa-onnx",
    "sqlite-vec": "https://github.com/asg017/sqlite-vec",
}


def python_notices(licenses: Path, media: bool) -> None:
    licenses.mkdir(exist_ok=True, parents=True)
    license_path = Path(sys.base_prefix) / "LICENSE.txt"
    if not license_path.exists():
        license_path = Path(sysconfig.get_path("stdlib")) / "LICENSE.txt"
    lines = ["momo | Python packages and runtime notices",
             "Licenses for components in the build environment. Not all packages ship.",
             "Python " + sys.version.split()[0], license_path.read_text(encoding="utf-8")]
    for dist in sorted(metadata.distributions(), key=lambda d: d.name.lower()):
        name = dist.name.lower()
        if name == "av" and not media:
            continue
        lines.append(f"{dist.name} {dist.version}   https://pypi.org/project/{dist.name}/{dist.version}/")
        if name in APACHE:
            lines.append("Apache-2.0 (text reproduced under sherpa-onnx)   " + APACHE[name])
        for entry in sorted(dist.files or []):
            file = entry.as_posix()
            if not (".dist-info/" in file or file.startswith("onnxruntime/")):
                continue
            if not any(part in entry.name.lower() for part in ("licen", "notice", "copying", "copyright")):
                continue
            if entry.suffix.lower() not in {"", ".txt", ".md", ".rst", ".bsd", ".apache"}:
                continue
            lines.append(Path(entry.locate()).read_text(encoding="utf-8", errors="replace"))
    (licenses / "PYTHON-NOTICES.txt").write_text("\n\n".join(lines) + "\n", encoding="utf-8")
