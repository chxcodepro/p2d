import * as fs from 'fs';
import * as path from 'path';

// Do not import Chromium caches, transient tokens or links pointing outside the old profile.
export function migrateProfile(data: string, legacy: string[]): void {
  const done = path.join(data, '.profile-v1');
  if (fs.existsSync(done)) return;
  const copy = (from: string, to: string) => {
    if (!fs.existsSync(from)) return;
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) return;
    if (fs.existsSync(to) && fs.lstatSync(to).isSymbolicLink()) throw new Error('数据路径包含链接：' + to);
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) copy(path.join(from, name), path.join(to, name));
    } else if (stat.isFile() && !fs.existsSync(to)) {
      const tmp = to + '.migrating-' + process.pid;
      try {
        fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
        if (!fs.readFileSync(tmp).equals(fs.readFileSync(from))) throw new Error('迁移校验失败：' + from);
        fs.renameSync(tmp, to);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
  };
  for (const root of legacy) {
    if (!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) continue;
    const browser = path.join(data, 'browser');
    if (fs.existsSync(browser) && fs.lstatSync(browser).isSymbolicLink()) throw new Error('浏览器数据目录不能是链接');
    fs.mkdirSync(browser, { recursive: true });
    copy(path.join(root, 'Local State'), path.join(browser, 'Local State'));
    for (const name of ['agent', 'appearance.json', 'settings.json', 'lan.json', 'adbkey', 'adbkey.pub']) {
      copy(path.join(root, name), path.join(data, name));
    }
  }
  fs.writeFileSync(done, '1\n');
}
