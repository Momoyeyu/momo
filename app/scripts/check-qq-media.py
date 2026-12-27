"""Probe the private QQ media pipe with one local two-frame video."""
import io
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys


BACKEND = Path(__file__).resolve().parents[1] / "backend"
EXPECTED = {
    "cover": {"width": 32, "height": 32, "duration": 0.5},
    "sample": {"duration": 0.5, "sampleSeconds": [0, 0.25]},
    "video_speech": {},
}


def valid_payload(op, data):
    if op == "cover":
        png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(">II", 32, 32)
        return data.startswith(png) and data.endswith(b"IEND\xaeB\x60\x82")
    if op == "sample":
        # JPEG start-of-frame lists height before width for the two-panel strip.
        frame = re.search(rb"\xff[\xc0-\xc3]..\x08(.{4})", data, re.DOTALL)
        return (data.startswith(b"\xff\xd8") and data.endswith(b"\xff\xd9")
                and frame and frame[1] == struct.pack(">HH", 32, 64))
    return not data


def main():
    if len(sys.argv) > 2 or (len(sys.argv) == 2 and not Path(sys.argv[1]).is_absolute()):
        raise SystemExit("Usage: check-qq-media.py [/absolute/path/to/momo-backend]")
    command = sys.argv[1:] or [sys.executable, "-Esu", str(BACKEND / "desktop.py")]
    keep = {"PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LD_LIBRARY_PATH"}
    env = {k: v for k, v in os.environ.items() if k.upper() in keep or k.startswith("_PYI_")}
    clip = (BACKEND / "tests/fixtures/qq-color-pattern.mp4").read_bytes()
    request = b"".join(json.dumps({"op": op, "size": len(clip)}).encode("ascii") + b"\n" + clip
                       for op in EXPECTED)
    child = subprocess.run([*command, "--qq-media-stdio"], input=request, env=env, timeout=60,
                           capture_output=True, close_fds=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if child.returncode:
        raise SystemExit(f"QQ media child exited with status {child.returncode}")
    stream = io.BytesIO(child.stdout)
    for op, expected in EXPECTED.items():
        line = stream.readline(1024)
        header = json.loads(line.decode("ascii")) if line.endswith(b"\n") else None
        size = header.pop("size", None) if isinstance(header, dict) else None
        if type(size) is not int or not 0 <= size <= 1024 * 1024 or header != expected:
            raise SystemExit(f"Invalid {op} response header")
        data = stream.read(size)
        if len(data) != size or not valid_payload(op, data):
            raise SystemExit(f"Invalid {op} payload")
    if stream.read(1):
        raise SystemExit("Unexpected output after the last response")
    print("PASS QQ media cover, frame strip, silent track and clean exit")


if __name__ == "__main__":
    try:
        main()
    except subprocess.TimeoutExpired:
        raise SystemExit("QQ media child timed out") from None
    except (OSError, ValueError, RecursionError):
        raise SystemExit("QQ media probe could not launch or parse the response") from None
