"""Exercise the installed sidecar without importing developer backend modules."""
import argparse
import json
import os
from pathlib import Path
import socket
import re
import sys
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('resources', type=Path)
parser.add_argument('--require-offline', action='store_true')
args = parser.parse_args()
if args.require_offline:
    try:
        with socket.create_connection(('1.1.1.1', 443), timeout=2):
            raise AssertionError('External network remains available')
    except PermissionError:
        print('PASS operating system denies external networking')
root = args.resources.resolve()
assert (root / 'backend/_internal/resources/soul.md').read_text(encoding='utf-8').strip(), 'Bundled fixed soul is missing'
assert not (root / 'models/live2d').exists(), 'Retired renderer included in installation'
print('PASS bundled fixed soul and model resources')
assert (root / "node" / ("node.exe" if sys.platform == "win32" else "bin/node")).is_file(), "Missing Node runtime"
assert (root / "node/LICENSE").is_file(), "Missing Node license"
subprocess.run(["cargo", "build", "--locked", "-p", "momo-runtime", "--example", "bridge"],
               cwd=Path(__file__).resolve().parents[1], check=True)
with tempfile.TemporaryDirectory(prefix="momo frozen 中文 ") as data:
    driver = Path(__file__).resolve().with_name("frozen-core.mjs")
    process = subprocess.Popen(["node", "--experimental-transform-types", str(driver), str(root), data],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd=data)
    try:
        report = json.loads(process.stdout.readline())
        assert report["verified"] and type(report["pid"]) is int
        if os.name == 'nt':
            powershell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
            query = ("[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); "
                f"(Get-Process -Id {report['pid']}).Modules | "
                "Where-Object { $_.ModuleName -match '^(vcruntime[0-9]|msvcp[0-9]|onnxruntime[.]dll$|python[0-9])' } | "
                "ForEach-Object { $s=Get-AuthenticodeSignature $_.FileName; "
                "[pscustomobject]@{name=$_.ModuleName;path=$_.FileName;version=$_.FileVersionInfo.FileVersion;"
                "signature=[string]$s.Status;signer=[string]$s.SignerCertificate.Subject} } | ConvertTo-Json -Compress")
            modules = json.loads(subprocess.check_output([str(powershell), '-NoProfile', '-Command', query]))
            if isinstance(modules, dict):
                modules = [modules]
            assert any(module['name'].lower() == 'onnxruntime.dll' for module in modules)
            subprocess.run([sys.executable, str(Path(__file__).with_name('audit-windows.py')), str(root)], check=True)
            manifest = json.loads((root / 'backend/licenses/windows-runtime-provenance.json').read_text(encoding='utf-8'))
            canonical = {record['name'].lower() for record in manifest['files']}
            minimum = tuple(map(int, manifest['version'].split('.')))
            system32 = (Path(os.environ['SystemRoot']) / 'System32').resolve()
            for module in modules:
                file = Path(module['path']).resolve()
                if file.is_relative_to(root / 'backend'):
                    continue
                # Windows may preload a compatible signed system CRT before
                # the application starts. The packaged fallback must still
                # pass exact hash and imported-symbol closure checks above.
                assert module['name'].lower() in canonical and file.parent == system32, module
                assert module['signature'] == 'Valid' and 'o=microsoft corporation' in module['signer'].lower(), module
                version = re.search(r'\d+\.\d+\.\d+(?:\.\d+)?', module['version'])
                assert version and tuple(map(int, version.group().split('.'))) >= minimum, module
            print('Observed native module provenance: ' + json.dumps(modules))
            print('PASS packaged Python/ORT and canonical CRT closure; compatible system CRT observations retained')
        process.stdin.close()
        assert process.wait(timeout=18) == 0
        print('PASS frozen startup, resources, SQLite, Unicode directory, and owned shutdown')
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
