"""Assemble the locked, self-contained platform plugin host. No user profiles."""
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def stage_core_host(package, host):
    host.mkdir()
    (host / 'src').mkdir()
    shutil.copy2(package / 'src/index.mjs', host / 'src/index.mjs')
    # The process starts at index.mjs. Its own implementation ships as a unit.
    # Individual QQ and Minecraft implementations are loaded from verified mods.
    shutil.copytree(package / 'src/core', host / 'src/core')
    shutil.copytree(package / 'resources/native-control', host / 'resources/native-control')


def stage_harness(dist, target):
    if not (dist / 'cli.mjs').is_file():
        raise ValueError('Conversation runtime build is missing cli.mjs')
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(dist, target)


def prepare_host(package, destination, npm):
    subprocess.run([npm, 'ci', '--ignore-scripts'], cwd=package, check=True)
    # Build separately so a failed dependency or notice check never replaces
    # the previous working host with a partly assembled directory.
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix='.plugin-build-') as temporary:
        staging = Path(temporary) / 'plugin-host'
        stage_core_host(package, staging)
        subprocess.run([npm, 'run', 'bundle:mcp', '--', str(staging)], cwd=package, check=True)
        if destination.exists():
            shutil.rmtree(destination)
        staging.rename(destination)


def main():
    resources = ROOT / 'resources'
    resources.mkdir(exist_ok=True)
    # The desktop worker entrypoints run in their owning Electron utility
    # processes. Node and npm are only needed on the build machine.
    npm = shutil.which('npm.cmd' if sys.platform == 'win32' else 'npm') or 'npm'
    harness = ROOT / 'harness'
    subprocess.run([npm, 'ci', '--ignore-scripts'], cwd=harness, check=True)
    subprocess.run([npm, 'run', 'build'], cwd=harness, check=True)
    stage_harness(harness / 'dist', resources / 'harness')
    host = resources / 'plugin-host'
    prepare_host(ROOT / 'plugin-host', host, npm)
    helpers = resources / 'helpers'
    helpers.mkdir(exist_ok=True)
    if sys.platform != 'darwin':
        print('Prepared Pi and plugin host for Electron')
        return
    arch = platform.machine().lower()
    if arch not in ('arm64', 'x86_64'):
        raise SystemExit('Unsupported macOS architecture')
    sdk = subprocess.check_output(['xcrun', '--show-sdk-path'], text=True).strip()
    subprocess.run([
        'swiftc', '-sdk', sdk, '-target', f'{arch}-apple-macos14.0',
        str(host / 'resources/native-control/control.swift'), '-o', str(helpers / 'momo-native-control'),
    ], check=True)
    print('Prepared Pi, plugin host and native helper for Electron')


if __name__ == '__main__': main()
