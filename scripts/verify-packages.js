const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const { version } = require(path.join(root, 'package.json'));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(`失敗しました (exit ${result.status}): ${command} ${args.join(' ')}`);
  }
}

const python = ['python3', 'python'].find(name => spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0);
if (!python) throw new Error('python が見つかりません');

if ([16, 48, 128].some(size => !fs.existsSync(path.join(root, 'icons', `icon-${size}.png`)))) {
  run(process.execPath, ['scripts/generate-icons.js']);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vuora-verify-packages-'));
try {
  const env = { ...process.env, EXPECTED_VERSION: version };
  for (const name of ['EXPECTED_SHA256', 'EXPECTED_AMO_METADATA_SHA256', 'GITHUB_OUTPUT']) delete env[name];

  const chrome = path.join(work, 'chrome');
  run(process.execPath, ['scripts/copy-package-files.js', 'chrome', chrome]);
  const zip = path.join(work, 'chrome.zip');
  run(python, ['-m', 'zipfile', '-c', zip, ...fs.readdirSync(chrome)], { cwd: chrome });
  run(python, ['scripts/verify-release-artifact.py', 'chrome', zip], { env });

  const firefox = path.join(work, 'firefox');
  run(process.execPath, ['scripts/copy-package-files.js', 'firefox', firefox]);
  run(process.execPath, ['scripts/strip-firefox-background.js', path.join(firefox, 'src/background/background.js')]);
  run(python, ['scripts/verify-release-artifact.py', 'firefox', firefox], { env });
  console.log('配布物の検証に成功しました');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
