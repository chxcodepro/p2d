// Zip the unpacked Electron tree, never a self-extracting installer. Do not include runtime data.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';

const cli = createRequire(import.meta.url).resolve('electron-builder/cli.js');
const run = (exe, args, env = process.env) => {
  const p = spawnSync(exe, args, { env, stdio: 'inherit', windowsHide: true });
  if (p.error || p.status !== 0) throw p.error ?? new Error(exe + ' failed: ' + p.status);
};
if (process.platform !== 'win32') throw new Error('请在 Windows 上打包');
for (const arch of ['x64', 'ia32']) {
  const stage = resolve('release', 'stage-' + arch);
  const args = [cli, '--win', 'dir', '--' + arch, '--publish', 'never', '-c.directories.output=' + stage];
  if (process.env.P2D_ELECTRON_DIST) args.push('-c.electronDist=' + process.env.P2D_ELECTRON_DIST);
  run(process.execPath, args);
  const dir = join(stage, arch === 'x64' ? 'win-unpacked' : 'win-ia32-unpacked');
  const resources = join(dir, 'resources');
  for (const file of ['P2D.exe', 'resources/app.asar', 'resources/core/p2d-core.exe', 'resources/core/vendor/app/p2d.apk']) {
    if (!existsSync(join(dir, file))) throw new Error('便携包缺少 ' + file);
  }
  if (existsSync(join(dir, 'data'))) throw new Error('打包目录含用户数据，已停止');
  writeFileSync(join(resources, 'portable.flag'), 'P2D\n');
  const zip = resolve('release', 'P2D-win-' + arch + '-portable.zip');
  const tmp = join(stage, 'package.zip');
  rmSync(tmp, { force: true });
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($env:P2D_STAGE, $env:P2D_ZIP)
    $archive = [IO.Compression.ZipFile]::OpenRead($env:P2D_ZIP)
    try { if (!$archive.GetEntry('P2D.exe')) { throw 'invalid archive' } } finally { $archive.Dispose() }
  `], { ...process.env, P2D_STAGE: dir, P2D_ZIP: tmp });
  renameSync(tmp, zip);
  console.log(zip);
}
