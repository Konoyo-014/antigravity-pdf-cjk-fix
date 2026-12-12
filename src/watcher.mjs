import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  inspectBundledPdfSupport,
  readAppVersionInfo,
  resolveAntigravityApp,
} from './app-verify.mjs';
import { LOG_DIR, VERSION_CACHE, WATCHER_LOG } from './paths.mjs';

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function log(msg) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(WATCHER_LOG) && fs.statSync(WATCHER_LOG).size > MAX_LOG_BYTES) {
      fs.renameSync(WATCHER_LOG, `${WATCHER_LOG}.1`);
    }
    fs.appendFileSync(WATCHER_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {
    // 日志异常不阻断巡检
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function sendMacNotification(title, message) {
  try {
    execFileSync(
      '/usr/bin/osascript',
      [
        '-e', 'on run argv',
        '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
        '-e', 'end run',
        '--',
        String(title),
        String(message),
      ],
      { stdio: 'ignore', timeout: 5000 },
    );
  } catch {
    // 通知权限未开启时静默忽略
  }
}

export function runUpdateWatcher(customAppPath = null) {
  const appPath = resolveAntigravityApp(customAppPath);
  const verInfo = readAppVersionInfo(appPath);
  if (!verInfo?.shortVersion) {
    log(`Watcher skipped: Info.plist not found at ${appPath}`);
    return { changed: false, currentVersion: null };
  }

  const pdfStatus = inspectBundledPdfSupport(appPath);
  // 若 Squirrel.Mac 正在半途替换二进制导致 Web Bundle 暂不可读，拒绝覆盖缓存以便后续触发重试
  if (!pdfStatus.ok) {
    log(`Watcher deferred: app bundle appears mid-update (${pdfStatus.reason || 'incomplete'})`);
    return { changed: false, deferred: true, currentVersion: verInfo.shortVersion, pdfStatus };
  }

  const fingerprint = `${verInfo.shortVersion}|${verInfo.buildVersion || ''}|${pdfStatus.lsSize || 0}|${Math.trunc(pdfStatus.lsMtimeMs || 0)}`;

  let prev = null;
  if (fs.existsSync(VERSION_CACHE)) {
    try {
      prev = JSON.parse(fs.readFileSync(VERSION_CACHE, 'utf8'));
    } catch {
      prev = null;
    }
  }

  if (prev && prev.fingerprint === fingerprint) {
    return { changed: false, currentVersion: verInfo.shortVersion, fingerprint };
  }

  const previousVersion = prev?.version || null;
  log(
    `Detected Antigravity bundle change: ${previousVersion || 'initial'} -> ${verInfo.shortVersion} ` +
      `(pdfjsLoader=${pdfStatus.hasPdfjsLoader}, bundledCmaps=${pdfStatus.hasBundledCmaps})`,
  );

  writeJsonAtomic(VERSION_CACHE, {
    version: verInfo.shortVersion,
    buildVersion: verInfo.buildVersion,
    fingerprint,
    checkedAt: new Date().toISOString(),
    pdfStatus,
  });

  if (previousVersion) {
    // 不在后台静默拉取未验签第三方仓库；提示用户重启后通过 Antigravity Plus 打开并按需手动更新词库
    const body = pdfStatus.hasBundledCmaps
      ? `Antigravity 已更新至 ${verInfo.shortVersion}（官方已内置 CMap）。`
      : `Antigravity 已更新至 ${verInfo.shortVersion}；若应用重启后回到原版，请打开“Antigravity Plus”恢复 PDF 中文渲染与汉化（更新词库可运行 agy-plus --update-i18n）。`;
    sendMacNotification('Antigravity Plus', body);
  }

  return { changed: true, previousVersion, currentVersion: verInfo.shortVersion, fingerprint, pdfStatus };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  runUpdateWatcher();
}
