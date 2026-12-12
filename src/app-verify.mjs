import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const GOOGLE_SIGNATURE_REQUIREMENT =
  'identifier "com.google.antigravity" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"';

export function resolveAntigravityApp(customPath, home = os.homedir()) {
  if (customPath) return path.resolve(customPath);
  const userApp = path.join(home, 'Applications', 'Antigravity.app');
  if (fs.existsSync(userApp)) return userApp;
  return '/Applications/Antigravity.app';
}

export function readAppVersionInfo(appPath) {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) return null;
  const readKey = (key) => {
    try {
      return execFileSync('/usr/bin/defaults', ['read', plistPath, key], {
        encoding: 'utf8',
        timeout: 5000,
      }).trim();
    } catch {
      return null;
    }
  };
  const shortVersion = readKey('CFBundleShortVersionString');
  const buildVersion = readKey('CFBundleVersion');
  if (!shortVersion && !buildVersion) return null;
  return { shortVersion, buildVersion };
}

export function readAppVersion(appPath) {
  return readAppVersionInfo(appPath)?.shortVersion || null;
}

export function verifyOfficialGoogleApp(appPath, run = execFileSync) {
  if (!fs.existsSync(appPath)) {
    throw new Error(`未找到 Antigravity 应用：${appPath}`);
  }
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 };
  try {
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${GOOGLE_SIGNATURE_REQUIREMENT}`, appPath], opts);
  } catch (err) {
    if (err.code === 'ETIMEDOUT') {
      throw new Error(`codesign 校验超时（>30s）：${appPath}`);
    }
    const detail = String(err.stderr || err.message || '').trim().split('\n')[0];
    throw new Error(`应用未通过 Google 官方代码签名校验（${detail || 'codesign failed'}）：${appPath}`);
  }
  try {
    run('/usr/sbin/spctl', ['--assess', '--type', 'execute', appPath], opts);
  } catch (err) {
    if (err.code === 'ETIMEDOUT') {
      throw new Error(`macOS Gatekeeper (spctl) 校验超时（>30s）：${appPath}`);
    }
    const detail = String(err.stderr || err.message || '').trim().split('\n')[0];
    throw new Error(`应用未通过 macOS 安全评估（${detail || 'spctl failed'}）：${appPath}`);
  }
}

function hasFlagToken(cmdRest, flag) {
  return /(?:^|\s)/.test(cmdRest) && new RegExp(`(?:^|\\s)${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\s|=)`).test(cmdRest);
}

export function listRunningAntigravityProcesses(appPath = resolveAntigravityApp()) {
  const mainExec = path.join(appPath, 'Contents', 'MacOS', 'Antigravity');
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let psOut = '';
  try {
    psOut = execFileSync('/bin/ps', ['-axo', 'uid=,pid=,command='], {
      encoding: 'utf8',
      timeout: 5000,
    });
  } catch {
    return [];
  }
  const results = [];
  for (const rawLine of psOut.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(rawLine);
    if (!m) continue;
    const uid = Number.parseInt(m[1], 10);
    const pid = Number.parseInt(m[2], 10);
    const cmd = m[3].trim();
    if (myUid !== null && uid !== myUid) continue;
    if (cmd === mainExec || cmd.startsWith(`${mainExec} `)) {
      const rest = cmd.slice(mainExec.length);
      results.push({
        pid,
        command: cmd,
        hasDebugPipe: hasFlagToken(rest, '--remote-debugging-pipe'),
        hasCustomUserDataDir: hasFlagToken(rest, '--user-data-dir'),
      });
    }
  }
  return results;
}

// 仅按分块扫描定位内嵌 ZIP 的 EOCD 并解析中央目录条目名，避免整文件读入与子串误报
function listEmbeddedWebBundleZipEntries(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  const CHUNK_SIZE = 4 * 1024 * 1024;
  const OVERLAP = 22;
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const lfhSig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

  try {
    const buf = Buffer.alloc(CHUNK_SIZE + OVERLAP);
    for (let offset = 0; offset < stat.size; offset += CHUNK_SIZE) {
      const readLen = Math.min(CHUNK_SIZE + OVERLAP, stat.size - offset);
      fs.readSync(fd, buf, 0, readLen, offset);
      const slice = buf.subarray(0, readLen);
      let searchFrom = 0;
      while (searchFrom < readLen) {
        const relIdx = slice.indexOf(eocdSig, searchFrom);
        if (relIdx === -1) break;
        searchFrom = relIdx + 4;
        const eocdPos = offset + relIdx;
        if (eocdPos + 22 > stat.size) continue;

        const eocd = Buffer.alloc(22);
        fs.readSync(fd, eocd, 0, 22, eocdPos);
        const cdSize = eocd.readUInt32LE(12);
        const cdOff = eocd.readUInt32LE(16);
        if (cdSize === 0 || cdSize > 16 * 1024 * 1024) continue;
        const cdPos = eocdPos - cdSize;
        const zipStart = cdPos - cdOff;
        if (cdPos < 0 || zipStart < 0) continue;

        const sigCheck = Buffer.alloc(4);
        fs.readSync(fd, sigCheck, 0, 4, cdPos);
        if (!sigCheck.equals(cdSig)) continue;
        fs.readSync(fd, sigCheck, 0, 4, zipStart);
        if (!sigCheck.equals(lfhSig)) continue;

        // 解析该 ZIP 的全部中央目录文件名
        const cdBuf = Buffer.alloc(cdSize);
        fs.readSync(fd, cdBuf, 0, cdSize, cdPos);
        const names = [];
        let p = 0;
        let valid = true;
        while (p + 46 <= cdSize) {
          if (!cdBuf.subarray(p, p + 4).equals(cdSig)) {
            valid = false;
            break;
          }
          const nameLen = cdBuf.readUInt16LE(p + 28);
          const extraLen = cdBuf.readUInt16LE(p + 30);
          const commentLen = cdBuf.readUInt16LE(p + 32);
          const entryEnd = p + 46 + nameLen + extraLen + commentLen;
          if (entryEnd > cdSize) {
            valid = false;
            break;
          }
          names.push(cdBuf.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
          p = entryEnd;
        }
        if (valid && names.includes('workers/pdfjs_loader.mjs')) {
          return names;
        }
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectBundledPdfSupport(appPath = resolveAntigravityApp()) {
  const lsBin = path.join(appPath, 'Contents', 'Resources', 'bin', 'language_server');
  if (!fs.existsSync(lsBin)) {
    return { ok: false, reason: 'language_server_missing', lsBin };
  }
  let stat;
  try {
    stat = fs.statSync(lsBin);
  } catch {
    return { ok: false, reason: 'language_server_unreadable', lsBin };
  }
  const entries = listEmbeddedWebBundleZipEntries(lsBin);
  if (!entries) {
    return {
      ok: false,
      reason: 'web_bundle_zip_not_found',
      appVersion: readAppVersion(appPath),
      lsSize: stat.size,
      lsMtimeMs: stat.mtimeMs,
    };
  }
  const entrySet = new Set(entries);
  const hasPdfjsLoader = entrySet.has('workers/pdfjs_loader.mjs');
  const hasPdfWorker = entrySet.has('workers/pdf.worker.mjs');
  const hasPdfMin = entrySet.has('workers/pdf.min.mjs');
  const hasBundledCmaps = entries.some((n) => n.endsWith('.bcmap'));
  const hasBundledStdFonts = entries.some((n) => n.startsWith('standard_fonts/') && (n.endsWith('.pfb') || n.endsWith('.ttf')));
  return {
    ok: hasPdfjsLoader && hasPdfWorker && hasPdfMin,
    appVersion: readAppVersion(appPath),
    lsSize: stat.size,
    lsMtimeMs: stat.mtimeMs,
    hasPdfjsLoader,
    hasPdfWorker,
    hasPdfMin,
    hasBundledCmaps,
    hasBundledStdFonts,
    needsCjkFix: !hasBundledCmaps,
  };
}
