/**
 * Packages the built extension into a `.vsix` using the locally pinned
 * `@vscode/vsce` (the same tool the release workflow publishes with).
 *
 * Produces `signature-refactor-<version>.vsix` in the repository root, or at
 * the path passed after `--out`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const outIndex = process.argv.indexOf('--out');
const outFile =
  outIndex > 0 && process.argv[outIndex + 1]
    ? resolve(process.cwd(), process.argv[outIndex + 1])
    : resolve(root, `${manifest.name}-${manifest.version}.vsix`);

const requiredBuildOutputs = ['dist/extension.js', 'media/panel.js'];
const missing = requiredBuildOutputs.filter((file) => !existsSync(resolve(root, file)));
if (missing.length > 0) {
  console.error(`缺少构建产物（先运行 npm run build）：${missing.join(', ')}`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const vsceManifestPath = require.resolve('@vscode/vsce/package.json');
const vscePackage = JSON.parse(readFileSync(vsceManifestPath, 'utf8'));
const vsceBin =
  typeof vscePackage.bin === 'string' ? vscePackage.bin : vscePackage.bin?.vsce;
const vsceCli = resolve(dirname(vsceManifestPath), vsceBin || 'vsce');

mkdirSync(dirname(outFile), { recursive: true });

const result = spawnSync(
  process.execPath,
  [vsceCli, 'package', '--no-dependencies', '--out', outFile],
  { cwd: root, stdio: 'inherit' },
);

if (result.error) {
  console.error(`无法运行 @vscode/vsce：${result.error.message}`);
  process.exit(1);
}
if (result.status === null) {
  console.error(`@vscode/vsce 被信号终止：${result.signal}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status);
}
