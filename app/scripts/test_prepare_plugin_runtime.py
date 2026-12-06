import importlib.util
import json
import subprocess
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('prepare', Path(__file__).with_name('prepare-plugin-runtime.py'))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class CoreResources(unittest.TestCase):
    def test_only_core_host_is_staged(self):
        package = prepare.ROOT / 'plugin-host'
        # Put the isolated pack below the already installed dependency root so
        # Node resolves the SDK normally while local imports use staged files.
        with tempfile.TemporaryDirectory(dir=package) as temp:
            host = Path(temp) / 'host'
            prepare.stage_core_host(package, host)
            self.assertTrue((host / 'resources/native-control/control.swift').is_file())
            self.assertFalse(any('minecraft' in p.name or 'qq-' in p.name for p in host.rglob('*')))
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
