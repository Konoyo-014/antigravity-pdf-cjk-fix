import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { connectCdpPipe } from '../src/cdp-pipe.mjs';
import {
  ASSETS_ROOT,
  buildMainWorldFallbackScript,
  buildPatchedLoaderModuleSource,
  buildWrapPdfjsFunctionSource,
  resolveAssetRequest,
  verifyAssetsBundle,
} from '../src/pdf-patch.mjs';
import { loadDomTranslatorInjection } from '../src/i18n-loader.mjs';
import {
  inspectBundledPdfSupport,
  resolveAntigravityApp,
  verifyOfficialGoogleApp,
} from '../src/app-verify.mjs';
import { parseHubOrigin } from '../src/cdp-controller.mjs';

test('verifyAssetsBundle validates bundled pdfjs-dist 5.3.93 offline assets', () => {
  const res = verifyAssetsBundle(ASSETS_ROOT);
  assert.equal(res.ok, true, `Missing assets: ${res.missing.join(', ')}`);
  assert.ok(res.cmapCount >= 160);
  assert.ok(res.stdFontCount >= 14);
});

test('resolveAssetRequest maps valid assets and blocks path traversal', () => {
  const cmap = resolveAssetRequest('/__agy_pdf_assets/cmaps/UniGB-UCS2-H.bcmap');
  assert.ok(cmap);
  assert.equal(cmap.contentType, 'application/octet-stream');
  assert.ok(cmap.size > 1000);

  const wasm = resolveAssetRequest('/__agy_pdf_assets/wasm/openjpeg.wasm');
  assert.ok(wasm);
  assert.equal(wasm.contentType, 'application/wasm');

  const ttf = resolveAssetRequest('/__agy_pdf_assets/standard_fonts/LiberationSans-Regular.ttf');
  assert.ok(ttf);
  assert.equal(ttf.contentType, 'font/ttf');

  const icc = resolveAssetRequest('/__agy_pdf_assets/iccs/CGATS001Compat-v2-micro.icc');
  assert.ok(icc);

  // 安全边界：目录穿越、百分号编码变体、大小写变体、非资源扩展名、未知目录、空字节、嵌套路径、不存在文件均须拒绝
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/../package.json'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/cmaps/..%2fpackage.json'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/wasm/%6fpenjpeg.wasm'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/wasm/OPENJPEG.WASM'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/standard_fonts/LICENSE_FOXIT'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/cmaps/UniGB-UCS2-H.bcmap\0.txt'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/evil/foo.js'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/cmaps/sub/a.bcmap'), null);
  assert.equal(resolveAssetRequest('/__agy_pdf_assets/cmaps/nonexistent.bcmap'), null);
  assert.equal(resolveAssetRequest('/other/path'), null);
});

test('buildWrapPdfjsFunctionSource injects defaults, preserves upstream overrides, and guards wasm version', () => {
  const fnSource = buildWrapPdfjsFunctionSource();
  const wrapFn = vm.runInNewContext(`(${fnSource})`, { URL });
  const received = [];
  const raw53 = {
    version: '5.3.93',
    GlobalWorkerOptions: { workerSrc: '/workers/pdf.worker.mjs' },
    getDocument(opts) {
      received.push(opts);
      return { promise: Promise.resolve(opts) };
    },
  };
  const wrapped = wrapFn(raw53, 'https://127.0.0.1:55138/workers/pdfjs_loader.mjs');

  // 幂等性：重复包装直接返回原包装对象
  assert.equal(wrapFn(wrapped, 'https://127.0.0.1:55138/'), wrapped);

  // 默认对象调用（复现 Antigravity aFe.load）
  wrapped.getDocument({ data: new Uint8Array([1, 2, 3]), useWorkerFetch: false });
  assert.equal(received[0].cMapUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/cmaps/');
  assert.equal(received[0].cMapPacked, true);
  assert.equal(received[0].standardFontDataUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/standard_fonts/');
  assert.equal(received[0].iccUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/iccs/');
  assert.equal(received[0].wasmUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/wasm/');
  assert.equal(received[0].useSystemFonts, true);
  assert.equal(received[0].useWorkerFetch, false);

  // 直接传 Uint8Array 与字符串 URL
  wrapped.getDocument(new Uint8Array([4, 5]));
  assert.ok(received[1].data instanceof Uint8Array);
  assert.equal(received[1].cMapUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/cmaps/');

  wrapped.getDocument('https://127.0.0.1:55138/doc.pdf');
  assert.equal(received[2].url, 'https://127.0.0.1:55138/doc.pdf');

  // 若官方未来主动传入全部资源参数，补丁自动让位且不强行改写 useWorkerFetch
  wrapped.getDocument({
    data: new Uint8Array([9]),
    cMapUrl: '/official/cmaps/',
    cMapPacked: false,
    standardFontDataUrl: '/official/fonts/',
    iccUrl: '/official/iccs/',
    wasmUrl: '/official/wasm/',
    useWorkerFetch: true,
  });
  assert.equal(received[3].cMapUrl, '/official/cmaps/');
  assert.equal(received[3].cMapPacked, false);
  assert.equal(received[3].useWorkerFetch, true);

  // disableFontFace=true 时不得强行设置 useSystemFonts=true
  wrapped.getDocument({ data: new Uint8Array([7]), disableFontFace: true });
  assert.equal(received[4].useSystemFonts, undefined);

  // 官方若自行提供 cMapUrl + standardFontDataUrl 且启用 useWorkerFetch=true，不得被 iccUrl 覆盖回 false
  wrapped.getDocument({
    data: new Uint8Array([8]),
    cMapUrl: '/official/cmaps/',
    standardFontDataUrl: '/official/fonts/',
    useWorkerFetch: true,
  });
  assert.equal(received[5].useWorkerFetch, true);
  assert.equal(received[5].iccUrl, undefined);

  // 未来 pdfjs 升级到 6.x 时：仍注入 CMap/标准字体/ICC，跳过不兼容的 5.3 wasm
  const received6 = [];
  const raw60 = {
    version: '6.1.0',
    getDocument(opts) {
      received6.push(opts);
      return { promise: Promise.resolve(opts) };
    },
  };
  const wrapped6 = wrapFn(raw60, 'https://127.0.0.1:55138/');
  wrapped6.getDocument({ data: new Uint8Array([1]) });
  assert.equal(received6[0].cMapUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/cmaps/');
  assert.equal(received6[0].standardFontDataUrl, 'https://127.0.0.1:55138/__agy_pdf_assets/standard_fonts/');
  assert.equal(received6[0].wasmUrl, undefined);
});

test('buildMainWorldFallbackScript hooks __resolvePdfjs and survives delete + retry', () => {
  const origin = 'https://127.0.0.1:55138';
  const script = buildMainWorldFallbackScript(origin);
  const sandbox = {
    location: { origin, href: `${origin}/` },
    URL,
  };
  vm.createContext(sandbox);
  assert.equal(vm.runInContext(script, sandbox), true);

  vm.runInContext(
    `globalThis.__resolvePdfjs = (ns) => { globalThis.resolvedFirst = ns; };
     const fn1 = globalThis.__resolvePdfjs;
     delete globalThis.__resolvePdfjs;
     fn1({ version: '5.3.93', getDocument: (o) => o });`,
    sandbox,
  );
  assert.equal(sandbox.resolvedFirst.__agyPdfCjkPatched, true);

  // delete 之后重试仍能再次截获
  vm.runInContext(
    `globalThis.__resolvePdfjs = (ns) => { globalThis.resolvedSecond = ns; };
     const fn2 = globalThis.__resolvePdfjs;
     delete globalThis.__resolvePdfjs;
     fn2({ version: '5.3.93', getDocument: (o) => o });`,
    sandbox,
  );
  assert.equal(sandbox.resolvedSecond.__agyPdfCjkPatched, true);
});

test('buildPatchedLoaderModuleSource contains expected ESM bridge', () => {
  const src = buildPatchedLoaderModuleSource();
  assert.ok(src.includes("import * as rawPdfjs from './pdf.min.mjs';"));
  assert.ok(src.includes("__resolvePdfjs"));
});

test('parseHubOrigin enforces https loopback by default and single explicit allowedHttpOrigin', () => {
  assert.equal(parseHubOrigin('https://127.0.0.1:55138/'), 'https://127.0.0.1:55138');
  assert.equal(parseHubOrigin('http://127.0.0.1:3000/'), null);
  assert.equal(
    parseHubOrigin('http://127.0.0.1:3000/', { allowedHttpOrigin: 'http://127.0.0.1:3000' }),
    'http://127.0.0.1:3000',
  );
  assert.equal(
    parseHubOrigin('http://127.0.0.1:3080/', { allowedHttpOrigin: 'http://127.0.0.1:3000' }),
    null,
  );
  assert.equal(parseHubOrigin('https://example.com:443/'), null);
  assert.equal(parseHubOrigin('about:blank'), null);
});

test('connectCdpPipe handles framed JSON messages, split chunks, and errors', async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const pipe = connectCdpPipe(toChild, fromChild, { timeoutMs: 2000 });

  const receivedEvents = [];
  pipe.events.on('message', (m) => receivedEvents.push(m));

  const written = [];
  toChild.setEncoding('utf8').on('data', (c) => written.push(c));

  const p1 = pipe.send('Target.getTargets', {});
  const p2 = pipe.send('Runtime.evaluate', { expression: '1+1' }, 'sess-1');

  const sentMsgs = written.join('').split('\0').filter(Boolean).map((s) => JSON.parse(s));
  assert.equal(sentMsgs.length, 2);
  assert.equal(sentMsgs[1].sessionId, 'sess-1');

  // 分片写入事件与响应
  const rawChunk =
    JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 't1' } } }) +
    '\0' +
    JSON.stringify({ id: sentMsgs[0].id, result: { targetInfos: [] } }) +
    '\0' +
    JSON.stringify({ id: sentMsgs[1].id, error: { message: 'boom' } }) +
    '\0';
  fromChild.write(rawChunk.slice(0, 15));
  fromChild.write(rawChunk.slice(15));

  const r1 = await p1;
  assert.deepEqual(r1, { targetInfos: [] });
  await assert.rejects(p2, /boom/);
  assert.equal(receivedEvents.length, 1);
  assert.equal(receivedEvents[0].method, 'Target.targetCreated');
  pipe.close();
});

test('loadDomTranslatorInjection safely loads sandboxed dictionary without host require', () => {
  const fixtureDir = path.join(os.homedir(), '.cache', `agy-pdf-cjk-unit-i18n-${process.pid}-${Date.now()}`);
  const srcDir = path.join(fixtureDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(srcDir, 'dictionary.js'),
      'module.exports = { dictionary: { "Check for Updates": "检查更新" }, coreWords: { "Update": "更新" } };\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(srcDir, 'dom-translator.js'),
      '(function(){ const dict = /* __AGY_DICTIONARY__ */ {}; const core = /* __AGY_CORE_WORDS__ */ {}; window.__agyDomTranslatorInitialized = Boolean(dict["Check for Updates"] && core["Update"]); })();\n',
      'utf8',
    );
    const data = loadDomTranslatorInjection(fixtureDir);
    assert.ok(data);
    assert.equal(data.dictCount, 1);
    assert.ok(data.injectionCode.includes('检查更新'));
    assert.ok(data.injectionCode.includes('__agyDomTranslatorInitialized'));
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('official Antigravity.app signature and embedded PDF.js bundle inspection', (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only check');
    return;
  }
  const appPath = resolveAntigravityApp();
  if (!fs.existsSync(appPath)) {
    t.skip(`Antigravity.app not installed at ${appPath}`);
    return;
  }
  verifyOfficialGoogleApp(appPath);
  const info = inspectBundledPdfSupport(appPath);
  assert.equal(info.ok, true);
  assert.equal(info.hasPdfjsLoader, true);
  assert.equal(info.hasPdfWorker, true);
  assert.equal(info.hasPdfMin, true);
});

test('CLI rejects invalid flags, missing option values, and conflicting modes with exit code 2', async () => {
  const { execFileSync } = await import('node:child_process');
  const cli = path.resolve(ASSETS_ROOT, '..', 'bin', 'agy-plus.mjs');
  for (const badArgs of [['--unknown-flag'], ['--app'], ['--app', '--check'], ['--check', '--watch-check']]) {
    let status = 0;
    try {
      execFileSync(process.execPath, [cli, ...badArgs], { stdio: 'pipe' });
    } catch (err) {
      status = err.status;
    }
    assert.equal(status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${status}`);
  }
});
