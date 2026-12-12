import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectCdpPipe } from './cdp-pipe.mjs';
import { attachAntigravityController } from './cdp-controller.mjs';
import { ASSETS_ROOT, verifyAssetsBundle } from './pdf-patch.mjs';
import { loadDomTranslatorInjection } from './i18n-loader.mjs';
import {
  DATA_DIR,
  LAUNCH_LOCK_FILE,
  LOG_DIR,
  LOG_FILE,
  STATE_FILE,
} from './paths.mjs';
import {
  listRunningAntigravityProcesses,
  readAppVersion,
  resolveAntigravityApp,
  verifyOfficialGoogleApp,
} from './app-verify.mjs';

export { LOG_DIR, LOG_FILE, STATE_FILE };
const MAX_LOG_BYTES = 5 * 1024 * 1024;

function rotateLogIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const st = fs.statSync(filePath);
    if (st.size > MAX_LOG_BYTES) {
      fs.renameSync(filePath, `${filePath}.1`);
    }
  } catch {
    // 轮转失败不阻断主流程
  }
}

export function appendLog(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    rotateLogIfNeeded(LOG_FILE);
    const stamped = `[${new Date().toISOString()}] ${line}\n`;
    fs.appendFileSync(LOG_FILE, stamped, 'utf8');
  } catch {
    // 日志目录异常时静默降级，避免崩溃正在运行的控制器
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeState(state) {
  try {
    writeJsonAtomic(STATE_FILE, state);
  } catch (err) {
    appendLog(`Warning: failed to write state file: ${err.message}`);
  }
}

function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function clearStateIfOwned(ownerPid) {
  try {
    const data = readState();
    if (data && data.launcherPid === ownerPid && fs.existsSync(STATE_FILE)) {
      fs.unlinkSync(STATE_FILE);
    }
  } catch {
    // 清理失败不影响退出
  }
}

// 启动阶段短时排他锁，防止双击或并发拉起产生双实例竞态
function acquireLaunchLock() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LAUNCH_LOCK_FILE, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
      fs.closeSync(fd);
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(LAUNCH_LOCK_FILE, 'utf8'));
          if (cur.pid === process.pid) fs.unlinkSync(LAUNCH_LOCK_FILE);
        } catch {
          // 忽略
        }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') return () => {};
      try {
        const existing = JSON.parse(fs.readFileSync(LAUNCH_LOCK_FILE, 'utf8'));
        const stale = !isPidAlive(existing.pid) || Date.now() - (existing.createdAt || 0) > 60000;
        if (stale) {
          fs.unlinkSync(LAUNCH_LOCK_FILE);
          continue;
        }
      } catch {
        try { fs.unlinkSync(LAUNCH_LOCK_FILE); } catch {}
        continue;
      }
      throw new Error('另一个 Antigravity Plus 启动流程正在进行中，请稍候。');
    }
  }
  return () => {};
}

function activateAntigravityApp(appPath, extraArgs = []) {
  try {
    const openArgs = ['-a', appPath];
    if (extraArgs.length > 0) {
      openArgs.push('--args', ...extraArgs);
    }
    execFileSync('/usr/bin/open', openArgs, { stdio: 'ignore', timeout: 5000 });
  } catch {
    // 激活失败时忽略
  }
}

// 通过 osascript on run argv 安全传参并前置弹窗，杜绝字符串拼接注入与弹窗被遮挡
function promptRestartGui(appVersion, reasonText) {
  const dialogText =
    `Antigravity ${appVersion || ''} ${reasonText}。` +
    '是否现在重启 Antigravity 以启用 PDF 中文渲染修复与中文界面？\n\n请先确认当前对话与编辑内容已保存。';
  try {
    const out = execFileSync(
      '/usr/bin/osascript',
      [
        '-e', 'on run argv',
        '-e', 'activate',
        '-e', 'button returned of (display dialog (item 1 of argv) with title "Antigravity Plus" buttons {"取消", "立即重启并启用"} default button "立即重启并启用")',
        '-e', 'end run',
        '--',
        dialogText,
      ],
      { encoding: 'utf8', timeout: 60000 },
    ).trim();
    return out === '立即重启并启用';
  } catch {
    return false;
  }
}

async function quitExistingAntigravityGracefully(appPath, timeoutMs = 15000) {
  let appleScriptTimedOut = false;
  try {
    execFileSync(
      '/usr/bin/osascript',
      [
        '-e', 'on run argv',
        '-e', 'tell application (POSIX file (item 1 of argv) as text) to quit',
        '-e', 'end run',
        '--',
        appPath,
      ],
      { stdio: 'ignore', timeout: 30000 },
    );
  } catch (err) {
    if (err.code === 'ETIMEDOUT') {
      appleScriptTimedOut = true;
    } else {
      // AppleScript 不可用或未授权时仅退回发送温和 SIGTERM
      for (const p of listRunningAntigravityProcesses(appPath)) {
        if (!p.hasCustomUserDataDir) {
          try { process.kill(p.pid, 'SIGTERM'); } catch {}
        }
      }
    }
  }
  if (appleScriptTimedOut) {
    throw new Error('等待 macOS 自动化授权或退出 Antigravity 超时，请手动退出后再启动 Antigravity Plus。');
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const active = listRunningAntigravityProcesses(appPath).filter((p) => !p.hasCustomUserDataDir);
    if (active.length === 0) return true;
    await sleep(300);
  }
  return false;
}

function resolveAllowedHttpOrigin(env, explicitOrigin) {
  if (explicitOrigin) return explicitOrigin;
  if (!env?.DEV_URL) return null;
  try {
    const u = new URL(env.DEV_URL);
    if (u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port) {
      return u.origin;
    }
  } catch {
    return null;
  }
  return null;
}

function signalReadyFile(readyFile, payload) {
  if (!readyFile) return;
  try {
    writeJsonAtomic(readyFile, payload);
  } catch {
    // 忽略
  }
}

export async function launchAntigravityEnhanced({
  appPath = resolveAntigravityApp(),
  extraArgs = [],
  env = process.env,
  enablePdfFix = true,
  enableI18n = true,
  i18nRepoPath = null,
  assetsRoot = ASSETS_ROOT,
  skipVerify = false,
  allowRestart = false,
  interactiveGui = false,
  allowedHttpOrigin = null,
  readyFile = null,
  startupTimeoutMs = 45000,
  onReady = null,
  onLog = null,
} = {}) {
  const log = (msg) => {
    appendLog(msg);
    if (onLog) onLog(msg);
  };

  const isIsolatedRun = extraArgs.some((a) => a === '--user-data-dir' || a.startsWith('--user-data-dir='));
  const releaseLock = isIsolatedRun ? () => {} : acquireLaunchLock();

  let i18nData = null;
  let appVersion = null;
  let child = null;

  try {
    if (enablePdfFix) {
      const assetCheck = verifyAssetsBundle(assetsRoot);
      if (!assetCheck.ok) {
        throw new Error(`PDF 离线资源不完整，缺失：${assetCheck.missing.join(', ')}`);
      }
    }

    if (enableI18n) {
      i18nData = loadDomTranslatorInjection(i18nRepoPath);
      if (!i18nData) {
        log('Warning: 未找到 Antigravity-Chinese-Localization，本次仅启用 PDF 中文修复');
      }
    }

    if (!skipVerify) {
      verifyOfficialGoogleApp(appPath);
    }

    appVersion = readAppVersion(appPath);
    const wantI18n = Boolean(i18nData);

    if (!isIsolatedRun) {
      const running = listRunningAntigravityProcesses(appPath).filter((p) => !p.hasCustomUserDataDir);
      if (running.length > 0) {
        const state = readState();
        const controllerAlive =
          Boolean(state) &&
          isPidAlive(state.launcherPid) &&
          running.some((p) => p.pid === state.appPid && p.hasDebugPipe);
        const capabilitiesMatch =
          controllerAlive &&
          (!enablePdfFix || state.enablePdfFix === true) &&
          (!wantI18n || state.enableI18n === true);

        if (capabilitiesMatch) {
          log('Antigravity 已在活跃增强模式下运行，直接前置窗口');
          activateAntigravityApp(appPath, extraArgs);
          signalReadyFile(readyFile, { ok: true, mode: 'already-enhanced', appVersion });
          return { mode: 'already-enhanced', appVersion };
        }

        const reasonText = controllerAlive
          ? '当前运行的功能模式与本次请求不一致'
          : running.some((p) => p.hasDebugPipe)
            ? '检测到残留的增强管道已断开（后台控制器未运行）'
            : '当前正在以原版模式运行（未挂载 PDF 中文修复与汉化通道）';

        const shouldRestart = allowRestart || (interactiveGui && promptRestartGui(appVersion, reasonText));
        if (!shouldRestart) {
          const msg = `${reasonText}。请先保存工作并退出 Antigravity，再重新打开 Antigravity Plus（或使用 agy-plus --restart）。`;
          log(msg);
          throw new Error(msg);
        }
        log('正在请求当前 Antigravity 实例优雅退出...');
        const stopped = await quitExistingAntigravityGracefully(appPath);
        if (!stopped) {
          throw new Error('等待 Antigravity 退出超时，请手动退出后再启动 Antigravity Plus。');
        }
      }
    }

    const execBin = path.join(appPath, 'Contents', 'MacOS', 'Antigravity');
    log(`Launching ${execBin} (v${appVersion || 'unknown'}, pdfFix=${enablePdfFix}, i18n=${wantI18n})`);

    child = spawn(execBin, ['--remote-debugging-pipe', ...extraArgs], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      env,
    });

    if (!isIsolatedRun) {
      writeState({
        launcherPid: process.pid,
        appPid: child.pid,
        appPath,
        appVersion,
        enablePdfFix,
        enableI18n: wantI18n,
        startedAt: new Date().toISOString(),
      });
    }
  } catch (err) {
    releaseLock();
    signalReadyFile(readyFile, { ok: false, error: err.message });
    throw err;
  }

  releaseLock();

  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('exit', (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });

  const pipe = connectCdpPipe(child.stdio[3], child.stdio[4], {
    timeoutMs: Math.max(10000, startupTimeoutMs),
    onProtocolError: (err) => log(`Protocol error: ${err.message}`),
  });
  let ready = false;
  let finishing = false;
  let startupTimer;
  let startupError = null;

  const controller = attachAntigravityController({
    send: pipe.send,
    events: pipe.events,
    enablePdfFix,
    enableI18n: Boolean(i18nData),
    i18nInjectionCode: i18nData?.injectionCode || null,
    assetsRoot,
    allowedHttpOrigin: resolveAllowedHttpOrigin(env, allowedHttpOrigin),
    onReady: (info) => {
      if (ready || finishing) return;
      ready = true;
      clearTimeout(startupTimer);
      log(`Ready: attached to ${info.origin} (pdfFix=${enablePdfFix}, i18n=${info.i18nActive})`);
      signalReadyFile(readyFile, {
        ok: true,
        mode: 'launched',
        origin: info.origin,
        pdfFix: enablePdfFix,
        i18nActive: info.i18nActive,
      });
      if (onReady) onReady({ ...info, child, pipe, controller });
    },
    onLog: (msg) => log(msg),
    onError: (err) => {
      log(`CDP error: ${err.message}`);
      if (!ready && !startupError) startupError = err;
    },
  });

  const disconnectPromise = new Promise((resolve) => {
    pipe.events.once('disconnect', (error) => resolve({ error }));
  });

  const startupTimeoutPromise = new Promise((resolve) => {
    startupTimer = setTimeout(() => {
      if (!ready) {
        resolve({ timedOut: true, error: startupError || new Error('启动超时：未检测到 Antigravity Hub 窗口') });
      }
    }, startupTimeoutMs);
  });

  // 浏览器级 Fetch.enable（零启动竞态）+ Target.setDiscoverTargets（避免 waitForDebuggerOnStart 冻结 Worker）
  const discoverPromise = controller
    .start({ timeoutMs: startupTimeoutMs })
    .then(
      () => exitPromise,
      (error) => ({ error }),
    );

  let forwardingShutdown = false;
  const onSignal = () => {
    if (forwardingShutdown) return;
    forwardingShutdown = true;
    if (!exited && child.pid) {
      try { child.kill('SIGTERM'); } catch {}
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);

  try {
    const result = await Promise.race([
      exitPromise,
      disconnectPromise,
      startupTimeoutPromise,
      discoverPromise,
    ]);
    finishing = true;

    if (result.timedOut) {
      // 严禁在超时后强杀已打开的活应用窗口，改为记录日志、解除挂载并交还控制权
      log(`Warning: ${result.error.message}；保留正在运行的 Antigravity 窗口不强制终止`);
      signalReadyFile(readyFile, { ok: false, error: result.error.message });
      throw result.error;
    }

    if (result.error && !exited) {
      const ended = await Promise.race([exitPromise, sleep(400, null, { ref: false })]);
      if (ended && !ended.error && ready && ended.code === 0) {
        return { mode: 'exited', code: 0, signal: null, stats: controller.stats };
      }
      signalReadyFile(readyFile, { ok: false, error: result.error.message });
      throw result.error;
    }
    if (result.error) {
      signalReadyFile(readyFile, { ok: false, error: result.error.message });
      throw result.error;
    }
    if (!ready) {
      const msg =
        result.code === 0
          ? 'Antigravity 在完成增强挂载前即已退出（可能触发了单实例锁，已有另一原版窗口正在运行）。'
          : `Antigravity 异常退出 (code=${result.code}, signal=${result.signal})`;
      signalReadyFile(readyFile, { ok: false, error: msg });
      throw new Error(msg);
    }
    return { mode: 'exited', code: result.code ?? 0, signal: result.signal ?? null, stats: controller.stats };
  } finally {
    finishing = true;
    clearTimeout(startupTimer);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    controller.dispose();
    pipe.close();
    child.stdio[3].destroy();
    child.stdio[4].destroy();
    if (!exited) {
      child.unref();
    }
    if (!isIsolatedRun) {
      clearStateIfOwned(process.pid);
    }
  }
}
