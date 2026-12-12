#!/usr/bin/env node
import { launchAntigravityEnhanced } from '../src/launcher.mjs';
import {
  inspectBundledPdfSupport,
  listRunningAntigravityProcesses,
  readAppVersion,
  resolveAntigravityApp,
  verifyOfficialGoogleApp,
} from '../src/app-verify.mjs';
import { verifyAssetsBundle } from '../src/pdf-patch.mjs';
import { getI18nRepoInfo, updateI18nRepo } from '../src/i18n-loader.mjs';
import { runUpdateWatcher } from '../src/watcher.mjs';

function printHelp() {
  console.log(`Antigravity Plus — PDF 中文渲染修复与中文界面启动器

用法:
  agy-plus [选项] [-- <Antigravity 启动参数>]

选项:
  --no-i18n              仅启用 PDF 中文/CJK 渲染修复，保持英文界面
  --no-pdf-fix           仅启用中文界面汉化，不启用 PDF 补丁
  --restart              若原版 Antigravity 正在运行，优雅退出并切换为增强模式
  --gui                  以 GUI 模式运行（允许弹窗提示重启）
  --skip-verify          跳过 Google 代码签名与 Gatekeeper 校验
  --app <路径>           指定 Antigravity.app 路径（支持 --app=<路径>）
  --i18n-repo <路径>     指定 Antigravity-Chinese-Localization 仓库路径
  --ready-file <路径>    启动就绪或失败时写入状态 JSON（供桌面包装脚本握手）
  --check                检查应用签名、PDF 离线资源、汉化仓库与运行状态
  --update-i18n          拉取最新 Antigravity-Chinese-Localization 词库
  --watch-check          执行一次版本变更巡检（供 LaunchAgent 调用）
  --help, -h             显示此帮助信息
`);
}

function parseCliArgs(argv) {
  let appPath = resolveAntigravityApp();
  let i18nRepoPath = null;
  let enablePdfFix = true;
  let enableI18n = true;
  let skipVerify = false;
  let allowRestart = false;
  let interactiveGui = false;
  let readyFile = null;
  const modes = [];
  const extraArgs = [];

  function takeOptionValue(flag, i) {
    const val = argv[i + 1];
    if (!val || val.startsWith('-')) {
      throw new Error(`选项 ${flag} 缺少有效参数值`);
    }
    return val;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      return { mode: 'help' };
    }
    if (arg === '--no-i18n') {
      enableI18n = false;
    } else if (arg === '--no-pdf-fix') {
      enablePdfFix = false;
    } else if (arg === '--skip-verify') {
      skipVerify = true;
    } else if (arg === '--restart') {
      allowRestart = true;
    } else if (arg === '--gui') {
      interactiveGui = true;
    } else if (arg === '--check') {
      modes.push('check');
    } else if (arg === '--update-i18n') {
      modes.push('update-i18n');
    } else if (arg === '--watch-check') {
      modes.push('watch-check');
    } else if (arg === '--app') {
      appPath = resolveAntigravityApp(takeOptionValue('--app', i));
      i += 1;
    } else if (arg.startsWith('--app=')) {
      const val = arg.slice('--app='.length);
      if (!val) throw new Error('选项 --app= 缺少路径参数');
      appPath = resolveAntigravityApp(val);
    } else if (arg === '--i18n-repo') {
      i18nRepoPath = takeOptionValue('--i18n-repo', i);
      i += 1;
    } else if (arg.startsWith('--i18n-repo=')) {
      const val = arg.slice('--i18n-repo='.length);
      if (!val) throw new Error('选项 --i18n-repo= 缺少路径参数');
      i18nRepoPath = val;
    } else if (arg === '--ready-file') {
      readyFile = takeOptionValue('--ready-file', i);
      i += 1;
    } else if (arg.startsWith('--ready-file=')) {
      const val = arg.slice('--ready-file='.length);
      if (!val) throw new Error('选项 --ready-file= 缺少路径参数');
      readyFile = val;
    } else if (arg.startsWith('-')) {
      throw new Error(`未识别的选项：${arg}（若要透传给 Antigravity，请放在 -- 之后）`);
    } else {
      extraArgs.push(arg);
    }
  }

  const uniqueModes = [...new Set(modes)];
  if (uniqueModes.length > 1) {
    throw new Error(`互斥模式不能同时指定：${uniqueModes.join(', ')}`);
  }

  return {
    mode: uniqueModes[0] || 'launch',
    appPath,
    i18nRepoPath,
    enablePdfFix,
    enableI18n,
    skipVerify,
    allowRestart,
    interactiveGui,
    readyFile,
    extraArgs,
  };
}

function runCheck(appPath, i18nRepoPath) {
  const version = readAppVersion(appPath);
  let signatureOk = false;
  let signatureMsg = 'OK';
  try {
    verifyOfficialGoogleApp(appPath);
    signatureOk = true;
  } catch (err) {
    signatureMsg = err.message;
  }
  const pdfBundle = inspectBundledPdfSupport(appPath);
  const assets = verifyAssetsBundle();
  const i18n = getI18nRepoInfo(i18nRepoPath);
  const running = listRunningAntigravityProcesses(appPath).filter((p) => !p.hasCustomUserDataDir);

  const report = {
    appPath,
    appVersion: version,
    googleSignatureValid: signatureOk,
    signatureMessage: signatureMsg,
    upstreamPdfBundle: {
      ok: pdfBundle.ok,
      hasPdfjsLoader: pdfBundle.hasPdfjsLoader ?? false,
      hasBundledCmaps: pdfBundle.hasBundledCmaps ?? false,
      hasBundledStdFonts: pdfBundle.hasBundledStdFonts ?? false,
      needsCjkFix: pdfBundle.needsCjkFix ?? true,
    },
    localPdfAssets: {
      ok: assets.ok,
      cmapCount: assets.cmapCount,
      stdFontCount: assets.stdFontCount,
      missing: assets.missing,
    },
    i18nRepo: i18n,
    runningProcesses: running,
  };
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = signatureOk && assets.ok && pdfBundle.ok ? 0 : 1;
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[Antigravity Plus] 参数错误：${err.message}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.mode === 'help') {
    printHelp();
    return;
  }
  if (parsed.mode === 'check') {
    runCheck(parsed.appPath, parsed.i18nRepoPath);
    return;
  }
  if (parsed.mode === 'update-i18n') {
    const res = updateI18nRepo(parsed.i18nRepoPath);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (parsed.mode === 'watch-check') {
    const res = runUpdateWatcher(parsed.appPath);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const outcome = await launchAntigravityEnhanced({
    appPath: parsed.appPath,
    i18nRepoPath: parsed.i18nRepoPath,
    extraArgs: parsed.extraArgs,
    enablePdfFix: parsed.enablePdfFix,
    enableI18n: parsed.enableI18n,
    skipVerify: parsed.skipVerify,
    allowRestart: parsed.allowRestart,
    interactiveGui: parsed.interactiveGui,
    readyFile: parsed.readyFile,
    onReady: ({ origin, i18nActive }) => {
      if (!parsed.interactiveGui) {
        console.log(
          `[Antigravity Plus] 已挂载至 ${origin}（PDF 中文修复=${parsed.enablePdfFix}，中文界面=${i18nActive}）`,
        );
      }
    },
  });

  if (outcome && outcome.mode === 'exited') {
    if (typeof outcome.code === 'number' && outcome.code !== 0) {
      process.exitCode = outcome.code;
    } else if (outcome.signal) {
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(`[Antigravity Plus] ${err.message}`);
  process.exitCode = 1;
});
