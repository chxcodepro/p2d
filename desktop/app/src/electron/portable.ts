import { migrateProfile } from './profile';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { app, dialog } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

// Only a marked distribution opts in. Never migrate an installed user's profile onto a removable drive.
export const portable = process.platform === 'win32' && app.isPackaged &&
  fs.existsSync(path.join(process.resourcesPath, 'portable.flag'));

export const localData = process.platform === 'win32' && app.isPackaged;

function userSid(): string {
  const who = path.join(process.env.SystemRoot!, 'System32', 'whoami.exe');
  const sid = execFileSync(who, ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8' }).match(/S-1-\d+(?:-\d+)+/i)?.[0];
  if (!sid) throw new Error('无法识别当前 Windows 账户');
  return sid;
}

export function initLocalData(): boolean {
  const root = path.dirname(process.execPath);
  // Save only an explicitly selected fallback path, keyed by this installation.
  const reg = path.join(process.env.SystemRoot!, 'System32', 'reg.exe');
  const key = 'HKCU\\Software\\P2D\\DataPaths';
  const id = createHash('sha256').update(root.toLowerCase()).digest('hex');
  let data = path.join(root, 'data');
  try {
    const result = execFileSync(reg, ['query', key, '/v', id], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const value = result.match(/REG_SZ\s+(\S+)/)?.[1];
    const chosen = value && Buffer.from(value, 'base64').toString('utf8');
    if (chosen && path.isAbsolute(chosen)) data = chosen;
  } catch { /* The installation directory is the default. */ }
  try {
    const sid = portable ? '' : userSid();
    if (fs.existsSync(data) && fs.lstatSync(data).isSymbolicLink()) throw new Error('数据目录不能是链接');
    if (sid) data = path.join(data, sid);
    const fresh = !fs.existsSync(data);
    fs.mkdirSync(data, { recursive: true });
    if (fs.lstatSync(data).isSymbolicLink()) throw new Error('数据目录不能是链接');
    if (sid && (fresh || !fs.existsSync(path.join(data, '.profile-v1')))) {
      const acl = path.join(process.env.SystemRoot!, 'System32', 'icacls.exe');
      execFileSync(acl, [data, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], { windowsHide: true });
    }
    const folder = (name: string) => {
      const dir = path.join(data, name);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('数据目录不能是链接：' + dir);
      return dir;
    };
    const tmp = folder('temp');
    const probe = fs.mkdtempSync(path.join(data, '.write-'));
    fs.rmdirSync(probe);
    if (!portable) migrateProfile(data, ['p2d', 'PhoneToDesktop'].map((name) => path.join(app.getPath('appData'), name)));
    app.setPath('userData', data);
    app.setPath('sessionData', folder('browser'));
    app.setPath('crashDumps', folder('crashes'));
    app.setPath('temp', tmp);
    app.setAppLogsPath(folder('logs'));
    app.commandLine.appendSwitch('disk-cache-dir', folder('cache'));
    process.env.TEMP = process.env.TMP = tmp;
    process.env.P2D_DATA_DIR = data;
    process.env.ANDROID_USER_HOME = folder('android');
    process.env.P2D_SKILL_DIR = folder('skills-cache');
    process.env.P2D_UPLOAD_DIR = folder('downloads');
    app.setPath('downloads', process.env.P2D_UPLOAD_DIR);
  } catch (err) {
    // On Windows Electron's folder picker is only available after ready.
    app.whenReady().then(async () => {
      dialog.showErrorBox('无法使用 P2D 数据目录', data + '\n' + String(err));
      const picked = await dialog.showOpenDialog({ title: '选择 P2D 数据目录', properties: ['openDirectory', 'createDirectory'] });
      if (!picked.canceled && picked.filePaths[0]) {
        try {
          const value = Buffer.from(path.join(picked.filePaths[0], 'P2D-data')).toString('base64');
          execFileSync(reg, ['add', key, '/v', id, '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true });
          app.relaunch();
        } catch (e) { dialog.showErrorBox('无法保存数据目录', String(e)); }
      }
      app.exit(1);
    });
    return false;
  }
  return true;
}
