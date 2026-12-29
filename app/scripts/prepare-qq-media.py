"""Build the macOS QQ decoder from pinned sources without shipping the wheel's encoders.

Run with the locked backend Python. A private staging tree keeps the development
PyAV (also used for encoding game effects) and its package cache untouched.
"""
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

APP = Path(__file__).resolve().parents[1]
CACHE = APP / "target" / "downloads"
OUT = APP / "target" / "qq-media"
FFMPEG = "ffmpeg-8.1.4"
DAV1D = "dav1d-1.5.3"
PYAV = "av-17.1.0"
PYAV_URL = "https://files.pythonhosted.org/packages/5e/e3/477fa20578c284abeda08d91b63ee9abaebc93445d8feeb989d3d444bae1/"
PYAV_HASH = "7f1e71ff621b66253333926f948e00faae11d855b2442133c65128bca64cdeb3"
SOURCES = {
    FFMPEG: ("https://ffmpeg.org/releases/",
             "8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac"),
    DAV1D: ("https://download.videolan.org/pub/videolan/dav1d/1.5.3/",
            "732010aa5ef461fa93355ed2c6c5fedb48ddc4b74e697eaabe8907eaeb943011"),
}
FLAGS = [
    "--disable-static",
    "--enable-shared",
    "--disable-autodetect",
    "--disable-programs",
    "--disable-doc",
    "--disable-debug",
    "--disable-gpl",
    "--disable-version3",
    "--disable-nonfree",
    "--disable-network",
    "--disable-everything",
    "--enable-libdav1d",
    "--enable-avdevice",
    "--enable-avfilter",
    "--enable-decoder=h264,hevc,mpeg4,mjpeg,vp9,av1,libdav1d,aac,mp3,mp3float,flac,vorbis,opus,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_u8",
    "--enable-demuxer=mov,mp3,ogg,flac,aac,wav",
    "--enable-parser=h264,hevc,mpeg4video,mjpeg,vp9,av1,aac,mpegaudio,flac,vorbis,opus",
    "--enable-filter=aresample,aformat,anull,abuffer,abuffersink,scale,format,buffer,buffersink,null",
    "--enable-zlib",
    "--install-name-dir=@loader_path",
]


def source(name: str) -> Path:
    url, digest = (PYAV_URL, PYAV_HASH) if name == PYAV else SOURCES[name]
    file = CACHE / (name + (".tar.gz" if name == PYAV else ".tar.xz"))
    if not file.is_file():
        CACHE.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=CACHE) as scratch:
            temp = Path(scratch) / file.name
            with urllib.request.urlopen(url + file.name, timeout=120) as response, temp.open("wb") as out:
                shutil.copyfileobj(response, out)
            if hashlib.sha256(temp.read_bytes()).hexdigest() != digest:
                raise ValueError("Unexpected source digest for " + name)
            temp.replace(file)
    if hashlib.sha256(file.read_bytes()).hexdigest() != digest:
        raise ValueError("Cached source digest changed for " + name)
    return file


def apple_sdk() -> Path:
    # Standalone Command Line Tools keep a matching SDK alongside the compiler.
    # Full Xcode installations keep the macOS SDK in the platform directory.
    sdk = Path(subprocess.check_output(["xcode-select", "-p"], text=True).strip()) / "SDKs/MacOSX.sdk"
    if not sdk.is_dir():
        sdk = Path(subprocess.check_output(["xcrun", "--sdk", "macosx", "--show-sdk-path"], text=True).strip())
    return sdk


def compile_libraries(work: Path) -> Path:
    for name in SOURCES:
        with tarfile.open(source(name)) as archive:
            archive.extractall(work, filter="data")
    sdk = apple_sdk()
    vendor = work / "vendor"
    env = {**os.environ, "SDKROOT": str(sdk), "MACOSX_DEPLOYMENT_TARGET": "14.0",
           "PKG_CONFIG_LIBDIR": str(vendor / "lib/pkgconfig"), "PKG_CONFIG_PATH": ""}
    subprocess.run(["meson", "setup", "dav-build", DAV1D, "--prefix=" + str(vendor),
                    "--libdir=lib", "--buildtype=release", "--default-library=static",
                    "-Denable_tools=false", "-Denable_tests=false", "-Denable_docs=false"],
                   cwd=work, env=env, check=True)
    subprocess.run(["meson", "compile", "-C", "dav-build", "-j", "3"], cwd=work, env=env, check=True)
    subprocess.run(["meson", "install", "-C", "dav-build"], cwd=work, env=env, check=True)
    build = work / FFMPEG
    subprocess.run(["./configure", "--prefix=/momo-media", *FLAGS], cwd=build, env=env, check=True)
    subprocess.run(["make", "-j3"], cwd=build, env=env, check=True)
    subprocess.run(["make", "install-libs", "install-headers", "DESTDIR=" + str(work)], cwd=build, env=env, check=True)
    return work / "momo-media/lib"


def stage_python(work: Path, lib: Path) -> None:
    stage = work / "stage"
    package = stage / "av"
    # Build the Python bindings against these exact headers, never the
    # prebuilt wheel. Its FFmpeg distribution uses different link options.
    sdk = apple_sdk()
    env = {**os.environ, "SDKROOT": str(sdk), "MACOSX_DEPLOYMENT_TARGET": "14.0",
           "PKG_CONFIG_LIBDIR": str(lib / "pkgconfig"), "PKG_CONFIG_PATH": "",
           "PKG_CONFIG_SYSROOT_DIR": str(work),
           "CFLAGS": "-O2 -g0", "LDFLAGS": "-Wl,-headerpad_max_install_names"}
    subprocess.run(["uv", "pip", "install", "--no-cache", "--no-deps", "--no-binary", "av",
                    "--python", sys.executable, "--target", stage, source(PYAV)],
                   cwd=work, env=env, check=True)
    # Per-install metadata can point at a private absolute source path.
    for origin in stage.glob("av-*.dist-info/direct_url.json"):
        origin.unlink()
    dylibs = package / ".dylibs"
    dylibs.mkdir()
    names = {p.name for p in lib.glob("*.dylib") if re.fullmatch(r"lib(?:av[a-z]+|sw[a-z]+)\.\d+\.dylib", p.name)}
    if len(names) != 7:
        raise ValueError("Expected the seven FFmpeg shared libraries")
    for name in sorted(names):
        shutil.copy2(lib / name, dylibs / name)
    # Each extension sits at a different depth inside av/. Resolve all
    # FFmpeg libraries relative to it and re-seal the freshly built module.
    for extension in package.rglob("*.so"):
        changes = []
        for line in subprocess.check_output(["otool", "-L", extension], text=True).splitlines()[1:]:
            old = line.strip().split(" ", 1)[0]
            name = Path(old).name
            if name in names:
                new = "@loader_path/" + os.path.relpath(dylibs / name, extension.parent)
                changes.extend(["-change", old, new])
            elif not old.startswith(("/usr/lib/", "/System/Library/")):
                raise ValueError("Unexpected dependency " + old)
        if changes:
            extension.chmod(0o755)
            subprocess.run(["install_name_tool", *changes, extension], check=True)
            subprocess.run(["codesign", "--force", "--sign", "-", extension], check=True)
    notices = stage / "notices"
    notices.mkdir()
    shutil.copy2(work / FFMPEG / "COPYING.LGPLv2.1", notices / "FFmpeg-LGPL-2.1.txt")
    shutil.copy2(work / DAV1D / "COPYING", notices / "dav1d-COPYING.txt")
    (notices / "BUILD.txt").write_text(
        "FFmpeg 8.1.4, LGPL 2.1 or later, dynamically linked. Sources unmodified.\n"
        "dav1d 1.5.3 is linked into libavcodec. See dav1d-COPYING.txt.\n"
        "Build and replace the shared libraries following the instructions in "
        "app/scripts/prepare-qq-media.py in the matching momo source tree.\n"
        "Configure command: ./configure --prefix=/momo-media " + " ".join(FLAGS) + "\n"
        + "".join(f"{url}{name}.tar.xz  SHA256 {digest}\n" for name, (url, digest) in SOURCES.items()),
        encoding="utf-8")
    (stage / "manifest.json").write_text(json.dumps({
        "script": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "libraries": {name: hashlib.sha256((dylibs / name).read_bytes()).hexdigest() for name in sorted(names)}
    }), encoding="utf-8")
    subprocess.run([sys.executable, "-c", """
import av
assert av.ffmpeg_version_info == '8.1.4'
assert not {'libx264', 'libx265'} & av.codecs_available
assert {'h264', 'hevc', 'libdav1d', 'vp9', 'aac', 'opus'} <= av.codecs_available
"""], cwd=stage, check=True)
    if OUT.exists():
        OUT.rename(work / "previous")
    try:
        stage.rename(OUT)
    except BaseException:
        if (work / "previous").exists():
            (work / "previous").rename(OUT)
        raise


if __name__ == "__main__":
    if sys.platform != "darwin":
        raise SystemExit("The native QQ mod is available only on macOS.")
    OUT.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix=".qq-build-", dir=OUT.parent) as scratch:
        root = Path(scratch)
        stage_python(root, compile_libraries(root))
    print("Verified decoder libraries in", OUT)
