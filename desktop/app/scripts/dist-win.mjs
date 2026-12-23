// electron-builder produces the unpacked Electron tree. Inno Setup tracks individual
// installed files, so upgrades and uninstall leave adjacent user profiles untouched.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const cli = require.resolve('electron-builder/cli.js');
const { version } = require('../package.json');
if (process.platform !== 'win32') throw new Error('请在 Windows 上打包');
const iscc = [
  process.env.ISCC_PATH,
  ...['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'].flatMap((key) =>
    [7, 6].map((v) => join(process.env[key] || '', key === 'LOCALAPPDATA' ? 'Programs' : '', 'Inno Setup ' + v, 'ISCC.exe'))),
  spawnSync('where.exe', ['ISCC.exe'], { encoding: 'utf8', windowsHide: true }).stdout?.split(/\r?\n/)[0],
].find((file) => file && existsSync(file));
if (!iscc) throw new Error('找不到 Inno Setup 编译器，请将 ISCC_PATH 指向 ISCC.exe');
const run = (program, args) => {
  const p = spawnSync(program, args, { stdio: 'inherit', windowsHide: true });
  if (p.error || p.status !== 0) throw p.error ?? new Error(program + ' failed: ' + p.status);
};
const extra = process.argv.slice(2);
const stage = resolve('release/setup-stage');
for (const arch of extra.includes('--x64-only') ? ['x64'] : ['x64', 'ia32']) {
  const name = 'P2D-' + (process.env.GITHUB_ACTIONS ? version + '-' : '') + 'win-' + arch + '-setup';
  const args = extra.filter((a) => a !== '--x64-only');
  run(process.execPath, [cli, '--win', 'dir', '--' + arch, ...args, '-c.directories.output=' + stage]);
  const dir = join(stage, arch === 'x64' ? 'win-unpacked' : 'win-ia32-unpacked');
  for (const file of ['P2D.exe', 'resources/app.asar', 'resources/core/p2d-core.exe', 'resources/core/vendor/app/p2d.apk']) {
    if (!existsSync(join(dir, file))) throw new Error('安装包缺少 ' + file);
  }
  if (existsSync(join(dir, 'data')) || existsSync(join(dir, 'resources/portable.flag'))) throw new Error('安装包目录含用户数据或便携标记');
  const output = join(stage, name + '.exe');
  rmSync(output, { force: true });
  run(iscc, ['/Q', '/DBuildArch=' + arch, '/DBuildVersion=' + version, '/DSourceDir=' + dir,
    '/DOutDir=' + stage, '/DOutName=' + name, 'installer/windows.iss']);
  renameSync(output, resolve('release', name + '.exe'));
  console.log(name + '.exe');
}
