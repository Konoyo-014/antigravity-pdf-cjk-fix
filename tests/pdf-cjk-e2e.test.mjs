import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import test from 'node:test';
import { connectCdpPipe } from '../src/cdp-pipe.mjs';
import { attachAntigravityController } from '../src/cdp-controller.mjs';
import { ASSETS_ROOT } from '../src/pdf-patch.mjs';
import { resolveAntigravityApp } from '../src/app-verify.mjs';

const CHROME_BIN =
  process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCRATCH_ROOT = path.join(os.homedir(), '.cache', 'antigravity-pdf-cjk-fix-test-e2e');

// 从真实 /Applications/Antigravity.app/Contents/Resources/bin/language_server 提取官方 pdf.js workers
function extractOfficialWorkers(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const lsBin = path.join(resolveAntigravityApp(), 'Contents', 'Resources', 'bin', 'language_server');
  const script = `
import io, pathlib, sys, zipfile
ls_path, out_dir = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
data = ls_path.read_bytes()
pos = 0
found = False
while True:
    i = data.find(b"PK\\x05\\x06", pos)
    if i == -1:
        break
    pos = i + 4
    cd_size = int.from_bytes(data[i+12:i+16], "little")
    cd_off = int.from_bytes(data[i+16:i+20], "little")
    if i >= cd_size and data[i-cd_size:i-cd_size+4] == b"PK\\x01\\x02":
        zstart = i - cd_size - cd_off
        if zstart >= 0 and data[zstart:zstart+4] == b"PK\\x03\\x04":
            zf = zipfile.ZipFile(io.BytesIO(data[zstart:i+22]))
            if "workers/pdfjs_loader.mjs" in zf.namelist():
                for name in ("workers/pdf.min.mjs", "workers/pdf.worker.mjs", "workers/pdfjs_loader.mjs"):
                    (out_dir / pathlib.Path(name).name).write_bytes(zf.read(name))
                found = True
                break
assert found, "Could not locate embedded pdf.js workers in language_server"
`;
  execFileSync('python3', ['-c', script, lsBin, outDir], { stdio: 'inherit' });
}

function buildCidPdf({ baseFont, encoding, registry, ordering, supplement, hexBytes }) {
  const stream = `BT /F1 24 Tf 50 700 Td <${hexBytes}> Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    `4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /${baseFont}-${encoding} /Encoding /${encoding} /DescendantFonts [5 0 R] >>\nendobj\n`,
    `5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /${baseFont} /CIDSystemInfo << /Registry (${registry}) /Ordering (${ordering}) /Supplement ${supplement} >> /FontDescriptor 7 0 R /DW 1000 >>\nendobj\n`,
    `6 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Type /FontDescriptor /FontName /${baseFont} /Flags 4 /FontBBox [-250 -250 1000 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 800 /StemV 80 >>\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function toUtf16BeHex(str) {
  return Array.from(str)
    .map((ch) => ch.codePointAt(0).toString(16).padStart(4, '0').toUpperCase())
    .join('');
}

function startFixtureServer(workersDir, pdfs) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><canvas id="c"></canvas><script>
window.electronNative = { minimize: () => {} };
window.extensions = { sendAuthorities: () => {} };
window.__renderPdf = async (pdfPath, loaderPath = '/workers/pdfjs_loader.mjs') => {
  const pdfjs = await new Promise((resolve, reject) => {
    window.__resolvePdfjs = resolve;
    const s = document.createElement('script');
    s.type = 'module';
    s.src = loaderPath + '?r=' + Math.random();
    s.onerror = () => reject(new Error('loader failed'));
    document.head.appendChild(s);
  });
  pdfjs.GlobalWorkerOptions.workerSrc = '/workers/pdf.worker.mjs';
  const buf = new Uint8Array(await (await fetch(pdfPath)).arrayBuffer());
  const pdf = await pdfjs.getDocument({ data: buf, useWorkerFetch: false }).promise;
  const page = await pdf.getPage(1);
  const tc = await page.getTextContent();
  const text = tc.items.map(i => i.str || '').join('');
  const cjkCount = (text.match(/[\\u4e00-\\u9fff]/g) || []).length;
  const vp = page.getViewport({ scale: 1.5 });
  const canvas = document.getElementById('c');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let nonWhite = 0;
  for (let i = 0; i < img.length; i += 4) {
    if (img[i] < 245 || img[i + 1] < 245 || img[i + 2] < 245) nonWhite++;
  }
  await pdf.destroy();
  return { cjkCount, nonWhite, textLen: text.length };
};
</script></body></html>`);
      return;
    }
    if (u.pathname === '/workers/pdfjs_loader_renamed.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      fs.createReadStream(path.join(workersDir, 'pdfjs_loader.mjs')).pipe(res);
      return;
    }
    if (u.pathname.startsWith('/workers/')) {
      const f = path.join(workersDir, path.basename(u.pathname));
      if (fs.existsSync(f)) {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        fs.createReadStream(f).pipe(res);
        return;
      }
    }
    if (u.pathname.startsWith('/pdfs/')) {
      const name = decodeURIComponent(u.pathname.slice('/pdfs/'.length));
      if (pdfs[name]) {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(pdfs[name]);
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

async function runBrowserMatrix(port, { withFix, loaderPath = '/workers/pdfjs_loader.mjs' }) {
  const profileDir = path.join(SCRATCH_ROOT, `profile_${withFix ? 'fix' : 'orig'}_${Date.now()}`);
  fs.mkdirSync(profileDir, { recursive: true });
  const chromeArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-pipe',
    `http://127.0.0.1:${port}/index.html`,
  ];
  const useArchArm64 = process.platform === 'darwin' && process.arch === 'arm64';
  const child = spawn(
    useArchArm64 ? '/usr/bin/arch' : CHROME_BIN,
    useArchArm64 ? ['-arm64', CHROME_BIN, ...chromeArgs] : chromeArgs,
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const exited = new Promise((r) => child.once('exit', r));
  const pipe = connectCdpPipe(child.stdio[3], child.stdio[4], { timeoutMs: 25000 });
  try {
    let pageSessionId = null;
    if (withFix) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Controller ready timeout')), 15000);
        const ctrl = attachAntigravityController({
          send: pipe.send,
          events: pipe.events,
          enablePdfFix: true,
          enableI18n: false,
          assetsRoot: ASSETS_ROOT,
          allowedHttpOrigin: `http://127.0.0.1:${port}`,
          onReady: () => {
            clearTimeout(timer);
            resolve();
          },
          onError: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        ctrl.start().catch(reject);
      });
      const { targetInfos } = await pipe.send('Target.getTargets');
      const target = targetInfos.find((t) => t.type === 'page' && t.url.includes(`:${port}/`));
      const attached = await pipe.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      pageSessionId = attached.sessionId;
    } else {
      let target;
      for (let i = 0; i < 40; i++) {
        const { targetInfos } = await pipe.send('Target.getTargets');
        target = targetInfos.find((t) => t.type === 'page' && t.url.includes(`:${port}/`));
        if (target) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(target, 'Page target not found');
      const attached = await pipe.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      pageSessionId = attached.sessionId;
      for (let i = 0; i < 40; i++) {
        const r = await pipe.send(
          'Runtime.evaluate',
          { expression: 'typeof window.__renderPdf === "function"', returnByValue: true },
          pageSessionId,
        );
        if (r.result.value === true) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const pdfList = [
      ['UniGB-UCS2-H', '/pdfs/unigb_ucs2.pdf', 9],
      ['UniGB-UTF16-H', '/pdfs/unigb_utf16.pdf', 8],
      ['GBK-EUC-H', '/pdfs/gbk_euc.pdf', 4],
      ['UniCNS-UTF16-H', '/pdfs/unicns_utf16.pdf', 8],
    ];
    const results = {};
    for (const [label, url, expectedCjk] of pdfList) {
      const ev = await pipe.send(
        'Runtime.evaluate',
        {
          expression: `window.__renderPdf(${JSON.stringify(url)}, ${JSON.stringify(loaderPath)})`,
          awaitPromise: true,
          returnByValue: true,
        },
        pageSessionId,
      );
      assert.equal(ev.exceptionDetails, undefined, `Exception on ${label}: ${JSON.stringify(ev.exceptionDetails)}`);
      results[label] = { ...ev.result.value, expectedCjk };
    }
    return results;
  } finally {
    pipe.close();
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

test('real official pdf.js 5.3.93 renders 0 CJK before fix and 100% CJK after primary + fallback hooks', async () => {
  const workersDir = path.join(SCRATCH_ROOT, 'workers');
  extractOfficialWorkers(workersDir);
  const pdfs = {
    'unigb_ucs2.pdf': buildCidPdf({
      baseFont: 'STSong-Light', encoding: 'UniGB-UCS2-H', registry: 'Adobe', ordering: 'GB1', supplement: 4,
      hexBytes: toUtf16BeHex('简体中文成绩单测试'),
    }),
    'unigb_utf16.pdf': buildCidPdf({
      baseFont: 'SimHei', encoding: 'UniGB-UTF16-H', registry: 'Adobe', ordering: 'GB1', supplement: 4,
      hexBytes: toUtf16BeHex('黑体编码渲染验证'),
    }),
    'gbk_euc.pdf': buildCidPdf({
      baseFont: 'SimSun', encoding: 'GBK-EUC-H', registry: 'Adobe', ordering: 'GB1', supplement: 4,
      hexBytes: 'C4E3BAC3D6D0CEC4',
    }),
    'unicns_utf16.pdf': buildCidPdf({
      baseFont: 'MSung-Light', encoding: 'UniCNS-UTF16-H', registry: 'Adobe', ordering: 'CNS1', supplement: 4,
      hexBytes: toUtf16BeHex('繁體中文測試驗證'),
    }),
  };
  const { server, port } = await startFixtureServer(workersDir, pdfs);
  try {
    const before = await runBrowserMatrix(port, { withFix: false });
    for (const [label, r] of Object.entries(before)) {
      assert.equal(r.cjkCount, 0, `${label} should fail CJK before fix`);
      assert.equal(r.nonWhite, 0, `${label} should render blank before fix`);
    }

    const afterPrimary = await runBrowserMatrix(port, { withFix: true });
    for (const [label, r] of Object.entries(afterPrimary)) {
      assert.equal(r.cjkCount, r.expectedCjk, `${label} primary fix CJK count mismatch`);
      assert.ok(r.nonWhite > 1000, `${label} primary fix rendered pixels too low: ${r.nonWhite}`);
    }

    // 即使未来官方更名 pdfjs_loader.mjs，主世界 __resolvePdfjs 降级钩子仍须生效
    const afterFallback = await runBrowserMatrix(port, {
      withFix: true,
      loaderPath: '/workers/pdfjs_loader_renamed.mjs',
    });
    for (const [label, r] of Object.entries(afterFallback)) {
      assert.equal(r.cjkCount, r.expectedCjk, `${label} fallback hook CJK count mismatch`);
      assert.ok(r.nonWhite > 1000, `${label} fallback hook rendered pixels too low: ${r.nonWhite}`);
    }
  } finally {
    server.close();
    fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  }
});
