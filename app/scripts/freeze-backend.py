"""Build the self-contained backend using the locked backend environment.

Run `uv sync --frozen` and `uv pip install pyinstaller==6.20.0` in backend first.
No user data or source tree is copied to the installed resource directory.
"""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import shutil
import sys

from release_notices import python_notices

app = Path(__file__).resolve().parents[1]
backend = app / 'backend'
python = backend / '.venv' / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
sys.path.insert(0, str(backend))
from app.services.voice_catalog import release_files  # noqa: E402

voice_assets = [
    item for path in release_files()
    for item in ("--add-data", str(path) + os.pathsep + "resources/voices")
]
onnx_options = (
    ['--additional-hooks-dir', str(app / 'scripts/hooks/darwin')]
    if sys.platform == 'darwin' else ['--collect-all', 'onnxruntime']
)
# PyAV remains available in the development environment for tests and FLAC
# encoding. Only the native QQ mod needs the private decoder at runtime.
environment = os.environ.copy()
media = app / 'target/qq-media'
media_options = ['--exclude-module', 'av']
if sys.platform == 'darwin':
    script = app / 'scripts/prepare-qq-media.py'
    if not (media / 'manifest.json').is_file():
        raise SystemExit('Run scripts/prepare-qq-media.py before freezing the macOS backend')
    manifest = json.loads((media / 'manifest.json').read_bytes())
    if manifest['script'] != hashlib.sha256(script.read_bytes()).hexdigest():
        raise SystemExit('Rebuild the QQ media libraries after changing their build recipe')
    for filename, digest in manifest['libraries'].items():
        if digest != hashlib.sha256((media / 'av/.dylibs' / filename).read_bytes()).hexdigest():
            raise SystemExit('Staged FFmpeg library changed: ' + filename)
    environment['PYTHONPATH'] = str(media)
    media_options = ['--paths', str(media), '--collect-all', 'av']
    subprocess.run([str(python), '-c', 'import av; assert av.ffmpeg_version_info == "8.1.4"'],
                   cwd=backend, env=environment, check=True)
subprocess.run([str(python), '-c', 'import sherpa_onnx, onnxruntime, sqlite_vec, tokenizers'], check=True)
subprocess.run([str(python), '-m', 'PyInstaller', '--noconfirm', '--clean',
    '--distpath', str(app / 'resources'), '--workpath', str(app / 'target/freeze'),
    '--specpath', str(app / 'target'), '--name', 'momo-backend', '--onedir',
    '--add-data', str(backend / 'resources/asr/licenses/python-pinyin-LICENSE') + os.pathsep + 'licenses',
    '--add-data', str(backend / 'resources/soul.md') + os.pathsep + 'resources',
    *voice_assets,
    '--runtime-hook', str(app / 'scripts/hooks/windows-onnxruntime.py'),
    '--collect-all', 'sherpa_onnx', *onnx_options,
    '--collect-all', 'sqlite_vec', '--collect-all', 'tokenizers', *media_options, '--hidden-import', 'PIL.Image',
    '--exclude-module', 'uvicorn', '--collect-submodules', 'app',
    str(backend / 'desktop.py')], cwd=backend, env=environment, check=True)
candidate = app / 'resources/momo-backend'
if any('x264' in p.name.lower() or 'x265' in p.name.lower() for p in candidate.rglob('*')):
    raise SystemExit('The staged decoder contains unexpected third-party encoders')
python_notices(candidate / 'licenses', media=sys.platform == 'darwin')
if sys.platform == 'darwin':
    shutil.copytree(media / 'notices', candidate / 'licenses/FFmpeg')
    libraries = {p.name for p in candidate.rglob('libav*.dylib')}
    if not {name for name in manifest['libraries'] if name.startswith('libav')} <= libraries:
        raise SystemExit('Missing staged FFmpeg decoder')
dest = app / 'resources/backend'
if dest.exists():
    shutil.rmtree(dest)
(app / 'resources/momo-backend').rename(dest)
if os.name == 'nt':
    subprocess.run([str(python), str(app / 'scripts/prepare-windows.py'), *sys.argv[1:]], check=True)
    subprocess.run([str(python), str(app / 'scripts/audit-windows.py'), str(app / 'resources')], check=True)
print(f'Frozen backend: {dest}')
