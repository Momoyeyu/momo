"""Build the self-contained backend using the locked backend environment.

Run `uv sync --frozen` and `uv pip install pyinstaller==6.20.0` in backend first.
No user data or source tree is copied to the installed resource directory.
"""
from pathlib import Path
import os
import subprocess
import shutil
import sys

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
subprocess.run([str(python), '-c', 'import av, sherpa_onnx, onnxruntime, sqlite_vec, tokenizers'], check=True)
subprocess.run([str(python), '-m', 'PyInstaller', '--noconfirm', '--clean',
    '--distpath', str(app / 'resources'), '--workpath', str(app / 'target/freeze'),
    '--specpath', str(app / 'target'), '--name', 'momo-backend', '--onedir',
    '--add-data', str(backend / 'resources/asr/licenses/python-pinyin-LICENSE') + os.pathsep + 'licenses',
    '--add-data', str(backend / 'resources/soul.md') + os.pathsep + 'resources',
    *voice_assets,
    '--runtime-hook', str(app / 'scripts/hooks/windows-onnxruntime.py'),
    '--collect-all', 'sherpa_onnx', *onnx_options,
    '--collect-all', 'sqlite_vec', '--collect-all', 'tokenizers', '--collect-all', 'av', '--hidden-import', 'PIL.Image',
    '--exclude-module', 'uvicorn', '--collect-submodules', 'app',
    str(backend / 'desktop.py')], cwd=backend, check=True)
dest = app / 'resources/backend'
if dest.exists():
    shutil.rmtree(dest)
(app / 'resources/momo-backend').rename(dest)
if os.name == 'nt':
    subprocess.run([str(python), str(app / 'scripts/prepare-windows.py'), *sys.argv[1:]], check=True)
    subprocess.run([str(python), str(app / 'scripts/audit-windows.py'), str(app / 'resources')], check=True)
print(f'Frozen backend: {dest}')
