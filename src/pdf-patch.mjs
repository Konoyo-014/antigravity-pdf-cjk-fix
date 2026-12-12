import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ASSETS_ROOT = path.resolve(__dirname, '..', 'assets');
export const ASSETS_URL_PREFIX = '/__agy_pdf_assets/';
export const PDFJS_LOADER_PATH = '/workers/pdfjs_loader.mjs';
export const WASM_COMPATIBLE_PREFIX = '5.3.';

const ALLOWED_ASSET_DIRS = new Set(['cmaps', 'standard_fonts', 'iccs', 'wasm']);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const MIME_BY_EXT = {
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
  '.icc': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
};

const FONT_EXTENSIONS = new Set(['.pfb', '.ttf', '.otf', '.woff2']);

// 生成可注入浏览器的 pdfjs.getDocument 包装函数源码（同时被主路与降级路复用）
export function buildWrapPdfjsFunctionSource({
  assetsUrlPrefix = ASSETS_URL_PREFIX,
  wasmCompatiblePrefix = WASM_COMPATIBLE_PREFIX,
} = {}) {
  const prefixLiteral = JSON.stringify(assetsUrlPrefix);
  const wasmPrefixLiteral = JSON.stringify(wasmCompatiblePrefix);
  return `function __agyWrapPdfjsNamespace(rawPdfjs, baseOriginOrUrl) {
  if (!rawPdfjs || rawPdfjs.__agyPdfCjkPatched) return rawPdfjs;
  if (typeof rawPdfjs.getDocument !== 'function') return rawPdfjs;
  const assetsBase = new URL(${prefixLiteral}, baseOriginOrUrl).href;
  const wrapped = Object.create(null);
  for (const key of Object.keys(rawPdfjs)) {
    if (key === 'getDocument') continue;
    Object.defineProperty(wrapped, key, {
      enumerable: true,
      get: () => rawPdfjs[key],
    });
  }
  Object.defineProperty(wrapped, '__agyPdfCjkPatched', {
    value: true,
    enumerable: false,
  });
  wrapped.getDocument = function agyPatchedGetDocument(src) {
    let opts = src;
    const tag = Object.prototype.toString.call(src);
    if (typeof src === 'string' || tag === '[object URL]') {
      opts = { url: src };
    } else if (tag === '[object ArrayBuffer]' || ArrayBuffer.isView(src)) {
      opts = { data: src };
    } else if (src && typeof src === 'object') {
      const proto = Object.getPrototypeOf(src);
      if (proto === Object.prototype || proto === null) {
        opts = { ...src };
      } else {
        opts = Object.assign(Object.create(proto), src);
      }
    }
    if (opts && typeof opts === 'object') {
      let needsMainThreadFetch = false;
      if (!opts.cMapUrl) {
        opts.cMapUrl = assetsBase + 'cmaps/';
        if (opts.cMapPacked === undefined) opts.cMapPacked = true;
        needsMainThreadFetch = true;
      }
      if (!opts.standardFontDataUrl) {
        opts.standardFontDataUrl = assetsBase + 'standard_fonts/';
        needsMainThreadFetch = true;
      }
      if (!opts.iccUrl && opts.useWorkerFetch !== true) {
        opts.iccUrl = assetsBase + 'iccs/';
      }
      if (
        !opts.wasmUrl &&
        opts.useWorkerFetch !== true &&
        typeof rawPdfjs.version === 'string' &&
        rawPdfjs.version.startsWith(${wasmPrefixLiteral})
      ) {
        opts.wasmUrl = assetsBase + 'wasm/';
        needsMainThreadFetch = true;
      }
      if (opts.useSystemFonts === undefined && !opts.disableFontFace) {
        opts.useSystemFonts = true;
      }
      // 仅当确实注入了 CMap / 标准字体 / 本地 WASM 时切至主线程 fetch，确保页面级 CDP Fetch 稳定拦截
      if (needsMainThreadFetch) {
        opts.useWorkerFetch = false;
      }
    }
    return rawPdfjs.getDocument(opts);
  };
  return wrapped;
}`;
}

// 拦截 /workers/pdfjs_loader.mjs 时返回的替代 ES Module
export function buildPatchedLoaderModuleSource(options = {}) {
  return `import * as rawPdfjs from './pdf.min.mjs';
${buildWrapPdfjsFunctionSource(options)}
const wrappedPdfjs = __agyWrapPdfjsNamespace(rawPdfjs, import.meta.url);
const resolve = globalThis['__resolvePdfjs'];
if (typeof resolve === 'function') {
  delete globalThis['__resolvePdfjs'];
  resolve(wrappedPdfjs);
}
`;
}

// 注入主世界的降级钩子：即使未来官方更名 pdfjs_loader.mjs，仍可截获 __resolvePdfjs
export function buildMainWorldFallbackScript(trustedOrigin, options = {}) {
  const originLiteral = JSON.stringify(trustedOrigin);
  return `(function() {
  if (location.origin !== ${originLiteral}) return false;
  ${buildWrapPdfjsFunctionSource(options)}
  const currentDesc = Object.getOwnPropertyDescriptor(globalThis, '__resolvePdfjs');
  if (currentDesc && typeof currentDesc.get === 'function' && currentDesc.get.__agyPdfCjkGetter) {
    return true;
  }
  let pendingResolver;
  function defineHook() {
    const desc = Object.getOwnPropertyDescriptor(globalThis, '__resolvePdfjs');
    if (desc && typeof desc.get === 'function' && desc.get.__agyPdfCjkGetter) return;
    const getter = function agyResolvePdfjsGetter() { return pendingResolver; };
    getter.__agyPdfCjkGetter = true;
    Object.defineProperty(globalThis, '__resolvePdfjs', {
      configurable: true,
      enumerable: true,
      get: getter,
      set(fn) {
        if (typeof fn === 'function') {
          pendingResolver = function agyWrappedResolvePdfjs(pdfjs) {
            pendingResolver = undefined;
            try {
              return fn(__agyWrapPdfjsNamespace(pdfjs, location.href));
            } finally {
              if (!Object.prototype.hasOwnProperty.call(globalThis, '__resolvePdfjs')) {
                defineHook();
              }
            }
          };
        } else {
          pendingResolver = fn;
        }
      },
    });
  }
  const existing = globalThis.__resolvePdfjs;
  defineHook();
  if (typeof existing === 'function') {
    globalThis.__resolvePdfjs = existing;
  }
  return true;
})();`;
}

// 将 /__agy_pdf_assets/<dir>/<file> 严格规范化并映射到本地真实路径，防止目录穿越、符号链接逃逸与缓存键膨胀
export function resolveAssetRequest(pathname, assetsRoot = ASSETS_ROOT) {
  if (typeof pathname !== 'string' || !pathname.startsWith(ASSETS_URL_PREFIX)) {
    return null;
  }
  const rawRel = pathname.slice(ASSETS_URL_PREFIX.length);
  // 拒绝百分号编码变体、空字节、反斜杠，要求纯规范 ASCII 路径
  if (!rawRel || rawRel.includes('%') || rawRel.includes('\0') || rawRel.includes('\\')) {
    return null;
  }
  const segments = rawRel.split('/');
  if (segments.length !== 2 || !ALLOWED_ASSET_DIRS.has(segments[0])) {
    return null;
  }
  const [dirName, fileName] = segments;
  if (!SAFE_SEGMENT_RE.test(fileName) || fileName === '.' || fileName === '..') {
    return null;
  }
  const ext = path.extname(fileName).toLowerCase();
  const contentType = MIME_BY_EXT[ext];
  if (!contentType) {
    return null;
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync.native(assetsRoot);
  } catch {
    return null;
  }

  const allowedDir = path.join(rootReal, dirName);
  let dirStat;
  try {
    dirStat = fs.lstatSync(allowedDir);
  } catch {
    return null;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return null;
  }

  const candidatePath = path.join(allowedDir, fileName);
  let fileStat;
  try {
    fileStat = fs.lstatSync(candidatePath);
  } catch {
    return null;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    return null;
  }

  let realFile;
  try {
    realFile = fs.realpathSync.native(candidatePath);
  } catch {
    return null;
  }
  if (!realFile.startsWith(allowedDir + path.sep)) {
    return null;
  }
  // 在大小写不敏感的 APFS 上强制校验文件名精确大小写一致，消除同文件多缓存键
  if (path.basename(realFile) !== fileName) {
    return null;
  }

  return { fullPath: realFile, contentType, size: fileStat.size };
}

export function verifyAssetsBundle(assetsRoot = ASSETS_ROOT) {
  const required = [
    ['cmaps', 'UniGB-UCS2-H.bcmap'],
    ['cmaps', 'UniGB-UTF16-H.bcmap'],
    ['cmaps', 'GBK-EUC-H.bcmap'],
    ['cmaps', 'Adobe-GB1-UCS2.bcmap'],
    ['cmaps', 'UniCNS-UTF16-H.bcmap'],
    ['cmaps', 'Adobe-CNS1-UCS2.bcmap'],
    ['standard_fonts', 'LiberationSans-Regular.ttf'],
    ['standard_fonts', 'FoxitSerif.pfb'],
    ['wasm', 'openjpeg.wasm'],
    ['iccs', 'CGATS001Compat-v2-micro.icc'],
  ];
  const missing = [];
  for (const [dir, file] of required) {
    if (!resolveAssetRequest(`${ASSETS_URL_PREFIX}${dir}/${file}`, assetsRoot)) {
      missing.push(`${dir}/${file}`);
    }
  }
  const cmapsDir = path.join(assetsRoot, 'cmaps');
  const cmapCount = fs.existsSync(cmapsDir)
    ? fs.readdirSync(cmapsDir).filter((f) => f.endsWith('.bcmap') && Boolean(resolveAssetRequest(`${ASSETS_URL_PREFIX}cmaps/${f}`, assetsRoot))).length
    : 0;
  const fontsDir = path.join(assetsRoot, 'standard_fonts');
  const stdFontCount = fs.existsSync(fontsDir)
    ? fs.readdirSync(fontsDir).filter((f) => FONT_EXTENSIONS.has(path.extname(f).toLowerCase()) && Boolean(resolveAssetRequest(`${ASSETS_URL_PREFIX}standard_fonts/${f}`, assetsRoot))).length
    : 0;
  return {
    ok: missing.length === 0 && cmapCount >= 160 && stdFontCount >= 14,
    missing,
    cmapCount,
    stdFontCount,
    assetsRoot,
  };
}
