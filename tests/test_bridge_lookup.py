"""Run with python3 tests/test_bridge_lookup.py [patched agent-messaging/SKILL.md]."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

source = (Path(__file__).resolve().parents[1] / 'src/server/routes/worker-install.ts').read_text()
skill = Path(sys.argv.pop()).read_text() if len(sys.argv) == 2 else None
new = '/Applications/Bridge.app/Contents/MacOS/bridge'
old = '/Applications/Yueh Helper.app/Contents/MacOS/yueh-helper'


class Lookup(unittest.TestCase):
    def check_install(self, installed, expected, override=''):
        with tempfile.TemporaryDirectory(dir=os.getcwd()) as root:
            for name in installed:
                binary = Path(root + name)
                binary.parent.mkdir(parents=True, exist_ok=True)
                binary.touch(mode=0o755)
            env = dict(HOME=root, PATH=root, YUEH_HELPER_BIN=root + override if override else '')
            want = root + expected if expected else ''

            def fixture(text, pattern):
                code = re.search(pattern, text, re.M | re.S).group()
                return re.sub(r'/(Applications|usr/local|opt/homebrew)/', lambda m: root + m.group(), code)

            js = fixture(source, r'^function helperCliBin\(env\).*?^}')
            script = """
const fs = require('fs'), path = require('path'), os = require('os');
const hasBin = () => false;
""" + js + "\nconsole.log(JSON.stringify(helperCliBin(process.env)));"
            result = subprocess.check_output([shutil.which('node'), '-e', script], env=env)
            self.assertEqual(json.loads(result), want, 'JavaScript worker')

            py = fixture(source, r'^def helper_cli_bin\(env\):.*?(?=^def )')
            script = 'import os, shutil\n' + py + '\nprint(helper_cli_bin(os.environ))'
            result = subprocess.check_output([sys.executable, '-c', script], env=env, text=True)
            self.assertEqual(result.rstrip(), want, 'Python worker')

            if skill is not None:
                shell = fixture(skill, r'^helper_bin\(\).*?^helper=\$\(helper_bin\)')
                result = subprocess.check_output(['/bin/sh', '-c', shell + '\nprintf %s "$helper"'],
                                                 env=env, text=True)
                self.assertEqual(result, want, 'messaging guide')

    def test_bridge(self):
        self.check_install([new], new)

    def test_legacy(self):
        self.check_install([old], old)

    def test_both(self):
        self.check_install([old, new], new)

    def test_neither(self):
        self.check_install([], '')

    def test_override(self):
        self.check_install([new, old, '/custom'], '/custom', '/custom')


if __name__ == '__main__':
    unittest.main(verbosity=2)
