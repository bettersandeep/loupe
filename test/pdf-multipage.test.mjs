// Integration test for multi-page PDF proofs.
// Headless Chrome prints two real 2-page brochures; the REAL production pdfEngine.ts and
// pixelDiff.ts (bundled with Vite's esbuild) run in real headless Chrome to extract copy per page
// and evaluate Lock Boxes (freeze zones) on page 2.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lightTable = path.join(repoRoot, 'static/light-table');

// One 960x540 landscape page per <section>. Page 2 has a stable header and a variable FDIC footer.
function brochureHtml({ page1, footer }) {
  return `<!doctype html><html><head><style>
    @page { size: 960px 540px; margin: 0; }
    html, body { margin: 0; padding: 0; font-family: Helvetica, Arial, sans-serif; color: #000; }
    section { position: relative; width: 960px; height: 540px; overflow: hidden; break-after: page; }
    section:last-child { break-after: auto; }
    .header { position: absolute; top: 24px; left: 48px; font: bold 34px Helvetica, Arial, sans-serif; }
    .footer { position: absolute; bottom: 24px; left: 48px; }
  </style></head><body>
    <section>${page1}</section>
    <section>
      <div class="header">NovaCard Pro - Card Benefits</div>
      <p style="position:absolute;top:220px;left:48px;font-size:22px;margin:0">Earn rewards on every purchase.</p>
      <div class="footer">${footer}</div>
    </section>
  </body></html>`;
}

const V1 = brochureHtml({
  page1: `<h1 style="margin:48px;font-size:44px">NovaCard Pro</h1><p style="margin:0 48px;font-size:36px;font-weight:bold">$59/mo</p>`,
  footer: `<span style="font:bold 22px Helvetica,Arial,sans-serif">*Subject to credit approval. Member FDIC. Equal Housing Lender.</span>`
});
const V2 = brochureHtml({
  page1: `<h1 style="margin:48px;font-size:44px">Guaranteed 0% Forever</h1><p style="margin:0 48px;font-size:36px;font-weight:bold">$59/mo</p>`,
  // Agency shrank and reworded the legal footer.
  footer: `<span style="font:9px Helvetica,Arial,sans-serif">*Subject to approval. FDIC.</span>`
});

// Lock Boxes in % of the page. Header box covers the top band, footer box the bottom band of page 2.
const ZONES = [
  { id: 'lock-header', label: 'Page 2 Header', owner: 'Brand', xPct: 2, yPct: 0, wPct: 96, hPct: 18, tolerancePct: 1.5, driftPct: 0, violated: false, baselineAttachmentId: 'v1' },
  { id: 'lock-fdic', label: 'Page 2 FDIC Footer', owner: 'Legal', xPct: 2, yPct: 84, wPct: 96, hPct: 14, tolerancePct: 1.5, driftPct: 0, violated: false, baselineAttachmentId: 'v1' }
];

function printPdf(tmp, name, html) {
  const htmlPath = path.join(tmp, `${name}.html`);
  const pdfPath = path.join(tmp, `${name}.pdf`);
  fs.writeFileSync(htmlPath, html);
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${path.join(tmp, `print-profile-${name}`)}`,
    '--no-pdf-header-footer',
    `--print-to-pdf=${pdfPath}`,
    `file://${htmlPath}`
  ], { stdio: 'ignore', timeout: 15000 });
  return fs.readFileSync(pdfPath);
}

async function bundleEngine() {
  const requireFromLightTable = createRequire(path.join(lightTable, 'package.json'));
  const esbuild = requireFromLightTable('esbuild');
  const bundle = await esbuild.build({
    // Both production modules, unmodified, in one browser bundle.
    stdin: {
      contents: "export * from './pdfEngine.ts'; export * from './pixelDiff.ts';",
      resolveDir: path.join(lightTable, 'src'),
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    plugins: [{
      // Vite-only `?url` worker import -> path served by the test server.
      name: 'vite-url-import',
      setup(build) {
        build.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: 'vite-url' }));
        build.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({ contents: 'export default "/pdf.worker.min.mjs";', loader: 'js' }));
      }
    }]
  });
  return {
    engineJs: bundle.outputFiles[0].text,
    workerJs: fs.readFileSync(requireFromLightTable.resolve('pdfjs-dist/build/pdf.worker.min.mjs'))
  };
}

// Browser-side script: renders pages via pdfEngine.ts, diffs page 2 via pixelDiff.ts, POSTs the result.
const PAGE = `<!doctype html><html><body><script type="module">
  import { renderPdfAttachment, loadImage, evaluateFreezeZones } from '/engine.js';
  const send = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) });
  try {
    const { v1, v2, zones } = await (await fetch('/input.json')).json();
    const v1p1 = await renderPdfAttachment(v1, 1);
    const v1p2 = await renderPdfAttachment(v1, 2);
    const v1OutOfRangeHigh = await renderPdfAttachment(v1, 99);
    const v1OutOfRangeLow = await renderPdfAttachment(v1, 0);
    const v2p1 = await renderPdfAttachment(v2, 1);
    const v2p2 = await renderPdfAttachment(v2, 2);
    const base = await loadImage(v1p2.imageDataUri);
    const active = await loadImage(v2p2.imageDataUri);
    const evaluated = evaluateFreezeZones(base, active, zones, false);
    // Control: the same page diffed against itself (as a different attachment) must be 0%.
    const selfDiff = evaluateFreezeZones(base, await loadImage(v1p2.imageDataUri), zones, false);
    const pick = (r) => ({ pageCount: r.pageCount, width: r.width, height: r.height, texts: r.blocks.map((b) => b.text) });
    await send({ ok: true, v1p1: pick(v1p1), v1p2: pick(v1p2), v1OutOfRangeHigh: pick(v1OutOfRangeHigh),
      v1OutOfRangeLow: pick(v1OutOfRangeLow), v2p1: pick(v2p1), v2p2: pick(v2p2),
      samePixels: v1p2.imageDataUri === v2p2.imageDataUri, evaluated, selfDiff });
  } catch (err) {
    await send({ ok: false, error: String((err && err.stack) || err) });
  }
</script></body></html>`;

test('Multi-page PDFs: page count, per-page copy extraction, and page-2 Lock Boxes (real pdfEngine.ts + pixelDiff.ts in headless Chrome)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-multipage-'));
  let server;
  let chrome;
  let result;
  try {
    // 1. Real 2-page PDFs from headless Chrome.
    const v1Pdf = printPdf(tmp, 'brochure_v1', V1);
    const v2Pdf = printPdf(tmp, 'brochure_v2', V2);
    for (const pdf of [v1Pdf, v2Pdf]) assert.equal(pdf.toString('latin1', 0, 5), '%PDF-');

    // 2. Bundle the production modules and serve everything over HTTP (module workers need http://).
    const { engineJs, workerJs } = await bundleEngine();
    const input = JSON.stringify({
      v1: `data:application/pdf;base64,${v1Pdf.toString('base64')}`,
      v2: `data:application/pdf;base64,${v2Pdf.toString('base64')}`,
      zones: ZONES
    });
    let resolveResult;
    const resultPromise = new Promise((resolve) => { resolveResult = resolve; });
    server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/result') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          res.end('ok');
          try {
            resolveResult(JSON.parse(body));
          } catch (err) {
            resolveResult({ ok: false, error: `Invalid JSON from browser: ${err.message}` });
          }
        });
        return;
      }
      const routes = {
        '/': ['text/html', PAGE],
        '/engine.js': ['text/javascript', engineJs],
        '/pdf.worker.min.mjs': ['text/javascript', workerJs],
        '/input.json': ['application/json', input]
      };
      const route = routes[req.url];
      if (!route) { res.statusCode = 404; res.end(); return; }
      res.setHeader('Content-Type', route[0]);
      res.end(route[1]);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    // 3. Real headless Chrome runs the page and POSTs back.
    chrome = spawn(CHROME, [
      '--headless=new',
      '--disable-gpu',
      `--user-data-dir=${path.join(tmp, 'render-profile')}`,
      `http://127.0.0.1:${server.address().port}/`
    ], { stdio: 'ignore' });
    let timer;
    result = await Promise.race([
      resultPromise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Chrome did not report within 18s')), 18000); })
    ]).finally(() => clearTimeout(timer));
  } finally {
    // Wait for Chrome to really exit before removing its profile dir, then stop the server.
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill();
      await exited;
    }
    if (server) { server.closeAllConnections(); server.close(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(tmp), false, 'temp dir must be removed after Chrome exits');

  assert.equal(result.ok, true, `browser run failed: ${result.error}`);
  console.log('Multipage result:', JSON.stringify(result));

  // Page counts.
  for (const key of ['v1p1', 'v1p2', 'v2p1', 'v2p2']) {
    assert.equal(result[key].pageCount, 2, `${key} must report pageCount 2`);
    assert.equal(result[key].width, 960, `${key} renders at 960px wide`);
    assert.equal(result[key].height, 540, `${key} renders at 540px high`);
  }

  // Per-page text extraction: each page returns only its own copy.
  assert.ok(result.v2p1.texts.includes('Guaranteed 0% Forever'), `v2 page 1 must contain the banned claim, got ${JSON.stringify(result.v2p1.texts)}`);
  assert.ok(result.v1p1.texts.includes('NovaCard Pro') && result.v1p1.texts.includes('$59/mo'), `v1 page 1: ${JSON.stringify(result.v1p1.texts)}`);
  assert.ok(!result.v1p1.texts.join(' ').includes('Guaranteed'), 'v1 page 1 must be clean');
  assert.ok(!result.v2p2.texts.join(' ').includes('Guaranteed'), 'page 2 must not leak page 1 copy');
  assert.ok(result.v1p2.texts.includes('NovaCard Pro - Card Benefits'));
  assert.ok(result.v1p2.texts.some((t) => t.includes('Member FDIC. Equal Housing Lender.')), `v1 page 2: ${JSON.stringify(result.v1p2.texts)}`);
  assert.ok(result.v2p2.texts.includes('*Subject to approval. FDIC.'), `v2 page 2: ${JSON.stringify(result.v2p2.texts)}`);

  // Out-of-range page numbers clamp cleanly to valid bounds.
  assert.deepEqual(result.v1OutOfRangeHigh.texts, result.v1p2.texts, 'page 99 must clamp to last page');
  assert.deepEqual(result.v1OutOfRangeLow.texts, result.v1p1.texts, 'page 0 must clamp to page 1');

  // Lock Boxes on page 2.
  assert.equal(result.samePixels, false, 'page 2 renders of v1 and v2 must differ');
  const header = result.evaluated.find((z) => z.id === 'lock-header');
  const fdic = result.evaluated.find((z) => z.id === 'lock-fdic');
  assert.ok(fdic.driftPct > 1.5, `FDIC footer drift must exceed 1.5%, got ${fdic.driftPct}%`);
  assert.equal(fdic.violated, true, 'FDIC footer Lock Box must be VIOLATED');
  assert.ok(header.driftPct <= 1.5, `header drift must stay within 1.5%, got ${header.driftPct}%`);
  assert.equal(header.violated, false, 'header Lock Box must stay VERIFIED');
  for (const z of result.selfDiff) {
    assert.equal(z.driftPct, 0, `self-diff of ${z.id} must be 0%`);
    assert.equal(z.violated, false);
  }
});
