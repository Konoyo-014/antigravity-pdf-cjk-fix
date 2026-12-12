import fs from 'node:fs';
import {
  ASSETS_ROOT,
  ASSETS_URL_PREFIX,
  PDFJS_LOADER_PATH,
  buildMainWorldFallbackScript,
  buildPatchedLoaderModuleSource,
  resolveAssetRequest,
} from './pdf-patch.mjs';

const I18N_WORLD_NAME = 'Antigravity Chinese Localization';
const HUB_BRIDGE_EXPR =
  "typeof window.electronNative?.minimize === 'function' && typeof window.extensions?.sendAuthorities === 'function'";
const MAX_ASSET_CACHE_BYTES = 16 * 1024 * 1024;

const IGNORABLE_CDP_ERR =
  /execution context (?:was destroyed|with given id)|cannot find context|no frame|frame.*not found|session with given id|target closed|no target|invalid interceptionid|interceptionid|fetch domain is not enabled/i;

export function parseHubOrigin(url, { allowedHttpOrigin = null } = {}) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' && parsed.hostname === '127.0.0.1' && parsed.port) {
      return parsed.origin;
    }
    if (allowedHttpOrigin && parsed.origin === allowedHttpOrigin) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

export function buildBrowserFetchPatterns({ allowedHttpOrigin = null } = {}) {
  const patterns = [
    { urlPattern: `https://127.0.0.1:*${PDFJS_LOADER_PATH}*`, requestStage: 'Request' },
    { urlPattern: `https://127.0.0.1:*${ASSETS_URL_PREFIX}*`, requestStage: 'Request' },
  ];
  if (allowedHttpOrigin) {
    patterns.push(
      { urlPattern: `${allowedHttpOrigin}${PDFJS_LOADER_PATH}*`, requestStage: 'Request' },
      { urlPattern: `${allowedHttpOrigin}${ASSETS_URL_PREFIX}*`, requestStage: 'Request' },
    );
  }
  return patterns;
}

export function attachAntigravityController({
  send,
  events,
  enablePdfFix = true,
  enableI18n = true,
  i18nInjectionCode = null,
  assetsRoot = ASSETS_ROOT,
  allowedHttpOrigin = null,
  onReady = () => {},
  onLog = () => {},
  onError = () => {},
}) {
  const pages = new Map();
  const sessions = new Map();
  const assetCache = new Map();
  const originI18nSource = new Map();
  let assetCacheBytes = 0;

  const patchedLoaderBase64 = Buffer.from(buildPatchedLoaderModuleSource(), 'utf8').toString('base64');
  let readyEmitted = false;

  const stats = {
    hubPagesConfigured: 0,
    loaderIntercepts: 0,
    assetIntercepts: 0,
    i18nInjections: 0,
    i18nErrors: 0,
  };

  function emitReadyOnce(info) {
    if (readyEmitted) return;
    readyEmitted = true;
    onReady(info);
  }

  function getOrBuildI18nSource(origin) {
    if (!enableI18n || !i18nInjectionCode) return null;
    let src = originI18nSource.get(origin);
    if (!src) {
      const trustedOrigin = JSON.stringify(origin);
      src = `if ((window === window.top && location.origin === ${trustedOrigin}) ||
        (location.protocol === 'plugin:' && location.ancestorOrigins[location.ancestorOrigins.length - 1] === ${trustedOrigin})) {
        ${i18nInjectionCode}
      }\nwindow.__agyDomTranslatorInitialized === true`;
      originI18nSource.set(origin, src);
    }
    return src;
  }

  function createSession(sessionId, page) {
    const session = {
      page,
      enabled: false,
      pdfFallbackScriptOrigin: null,
      pdfFallbackScriptId: null,
      pdfFallbackEvaluatedFrame: null,
      i18nOrigin: null,
      i18nScriptId: null,
      injectedSubframeUrls: new Set(),
      queue: Promise.resolve(),
    };
    sessions.set(sessionId, session);
    return session;
  }

  function deletePageAndSessions(page) {
    pages.delete(page.targetId);
    for (const [id, s] of sessions) {
      if (s.page === page) sessions.delete(id);
    }
  }

  function schedule(sessionId, work) {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.queue = session.queue
      .then(async () => {
        if (sessions.has(sessionId)) await work(session);
      })
      .catch((err) => {
        if (sessions.has(sessionId) && !IGNORABLE_CDP_ERR.test(err.message)) {
          onError(err);
        }
      });
  }

  // 先做真实路径规范化再以规范 fullPath 作为缓存键，杜绝编码/大小写变体放大内存
  function readAssetCached(pathname) {
    const resolved = resolveAssetRequest(pathname, assetsRoot);
    if (!resolved) return null;
    const cached = assetCache.get(resolved.fullPath);
    if (cached) return cached;
    const bodyBase64 = fs.readFileSync(resolved.fullPath).toString('base64');
    const entry = { contentType: resolved.contentType, bodyBase64 };
    const entryBytes = Buffer.byteLength(bodyBase64, 'ascii');
    if (assetCacheBytes + entryBytes <= MAX_ASSET_CACHE_BYTES) {
      assetCache.set(resolved.fullPath, entry);
      assetCacheBytes += entryBytes;
    }
    return entry;
  }

  // 浏览器级与会话级 Fetch.requestPaused 均独立于 session.queue 立即响应，绝不阻塞页面或 Worker 加载
  async function handleFetchPaused(sessionId, params) {
    const { requestId, request } = params;
    try {
      if ((request.method || 'GET').toUpperCase() !== 'GET') {
        await send('Fetch.continueRequest', { requestId }, sessionId);
        return;
      }
      const url = new URL(request.url);
      if (!parseHubOrigin(url.href, { allowedHttpOrigin })) {
        await send('Fetch.continueRequest', { requestId }, sessionId);
        return;
      }
      if (url.pathname === PDFJS_LOADER_PATH) {
        stats.loaderIntercepts += 1;
        onLog(`Intercepted ${PDFJS_LOADER_PATH} on ${url.origin}`);
        await send(
          'Fetch.fulfillRequest',
          {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'text/javascript; charset=utf-8' },
              { name: 'Cache-Control', value: 'no-store' },
            ],
            body: patchedLoaderBase64,
          },
          sessionId,
        );
        return;
      }
      if (url.pathname.startsWith(ASSETS_URL_PREFIX)) {
        const asset = readAssetCached(url.pathname);
        if (!asset) {
          await send(
            'Fetch.fulfillRequest',
            {
              requestId,
              responseCode: 404,
              responseHeaders: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }],
              body: '',
            },
            sessionId,
          );
          return;
        }
        stats.assetIntercepts += 1;
        await send(
          'Fetch.fulfillRequest',
          {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: asset.contentType },
              { name: 'Cache-Control', value: 'public, max-age=86400' },
            ],
            body: asset.bodyBase64,
          },
          sessionId,
        );
        return;
      }
      await send('Fetch.continueRequest', { requestId }, sessionId);
    } catch (err) {
      if (!IGNORABLE_CDP_ERR.test(err.message)) {
        onError(err);
      }
      try {
        await send('Fetch.continueRequest', { requestId }, sessionId);
      } catch {
        // 目标可能已销毁
      }
    }
  }

  async function disableSessionHooks(sessionId, session) {
    if (session.pdfFallbackScriptId) {
      await send(
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: session.pdfFallbackScriptId },
        sessionId,
      ).catch(() => {});
      session.pdfFallbackScriptId = null;
      session.pdfFallbackScriptOrigin = null;
      session.pdfFallbackEvaluatedFrame = null;
    }
    if (session.i18nScriptId) {
      await send(
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: session.i18nScriptId },
        sessionId,
      ).catch(() => {});
      session.i18nScriptId = null;
      session.i18nOrigin = null;
    }
  }

  async function installPdfFallbackHook(sessionId, session, origin, frameKey = null) {
    if (!enablePdfFix) return;
    const fallbackSrc = buildMainWorldFallbackScript(origin);
    if (session.pdfFallbackScriptOrigin !== origin) {
      if (session.pdfFallbackScriptId) {
        await send(
          'Page.removeScriptToEvaluateOnNewDocument',
          { identifier: session.pdfFallbackScriptId },
          sessionId,
        ).catch(() => {});
      }
      const { identifier } = await send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: fallbackSrc },
        sessionId,
      );
      session.pdfFallbackScriptOrigin = origin;
      session.pdfFallbackScriptId = identifier;
      session.pdfFallbackEvaluatedFrame = null;
    }
    // 仅在 Runtime.evaluate 实际成功后记录当前帧已注入，避免瞬态导航失败导致后续跳过
    const evalKey = frameKey || origin;
    if (session.pdfFallbackEvaluatedFrame !== evalKey) {
      const ev = await send('Runtime.evaluate', { expression: fallbackSrc, returnByValue: true }, sessionId);
      if (!ev.exceptionDetails && ev.result?.value === true) {
        session.pdfFallbackEvaluatedFrame = evalKey;
      }
    }
  }

  async function installI18nWorld(sessionId, session, origin) {
    const source = getOrBuildI18nSource(origin);
    if (!source) return null;
    if (session.i18nOrigin === origin && session.i18nScriptId) return source;
    if (session.i18nScriptId) {
      await send(
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: session.i18nScriptId },
        sessionId,
      ).catch(() => {});
    }
    const { identifier } = await send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source, worldName: I18N_WORLD_NAME },
      sessionId,
    );
    session.i18nOrigin = origin;
    session.i18nScriptId = identifier;
    return source;
  }

  // 汉化注入异常独立捕获与计数，不阻断 PDF 补丁与窗口就绪态
  async function injectI18nTreeBestEffort(sessionId, session, tree, isRoot = true) {
    const source = session.i18nOrigin ? getOrBuildI18nSource(session.i18nOrigin) : null;
    if (!source) return;
    const { frame, childFrames = [] } = tree;
    const frameOrigin = parseHubOrigin(frame.url, { allowedHttpOrigin });
    const shouldInject =
      (isRoot && frameOrigin === session.i18nOrigin) ||
      (!isRoot && typeof frame.url === 'string' && frame.url.startsWith('plugin://'));

    if (shouldInject) {
      const dedupKey = `${frame.id}:${frame.url}`;
      if (isRoot || !session.injectedSubframeUrls.has(dedupKey)) {
        try {
          const { executionContextId } = await send(
            'Page.createIsolatedWorld',
            { frameId: frame.id, worldName: I18N_WORLD_NAME },
            sessionId,
          );
          const result = await send(
            'Runtime.evaluate',
            { expression: source, contextId: executionContextId, returnByValue: true },
            sessionId,
          );
          if (result.exceptionDetails) {
            stats.i18nErrors += 1;
            onLog(`Warning: i18n evaluation failed on ${frame.url}`);
          } else if (result.result?.value === true) {
            stats.i18nInjections += 1;
            if (!isRoot) session.injectedSubframeUrls.add(dedupKey);
          }
        } catch (err) {
          if (!IGNORABLE_CDP_ERR.test(err.message)) {
            stats.i18nErrors += 1;
            onLog(`Warning: i18n injection error on ${frame.url}: ${err.message}`);
          }
        }
      }
    }
    for (const child of childFrames) {
      await injectI18nTreeBestEffort(sessionId, session, child, false);
    }
  }

  async function enableSession(sessionId, session) {
    if (session.enabled) return;
    await send('Page.enable', {}, sessionId);
    // 必须使用 waitForDebuggerOnStart: false，避免 Chromium 冻结 pdf.worker.mjs DedicatedWorker
    await send(
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [
          { type: 'iframe', exclude: false },
          { exclude: true },
        ],
      },
      sessionId,
    );
    session.enabled = true;
  }

  async function configurePage(sessionId, session, { isFrameNavigated = false } = {}) {
    await enableSession(sessionId, session);
    const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
    const origin = parseHubOrigin(frameTree.frame.url, { allowedHttpOrigin });
    if (!origin) {
      session.page.origin = null;
      await disableSessionHooks(sessionId, session);
      return;
    }

    const frameKey = `${frameTree.frame.id}:${frameTree.frame.loaderId || ''}`;
    if (origin === session.page.origin && isFrameNavigated) {
      await installPdfFallbackHook(sessionId, session, origin, frameKey);
      await injectI18nTreeBestEffort(sessionId, session, frameTree, false);
      return;
    }

    const prevOrigin = session.page.origin;
    session.page.origin = null;

    // 校验官方 Hub Preload 桥接，避免误注入内置浏览器标签页
    const probe = await send(
      'Runtime.evaluate',
      { expression: HUB_BRIDGE_EXPR, returnByValue: true },
      sessionId,
    );
    if (probe?.result?.value !== true) {
      await disableSessionHooks(sessionId, session);
      return;
    }

    session.page.origin = origin;
    await installPdfFallbackHook(sessionId, session, origin, frameKey);

    if (enableI18n && i18nInjectionCode) {
      await installI18nWorld(sessionId, session, origin);
      await injectI18nTreeBestEffort(sessionId, session, frameTree, true);
    }

    if (prevOrigin !== origin) {
      stats.hubPagesConfigured += 1;
      onLog(
        `Configured Hub page at ${origin} (pdfFix=${enablePdfFix}, i18n=${Boolean(enableI18n && i18nInjectionCode)})`,
      );
    }

    for (const [id, subframe] of sessions) {
      if (id !== sessionId && subframe.page === session.page) {
        schedule(id, (s) => configureSubframe(id, s));
      }
    }
    emitReadyOnce({ origin, stats, i18nActive: Boolean(enableI18n && i18nInjectionCode) });
  }

  async function configureSubframe(sessionId, session) {
    if (!session.page.origin) return;
    await enableSession(sessionId, session);
    const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
    const url = frameTree.frame.url || '';
    if (url.startsWith('plugin://')) {
      if (enableI18n && i18nInjectionCode) {
        await installI18nWorld(sessionId, session, session.page.origin);
        await injectI18nTreeBestEffort(sessionId, session, frameTree, false);
      }
      return;
    }
    const subOrigin = parseHubOrigin(url, { allowedHttpOrigin });
    if (subOrigin && subOrigin === session.page.origin) {
      await installPdfFallbackHook(sessionId, session, subOrigin, `${frameTree.frame.id}:${frameTree.frame.loaderId || ''}`);
    }
  }

  async function discover(target) {
    if (!target || (target.type !== 'page' && target.type !== 'webview')) return;
    if (!parseHubOrigin(target.url, { allowedHttpOrigin })) return;
    if (pages.has(target.targetId)) {
      const existing = pages.get(target.targetId);
      if (existing?.sessionId && !existing.origin) {
        schedule(existing.sessionId, (s) => configurePage(existing.sessionId, s));
      }
      return;
    }
    const page = { targetId: target.targetId, origin: null, sessionId: null };
    pages.set(target.targetId, page);
    try {
      const { sessionId } = await send('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true,
      });
      if (!pages.has(target.targetId)) return;
      page.sessionId = sessionId;
      createSession(sessionId, page);
      schedule(sessionId, (s) => configurePage(sessionId, s));
    } catch (err) {
      pages.delete(target.targetId);
      if (!IGNORABLE_CDP_ERR.test(err.message)) {
        onError(err);
      }
    }
  }

  const onMessage = ({ method, params, sessionId }) => {
    if (method === 'Fetch.requestPaused') {
      void handleFetchPaused(sessionId, params);
      return;
    }
    const parent = sessionId ? sessions.get(sessionId) : null;
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      void discover(params.targetInfo);
    } else if (method === 'Target.targetDestroyed') {
      const page = pages.get(params.targetId);
      if (page) deletePageAndSessions(page);
    } else if (method === 'Target.attachedToTarget' && parent && params.targetInfo?.type === 'iframe') {
      createSession(params.sessionId, parent.page);
      schedule(params.sessionId, (s) => configureSubframe(params.sessionId, s));
    } else if (method === 'Target.detachedFromTarget') {
      const s = sessions.get(params.sessionId);
      if (!s) return;
      if (s.page.sessionId === params.sessionId) {
        deletePageAndSessions(s.page);
      } else {
        sessions.delete(params.sessionId);
      }
    } else if (parent && (method === 'Page.domContentEventFired' || method === 'Page.frameNavigated')) {
      const isMain = parent.page.sessionId === sessionId;
      schedule(sessionId, (s) =>
        isMain
          ? configurePage(sessionId, s, { isFrameNavigated: method === 'Page.frameNavigated' })
          : configureSubframe(sessionId, s),
      );
    }
  };

  events.on('message', onMessage);

  // 在浏览器级启用 Fetch.enable：早于任意窗口、恢复标签页、iframe 与 Web Worker 启动，彻底消除启动竞态
  async function start({ timeoutMs } = {}) {
    const cmdOpts = Number.isFinite(timeoutMs) ? { timeoutMs } : {};
    if (enablePdfFix) {
      await send(
        'Fetch.enable',
        { patterns: buildBrowserFetchPatterns({ allowedHttpOrigin }) },
        undefined,
        cmdOpts,
      );
    }
    await send('Target.setDiscoverTargets', { discover: true }, undefined, cmdOpts);
  }

  return {
    stats,
    pages,
    sessions,
    start,
    dispose() {
      events.off('message', onMessage);
      pages.clear();
      sessions.clear();
    },
  };
}
