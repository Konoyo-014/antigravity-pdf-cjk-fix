import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { launchAntigravityEnhanced } from '../src/launcher.mjs';
import { resolveAntigravityApp, verifyOfficialGoogleApp } from '../src/app-verify.mjs';

const SCRATCH_ROOT = path.join(os.homedir(), '.cache', 'antigravity-pdf-cjk-fix-test-live');

function extractOfficialWorkers(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const lsBin = path.join(resolveAntigravityApp(), 'Contents', 'Resources', 'bin', 'language_server');
  const script = `
import io, pathlib, sys, zipfile
ls_path, out_dir = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
data = ls_path.read_bytes()
pos = 0
while True:
    i = data.find(b"PK\\x05\\x06", pos)
    if i == -1:
        raise RuntimeError("web bundle zip not found")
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
                break
`;
  execFileSync('python3', ['-c', script, lsBin, outDir], { stdio: 'inherit' });
}

function buildChinesePdf(text) {
  const hex = Array.from(text)
    .map((ch) => ch.codePointAt(0).toString(16).padStart(4, '0').toUpperCase())
    .join('');
  const stream = `BT /F1 24 Tf 50 700 Td <${hex}> Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light-UniGB-UCS2-H /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 7 0 R /DW 1000 >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '7 0 obj\n<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1000 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 800 /StemV 80 >>\nendobj\n',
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

test('real signed Antigravity.app renders Chinese PDF and translates UI via --remote-debugging-pipe', async () => {
  const appPath = resolveAntigravityApp();
  verifyOfficialGoogleApp(appPath);

  const workersDir = path.join(SCRATCH_ROOT, 'workers');
  const userDataDir = path.join(SCRATCH_ROOT, 'isolated-userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  extractOfficialWorkers(workersDir);
  const samplePdf = buildChinesePdf('简体中文文档渲染测试已成功');

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <button id="btn-update">Check for Updates</button>
        <span id="lbl-open">Open workspace</span>
        <canvas id="pdf-canvas"></canvas>
        <script>
          // 模拟重启恢复已打开的 PDF 标签页：在页面首条脚本中立即启动 pdfjs_loader 加载（零延迟竞态压力测试）
          window.__earlyPdfPromise = (async () => {
            const pdfjs = await new Promise((resolve, reject) => {
              window.__resolvePdfjs = resolve;
              const s = document.createElement('script');
              s.type = 'module';
              s.src = '/workers/pdfjs_loader.mjs';
              s.onerror = () => reject(new Error('load pdfjs_loader failed'));
              document.head.appendChild(s);
            });
            pdfjs.GlobalWorkerOptions.workerSrc = '/workers/pdf.worker.mjs';
            const buf = new Uint8Array(await (await fetch('/sample.pdf')).arrayBuffer());
            const pdf = await pdfjs.getDocument({ data: buf, useWorkerFetch: false }).promise;
            const page = await pdf.getPage(1);
            const tc = await page.getTextContent();
            const text = tc.items.map(i => i.str || '').join('');
            const cjkCount = (text.match(/[\\u4e00-\\u9fff]/g) || []).length;
            const vp = page.getViewport({ scale: 1.5 });
            const canvas = document.getElementById('pdf-canvas');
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
            return { cjkCount, nonWhite };
          })();
          window.__verifyPdfInAntigravity = async () => {
            const pdfRes = await window.__earlyPdfPromise;
            return {
              hasRealPreload: typeof window.electronNative?.minimize === 'function',
              btnText: document.getElementById('btn-update').textContent,
              openText: document.getElementById('lbl-open').textContent,
              ...pdfRes,
            };
          };
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/sample.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(samplePdf);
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
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let verificationResult = null;
  let verifyError = null;
  try {
    await launchAntigravityEnhanced({
      appPath,
      extraArgs: [`--user-data-dir=${userDataDir}`],
      env: { ...process.env, DEV_URL: `http://127.0.0.1:${port}/` },
      enablePdfFix: true,
      enableI18n: true,
      allowedHttpOrigin: `http://127.0.0.1:${port}`,
      startupTimeoutMs: 30000,
      onReady: async ({ child, pipe, controller }) => {
        try {
          const [page] = controller.pages.values();
          assert.ok(page?.sessionId, 'Hub page sessionId missing');
          // 等待 DOM 翻译器首轮扫描生效
          await new Promise((r) => setTimeout(r, 400));
          const evalRes = await pipe.send(
            'Runtime.evaluate',
            {
              expression: 'window.__verifyPdfInAntigravity()',
              awaitPromise: true,
              returnByValue: true,
            },
            page.sessionId,
          );
          if (evalRes.exceptionDetails) {
            throw new Error(JSON.stringify(evalRes.exceptionDetails));
          }
          verificationResult = {
            ...evalRes.result.value,
            stats: { ...controller.stats },
          };
        } catch (err) {
          verifyError = err;
        } finally {
          child.kill('SIGTERM');
        }
      },
    });
  } finally {
    server.close();
    fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  }

  assert.equal(verifyError, null, `Live verification failed: ${verifyError?.message}`);
  assert.ok(verificationResult, 'Did not capture live verification result');
  assert.equal(verificationResult.hasRealPreload, true, 'Real Antigravity preload bridge not active');
  assert.equal(verificationResult.cjkCount, 13, `Expected 13 Chinese chars, got ${verificationResult.cjkCount}`);
  assert.ok(verificationResult.nonWhite > 2000, `Expected >2000 rendered pixels, got ${verificationResult.nonWhite}`);
  assert.notEqual(verificationResult.btnText, 'Check for Updates', 'UI button should be translated to Chinese');
  assert.ok(verificationResult.stats.loaderIntercepts >= 1);
  assert.ok(verificationResult.stats.assetIntercepts >= 1);

  // 确认测试结束后 Google 官方签名依然完整有效
  verifyOfficialGoogleApp(appPath);
});
