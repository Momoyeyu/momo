import importlib.util
import hashlib
import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('prepare', Path(__file__).with_name('prepare-plugin-runtime.py'))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class MacSdk(unittest.TestCase):
    def test_incompatible_sdk_retries_with_the_command_line_tools_alias(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            selected = str(root / "SDKs" / "newer.sdk")
            fallback = root / "SDKs" / "MacOSX.sdk"
            fallback.mkdir(parents=True)
            error = "this SDK is not supported by the compiler"
            failed = subprocess.CompletedProcess(["swiftc"], 1, stderr=error)
            with patch.object(prepare.subprocess, "check_output", side_effect=[selected, temp]), \
                 patch.object(prepare.subprocess, "run", return_value=failed) as run:
                prepare.build_native_control(Path("input.swift"), Path("output"), "arm64")
            first, second = run.call_args_list
            self.assertEqual(first.args[0][2], selected)
            self.assertEqual(first.args[0].count("ForegroundSelection.swift"), 1)
            self.assertEqual(first.args[0].count("PointerInput.swift"), 1)
            self.assertEqual(first.args[0].count("ActionReview.swift"), 1)
            self.assertEqual(first.args[0].count("TextSelection.swift"), 1)
            self.assertEqual(second.args[0][2], str(fallback))
            self.assertEqual(first.args[0][3:], second.args[0][3:])
            self.assertTrue(second.kwargs["check"])

    def test_source_errors_and_warnings_do_not_switch_the_sdk(self):
        for status in (0, 1):
            result = subprocess.CompletedProcess(["swiftc"], status, stderr="diagnostic")
            with self.subTest(status=status), patch.object(prepare.sys, "stderr") as stderr, \
                 patch.object(prepare.subprocess, "check_output", return_value="/SDKs/selected.sdk") as sdk, \
                 patch.object(prepare.subprocess, "run", return_value=result) as run:
                if status:
                    with self.assertRaises(subprocess.CalledProcessError):
                        prepare.build_native_control(Path("input.swift"), Path("output"), "arm64")
                else:
                    prepare.build_native_control(Path("input.swift"), Path("output"), "arm64")
                self.assertEqual(run.call_count, 1)
                sdk.assert_called_once_with(["xcrun", "--show-sdk-path"], text=True)
                stderr.write.assert_called_once_with("diagnostic")


class CoreResources(unittest.TestCase):
    def test_legacy_qq_preparation_uses_the_build_machine_and_only_publishes_qualified_resources(self):
        spec = importlib.util.spec_from_file_location('qq', Path(__file__).with_name('prepare-qq-bundle.py'))
        qq = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(qq)
        with tempfile.TemporaryDirectory() as temp:
            qq.ROOT = Path(temp).resolve()
            source, manifest = qq.ROOT / 'closure', qq.ROOT / 'manifest.json'
            source.mkdir()
            (source / 'worker.cjs').write_text('isolated')
            manifest.write_text('{}')
            args = ['--resources', str(source), '--manifest', str(manifest)]
            with self.assertRaisesRegex(SystemExit, 'manifest differs'):
                qq.main(args)
            qq.MANIFEST_SHA256 = hashlib.sha256(manifest.read_bytes()).hexdigest()
            with patch.object(qq.subprocess, 'run') as run:
                run.side_effect = subprocess.CalledProcessError(1, 'node')
                with self.assertRaises(subprocess.CalledProcessError):
                    qq.main(args)
                self.assertFalse((qq.ROOT / 'resources/qq').exists())
                run.side_effect = None
                qq.main(args)
                command = run.call_args.args[0]
                self.assertEqual(command[0], 'node')
                self.assertIn((qq.ROOT / 'plugin-host/src/qq-resources.mjs').as_uri(), command)
            self.assertEqual((qq.ROOT / 'resources/qq/resources/worker.cjs').read_text(), 'isolated')

    def test_preparing_javascript_keeps_runtime_binaries_separate(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            harness = root / "harness/dist"
            harness.mkdir(parents=True)
            (harness / "cli.mjs").write_text("export {}")
            prepare.stage_core_host(prepare.ROOT / "plugin-host", root / "plugin-host")
            with (patch.object(prepare, "ROOT", root), patch.object(prepare.sys, "platform", "linux"),
                  patch.object(prepare.subprocess, "run") as build):
                prepare.main()
                self.assertEqual(build.call_count, 4)
            self.assertTrue((root / "resources/plugin-host/src/core/endpoint.mjs").is_file())
            self.assertTrue((root / "resources/plugin-host/src/core/host-protocol.mjs").is_file())
            self.assertTrue((root / "resources/harness/cli.mjs").is_file())
            self.assertFalse((root / "resources/node").exists())

    def test_only_core_host_is_staged(self):
        package = prepare.ROOT / 'plugin-host'
        # Stage outside the checkout so undeclared dependencies cannot resolve
        # from the development node_modules tree.
        with tempfile.TemporaryDirectory() as temp:
            host = Path(temp) / 'host'
            prepare.stage_core_host(package, host)
            subprocess.run(
                ['node', str(package / 'scripts/bundle-mcp.mjs'), str(host)], cwd=package,
                check=True, timeout=30,
            )
            for name in ('main.swift', 'WindowControls.swift', 'DesktopInput.swift', 'PointerInput.swift', 'ActionReview.swift',
                         'WindowCapture.swift', 'ControlGuide.swift', 'WindowRequest.swift', 'ForegroundSelection.swift',
                         'TextSelection.swift'):
                self.assertTrue((host / 'resources/native-control' / name).is_file())
            self.assertFalse(any('minecraft' in p.name or 'qq-' in p.name for p in host.rglob('*')))
            self.assertFalse((host / 'node_modules').exists())
            im = package / 'node_modules/@momoyeyu/im-sdk'
            self.assertEqual((host / 'src/core/im-sdk.mjs').read_bytes(), (im / 'index.mjs').read_bytes())
            self.assertEqual((host / 'src/core/integrations.json').read_bytes(),
                             (package / 'src/core/integrations.json').read_bytes())
            for name in ('LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'licenses/legacy-MIT.txt'):
                self.assertEqual((host / 'licenses/im-sdk' / name).read_bytes(), (im / name).read_bytes())
            notices = (host / 'licenses/mcp.txt').read_text(encoding='utf-8')
            self.assertIn('@modelcontextprotocol/sdk@', notices)
            self.assertIn('zod@', notices)
            self.assertNotIn('express@', notices)
            greeting = {'id': 'package-probe', 'v': 1, 'method': 'hello',
                        'params': {'coreInstance': 'package-test', 'token': 'a' * 32}}
            result = subprocess.run(
                ['node', str(host / 'src/index.mjs')], cwd=host,
                input=json.dumps(greeting) + '\n', text=True, capture_output=True,
                check=True, timeout=15,
            )
            response = json.loads(result.stdout.splitlines()[0])
            self.assertTrue(response['ok'])
            self.assertEqual(response['id'], greeting['id'])
            self.assertEqual(response['result']['protocolVersion'], 1)

    def test_failed_sdk_bundle_keeps_the_previous_working_host(self):
        with tempfile.TemporaryDirectory() as temp:
            host = Path(temp) / 'host'
            host.mkdir()
            old = host / 'index.mjs'
            old.write_text('old')
            with patch.object(prepare.subprocess, 'run', side_effect=[None, subprocess.CalledProcessError(1, 'npm')]):
                with self.assertRaises(subprocess.CalledProcessError):
                    prepare.prepare_host(prepare.ROOT / 'plugin-host', host, 'npm')
            self.assertEqual(old.read_text(), 'old')
            self.assertEqual(list(Path(temp).iterdir()), [host])

    def test_staged_harness_loads_only_its_distribution_and_not_old_chunks(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            dist, target = root / 'dist', root / 'resources/harness'
            dist.mkdir()
            target.mkdir(parents=True)
            (target / 'obsolete.js').write_text('old')
            with self.assertRaisesRegex(ValueError, 'cli.mjs'):
                prepare.stage_harness(dist, target)
            self.assertTrue((target / 'obsolete.js').exists())
            (dist / 'cli.mjs').write_text('export {}')
            (dist / 'licenses').mkdir()
            (dist / 'licenses/pi').write_text('MIT')
            prepare.stage_harness(dist, target)
            self.assertEqual((target / 'cli.mjs').read_text(), 'export {}')
            self.assertEqual((target / 'licenses/pi').read_text(), 'MIT')
            self.assertFalse((target / 'obsolete.js').exists())
