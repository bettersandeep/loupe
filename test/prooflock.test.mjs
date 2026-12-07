import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_BANNERS, DEMO_COPY_LAYERS } from '../src/demoAssets.js';
import {
  isProofAttachment,
  getProofAttachmentKind,
  normalizeCopyBlocks,
  extractAddedAttachmentNames,
  appendPinReply,
  collectLinkedIssueKeys,
  mapLinkedIssuesResponse,
  isGatedTransition,
  buildAdfDescription,
  validateIngestPayload,
  parseIngestAuth,
  parseRawIngestAuth,
  validateRawIngestFile,
  getRawIngestMime,
  verifyIngestToken,
  findUndersizedDisclaimers,
  MAX_INGEST_BYTES,
  validateWebhookUrl,
  maskWebhookUrl,
  buildAlertPayload,
  gateViolationSignature
} from '../src/proofHelpers.js';

// Pure test mirror of computeGate & brand-rule audit (zero Forge runtime dependency)
const DEFAULT_RULES = [
  {
    id: 'rule-no-guaranteed',
    pattern: 'guaranteed|100%\\s+risk[- ]?free|zero\\s+risk|forever\\s+free|0%\\s+forever'
  },
  {
    id: 'rule-apr-disclosure',
    requirePattern: 'member\\s+fdic|variable\\s+apr'
  },
  {
    id: 'rule-canonical-price',
    pattern: '\\$49\\s*/\\s*mo|\\$39\\s*/\\s*mo'
  }
];

function auditCopy(copyLayer) {
  const findings = [];
  const fullText = copyLayer.blocks.map((b) => b.text).join(' \n ');
  for (const r of DEFAULT_RULES) {
    if (r.pattern) {
      const rx = new RegExp(r.pattern, 'i');
      for (const b of copyLayer.blocks) {
        if (rx.test(b.text)) findings.push({ rule: r.id, text: b.text });
      }
    }
    if (r.requirePattern && !new RegExp(r.requirePattern, 'i').test(fullText)) {
      findings.push({ rule: r.id, text: 'missing' });
    }
  }
  return findings;
}

test('Demo assets contain valid base64 PNGs for v1, v2, v3', () => {
  for (const name of [
    'novacard_banner_v1.png',
    'novacard_banner_v2_agency.png',
    'novacard_banner_v3_fixed.png'
  ]) {
    const buf = Buffer.from(DEMO_BANNERS[name], 'base64');
    // PNG magic bytes: 89 50 4E 47
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
    assert.equal(buf[2], 0x4e);
    assert.equal(buf[3], 0x47);
    assert.ok(buf.length > 100000, `${name} should be crisp >100KB PNG`);
  }
});

test('Brand audit flags v2 banned claim & missing FDIC disclosure, passes v1 and v3', () => {
  const f1 = auditCopy(DEMO_COPY_LAYERS['novacard_banner_v1.png']);
  const f2 = auditCopy(DEMO_COPY_LAYERS['novacard_banner_v2_agency.png']);
  const f3 = auditCopy(DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png']);

  assert.equal(f1.length, 0, 'v1 baseline must have 0 brand violations');
  assert.equal(f2.length, 2, 'v2 agency edit must trigger banned claim + missing FDIC disclosure');
  assert.equal(f3.length, 0, 'v3 fixed version must have 0 brand violations');
});

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('Real PDF proof: Chrome prints a PDF, production pdfEngine.ts renders it to PNG and extracts its copy (Web Worker and CSP main-thread fallback)', async (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const lightTable = path.join(repoRoot, 'static/light-table');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-pdf-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Produce a real, valid PDF with headless Chrome (embedded font + ToUnicode map, like design exports).
  const claim = 'NovaCard Pro - Guaranteed 0% Forever';
  const htmlPath = path.join(tmp, 'proof.html');
  const pdfPath = path.join(tmp, 'proof.pdf');
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><body style="margin:48px;font:bold 32px Helvetica,Arial,sans-serif">${claim}</body></html>`
  );
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${path.join(tmp, 'print-profile')}`,
    '--no-pdf-header-footer',
    `--print-to-pdf=${pdfPath}`,
    `file://${htmlPath}`
  ], { stdio: 'ignore' });
  const pdfBytes = fs.readFileSync(pdfPath);
  assert.equal(pdfBytes.toString('latin1', 0, 5), '%PDF-', 'Chrome must emit a valid PDF');

  // 2. Bundle the production pdfEngine.ts (not a copy) with the esbuild that ships with Vite.
  //    The Vite-only `?url` worker import is mapped to a path served by the test server below.
  const requireFromLightTable = createRequire(path.join(lightTable, 'package.json'));
  const esbuild = requireFromLightTable('esbuild');
  const bundle = await esbuild.build({
    entryPoints: [path.join(lightTable, 'src/pdfEngine.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'vite-url-import',
      setup(build) {
        build.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: 'vite-url' }));
        build.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({ contents: 'export default "/pdf.worker.min.mjs";', loader: 'js' }));
      }
    }]
  });
  const engineJs = bundle.outputFiles[0].text;
  const workerJs = fs.readFileSync(requireFromLightTable.resolve('pdfjs-dist/build/pdf.worker.min.mjs'));

  // 3. Serve the page, engine, and worker over HTTP (Chrome blocks ES module workers on file://).
  //    The page POSTs its result back, so the test never depends on virtual-time guesses.
  const page = `<!doctype html><html><body><script type="module">
    import { renderPdfAttachment } from '/engine.js';
    const send = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) });
    try {
      const res = await renderPdfAttachment('data:application/pdf;base64,${pdfBytes.toString('base64')}');
      // Count dark pixels in the rendered PNG to prove glyphs were actually painted, not just a white page.
      const img = new Image();
      img.src = res.imageDataUri;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 200) dark++;
      await send({ ok: true, pageCount: res.pageCount, width: res.width, height: res.height,
        pngPrefix: res.imageDataUri.slice(0, 22), pngLength: res.imageDataUri.length, dark, blocks: res.blocks,
        mainThread: Boolean(globalThis.pdfjsWorker) });
    } catch (err) {
      await send({ ok: false, error: String(err && err.stack || err) });
    }
  </script></body></html>`;

  // Each Chrome run POSTs one result; resolvers are queued so runs can go one after another.
  const pendingResults = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/result') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { res.end('ok'); pendingResults.shift()?.(JSON.parse(body)); });
      return;
    }
    const routes = {
      '/': ['text/html', page],
      // Same page under a Jira-like strict CSP that forbids Web Workers: pdfEngine must fall back to the main thread.
      '/csp': ['text/html', page],
      '/engine.js': ['text/javascript', engineJs],
      '/pdf.worker.min.mjs': ['text/javascript', workerJs]
    };
    const route = routes[req.url];
    if (!route) { res.statusCode = 404; res.end(); return; }
    if (req.url === '/csp') res.setHeader('Content-Security-Policy', "worker-src 'none'; script-src 'self' 'unsafe-inline'");
    res.setHeader('Content-Type', route[0]);
    res.end(route[1]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const renderInChrome = async (urlPath) => {
    const resultPromise = new Promise((resolve) => { pendingResults.push(resolve); });
    const chrome = spawn(CHROME, [
      '--headless=new',
      '--disable-gpu',
      `--user-data-dir=${path.join(tmp, `render-profile${urlPath.replace('/', '-')}`)}`,
      `http://127.0.0.1:${server.address().port}${urlPath}`
    ], { stdio: 'ignore' });
    let timer;
    try {
      return await Promise.race([
        resultPromise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`pdfEngine did not report within 30s on ${urlPath}`)), 30000); })
      ]);
    } finally {
      clearTimeout(timer);
      // Wait for Chrome to really exit, so it stops writing its profile before the temp dir is removed.
      if (chrome.exitCode === null && chrome.signalCode === null) {
        const exited = new Promise((resolve) => chrome.once('exit', resolve));
        chrome.kill();
        await exited;
      }
    }
  };

  const result = await renderInChrome('/');
  const cspResult = await renderInChrome('/csp');

  assert.equal(cspResult.ok, true, `pdfEngine threw under worker-blocking CSP: ${cspResult.error}`);
  assert.equal(result.mainThread, false, 'without CSP, pdf.js must run in a real Web Worker');
  assert.equal(cspResult.mainThread, true, 'under worker-blocking CSP, pdf.js must run on the main thread');
  assert.deepEqual(
    { ...cspResult, pngLength: undefined, dark: undefined, mainThread: undefined },
    { ...result, pngLength: undefined, dark: undefined, mainThread: undefined },
    'main-thread fallback must produce the same page size and text blocks as the Web Worker path'
  );
  assert.ok(cspResult.dark > 500, `fallback PNG must contain painted glyphs (dark pixels: ${cspResult.dark})`);

  assert.equal(result.ok, true, `pdfEngine threw: ${result.error}`);
  console.log('PDF render:', JSON.stringify({ ...result, blocks: result.blocks.map((b) => b.text) }));
  assert.equal(result.pageCount, 1);
  assert.equal(result.pngPrefix, 'data:image/png;base64,');
  assert.ok(result.width >= 900 && result.height > result.width, `expected a portrait page ~960px wide, got ${result.width}x${result.height}`);
  assert.ok(result.dark > 500, `rendered PNG must contain painted glyphs (dark pixels: ${result.dark})`);
  const claimBlock = result.blocks.find((b) => b.text.includes('Guaranteed 0% Forever'));
  assert.ok(claimBlock, `text layer must contain the claim, got ${JSON.stringify(result.blocks)}`);
  assert.equal(claimBlock.text, claim, 'tokens on one line must be grouped into the exact claim');
  assert.ok(claimBlock.yPct < 20, 'claim sits near the top of the page');
});

test('Real browser HTML5 Canvas pixel-diff catches FDIC drift in v2 while Price Badge stays 0% and v3 passes 0%', () => {
  const tmpHtml = '/tmp/prooflock_pixeldiff_test.html';

  const html = `<!doctype html><html><body><pre id="out">RUNNING</pre><script>
  const B = ${JSON.stringify(DEMO_BANNERS)};
  const zones = [
    { id: 'fdic', xPct: 4.3, yPct: 84.4, wPct: 91.4, hPct: 11.4, tol: 1.5 },
    { id: 'price', xPct: 5.2, yPct: 55.2, wPct: 21.8, hPct: 14.6, tol: 1.5 }
  ];
  function load(b64) {
    return new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = 'data:image/png;base64,' + b64;
    });
  }
  function pixels(img) {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return { W: c.width, H: c.height, d: ctx.getImageData(0, 0, c.width, c.height).data };
  }
  function check(a, b) {
    return zones.map(z => {
      const x0 = Math.floor((z.xPct/100)*a.W), y0 = Math.floor((z.yPct/100)*a.H);
      const x1 = Math.ceil(((z.xPct+z.wPct)/100)*a.W), y1 = Math.ceil(((z.yPct+z.hPct)/100)*a.H);
      let tot = 0, chg = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * a.W + x) * 4;
          tot++;
          if (Math.abs(a.d[i]-b.d[i]) + Math.abs(a.d[i+1]-b.d[i+1]) + Math.abs(a.d[i+2]-b.d[i+2]) + Math.abs(a.d[i+3]-b.d[i+3]) > 36) chg++;
        }
      }
      const drift = Number(((chg / tot) * 100).toFixed(2));
      return { id: z.id, drift, violated: drift > z.tol };
    });
  }
  (async () => {
    const [i1, i2, i3] = await Promise.all([
      load(B['novacard_banner_v1.png']),
      load(B['novacard_banner_v2_agency.png']),
      load(B['novacard_banner_v3_fixed.png'])
    ]);
    const p1 = pixels(i1), p2 = pixels(i2), p3 = pixels(i3);
    const out = { v1_vs_v2: check(p1, p2), v1_vs_v3: check(p1, p3) };
    document.getElementById('out').textContent = 'RESULT_JSON:' + JSON.stringify(out);
  })();
  </script></body></html>`;

  fs.writeFileSync(tmpHtml, html, 'utf8');
  const dumped = execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--virtual-time-budget=3000',
    '--dump-dom',
    `file://${tmpHtml}`
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });

  const m = dumped.match(/RESULT_JSON:(\{[\s\S]*?\})</);
  assert.ok(m, 'Chrome pixel-diff test did not emit RESULT_JSON');
  const res = JSON.parse(m[1]);
  console.log('Measured real pixel drift:', JSON.stringify(res));

  const v2Fdic = res.v1_vs_v2.find((z) => z.id === 'fdic');
  const v2Price = res.v1_vs_v2.find((z) => z.id === 'price');
  const v3Fdic = res.v1_vs_v3.find((z) => z.id === 'fdic');
  const v3Price = res.v1_vs_v3.find((z) => z.id === 'price');

  assert.equal(v2Fdic.violated, true, `FDIC disclaimer MUST be violated in v2 (got ${v2Fdic.drift}%)`);
  assert.equal(v2Price.violated, false, `Price badge MUST remain untouched in v2 (got ${v2Price.drift}%)`);
  assert.equal(v3Fdic.violated, false, `FDIC disclaimer MUST pass in v3 (got ${v3Fdic.drift}%)`);
  assert.equal(v3Price.violated, false, `Price badge MUST pass in v3 (got ${v3Price.drift}%)`);
});

test('extractAddedAttachmentNames ignores missing/non-string toString and never yields function toString()', () => {
  const items = [
    { field: 'Attachment' }, // falls back to Object.prototype.toString!
    { field: 'Attachment', toString: null },
    { field: 'Attachment', toString: '' },
    { field: 'Attachment', toString: '   ' },
    { field: 'status', toString: 'Done' },
    { field: 'Attachment', toString: 'novacard_banner_v2.png' },
    { field: 'Attachment', toString: '  hero_v3.png  ' }
  ];

  const names = extractAddedAttachmentNames(items);
  assert.deepEqual(names, ['novacard_banner_v2.png', 'hero_v3.png']);
  for (const name of names) {
    assert.ok(!name.includes('function toString'), 'must never leak Object.prototype.toString');
  }

  // Deletion-only changelog (no own toString property) produces empty list
  assert.deepEqual(extractAddedAttachmentNames([{ field: 'Attachment', fromString: 'old.png' }]), []);
  assert.deepEqual(extractAddedAttachmentNames(null), []);
});

test('appendPinReply initializes replies array, preserves existing replies, and defaults author', () => {
  const initialPins = [
    { id: 'pin-1', title: 'Check footer', text: 'Footer shifted' },
    { id: 'pin-2', title: 'CTA color', text: 'Looks good', replies: [{ id: 'r0', author: 'Alex', text: 'Agreed', createdAt: '2026-01-01T00:00:00.000Z' }] }
  ];

  const step1 = appendPinReply(initialPins, {
    pinId: 'pin-1',
    text: '  Restoring FDIC footer in v3  ',
    now: '2026-02-01T12:00:00.000Z'
  });
  assert.equal(step1.reply.author, 'Reviewer');
  assert.equal(step1.reply.text, 'Restoring FDIC footer in v3');
  assert.equal(step1.reply.createdAt, '2026-02-01T12:00:00.000Z');
  assert.ok(typeof step1.reply.id === 'string' && step1.reply.id.length > 0);
  assert.equal(step1.pins[0].replies.length, 1);
  assert.deepEqual(step1.pins[0].replies[0], step1.reply);

  const step2 = appendPinReply(step1.pins, {
    pinId: 'pin-2',
    text: 'Shipping as-is',
    author: 'Maya (Brand Lead)',
    now: '2026-02-01T12:05:00.000Z'
  });
  assert.equal(step2.pins[1].replies.length, 2);
  assert.equal(step2.pins[1].replies[0].id, 'r0');
  assert.equal(step2.pins[1].replies[1].author, 'Maya (Brand Lead)');

  assert.throws(() => appendPinReply(initialPins, { pinId: 'missing', text: 'Hi' }), /not found/i);
  assert.throws(() => appendPinReply(initialPins, { pinId: 'pin-1', text: '   ' }), /required/i);
});

test('collectLinkedIssueKeys and mapLinkedIssuesResponse enrich unique linked tasks across pins and freezeZones', () => {
  assert.deepEqual(collectLinkedIssueKeys({ pins: [], freezeZones: [] }), []);

  const record = {
    pins: [
      { id: 'p1', linkedIssueKey: 'MKT-101' },
      { id: 'p2', linkedIssueKey: 'MKT-102' },
      { id: 'p3' }
    ],
    freezeZones: [
      { id: 'fz1', linkedIssueKey: 'MKT-101' }, // duplicate
      { id: 'fz2', linkedIssueKey: 'MKT-103' }
    ]
  };
  assert.deepEqual(collectLinkedIssueKeys(record), ['MKT-101', 'MKT-102', 'MKT-103']);

  const mapped = mapLinkedIssuesResponse([
    {
      key: 'MKT-101',
      fields: {
        summary: 'Restore FDIC footer',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        assignee: { displayName: 'Jordan Designer' }
      }
    },
    {
      key: 'MKT-102',
      fields: {
        summary: 'Remove guaranteed claim',
        status: { name: 'Done', statusCategory: { key: 'done' } },
        assignee: null
      }
    }
  ]);

  assert.deepEqual(mapped, {
    'MKT-101': {
      key: 'MKT-101',
      summary: 'Restore FDIC footer',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      assignee: 'Jordan Designer'
    },
    'MKT-102': {
      key: 'MKT-102',
      summary: 'Remove guaranteed claim',
      status: 'Done',
      statusCategory: 'done',
      assignee: null
    }
  });
});

test('isGatedTransition detects done category & approval/publish names, and buildAdfDescription emits valid ADF', () => {
  assert.equal(isGatedTransition({ transitionName: 'Start Work', toCategory: 'indeterminate' }), false);
  assert.equal(isGatedTransition({ transitionName: 'Ship It', toCategory: 'done' }), true);
  assert.equal(isGatedTransition({ transitionName: 'Approve & Publish', toCategory: 'indeterminate' }), true);
  assert.equal(isGatedTransition({ transitionName: 'Mark Complete' }), true);

  const adf = buildAdfDescription(['Line 1', '', null, 'Line 2']);
  assert.equal(adf.type, 'doc');
  assert.equal(adf.version, 1);
  assert.equal(adf.content.length, 2);
  assert.equal(adf.content[0].content[0].text, 'Line 1');
  assert.equal(adf.content[1].content[0].text, 'Line 2');
});

test('isProofAttachment accepts images and PDFs, classifies kind, and normalizes extracted PDF copy blocks', () => {
  assert.equal(isProofAttachment({ filename: 'banner.png', mimeType: 'image/png' }), true);
  assert.equal(isProofAttachment({ filename: 'deck_v1.pdf', mimeType: 'application/pdf' }), true);
  assert.equal(isProofAttachment({ filename: 'brochure.PDF', mimeType: 'application/octet-stream' }), true);
  assert.equal(isProofAttachment({ filename: 'export', mimeType: 'application/pdf' }), true);
  assert.equal(isProofAttachment({ filename: 'photo.webp', mimeType: '' }), true);
  assert.equal(isProofAttachment({ filename: 'notes.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), false);
  assert.equal(isProofAttachment({ filename: 'archive.zip', mimeType: 'application/zip' }), false);
  assert.equal(isProofAttachment(null), false);

  assert.equal(getProofAttachmentKind({ filename: 'deck.pdf', mimeType: 'application/pdf' }), 'pdf');
  assert.equal(getProofAttachmentKind({ filename: 'brochure.PDF', mimeType: 'application/octet-stream' }), 'pdf');
  assert.equal(getProofAttachmentKind({ filename: 'hero.png', mimeType: 'image/png' }), 'image');

  const normalized = normalizeCopyBlocks([
    { text: '  Guaranteed 0% APR forever  ', xPct: 48.26, yPct: 31.74 },
    { text: '   ', xPct: 10, yPct: 10 },
    { text: 'Member FDIC', xPct: -5, yPct: 120 }
  ]);
  assert.deepEqual(normalized, [
    { text: 'Guaranteed 0% APR forever', xPct: 48.3, yPct: 31.7 },
    { text: 'Member FDIC', xPct: 0, yPct: 100 }
  ]);
});

// ---------------------------------------------------------------------------
// Inbound ingest bridge (webtrigger) helpers
// ---------------------------------------------------------------------------

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const PDF_B64 = Buffer.from('%PDF-1.7\n%test\n', 'utf8').toString('base64');

function ingestBody(overrides = {}) {
  return {
    issueKey: 'mkt-12',
    token: 'body-token',
    filename: 'hero.png',
    mimeType: 'image/png',
    base64Data: PNG_B64,
    ...overrides
  };
}

test('validateIngestPayload accepts a valid PNG from a JSON string body (Figma text/plain path)', () => {
  const res = validateIngestPayload(JSON.stringify(ingestBody({ source: '  Figma Plugin  ' })), '');
  assert.equal(res.ok, true);
  assert.equal(res.value.issueKey, 'MKT-12', 'issueKey is upper-cased');
  assert.equal(res.value.token, 'body-token');
  assert.equal(res.value.filename, 'hero.png');
  assert.equal(res.value.mimeType, 'image/png');
  assert.equal(res.value.source, 'Figma Plugin');
  assert.equal(res.value.sizeBytes, 11);
  assert.equal(res.value.buffer[0], 0x89);
  assert.equal(res.value.copyBlocks, null, 'no copyBlocks field -> null');
});

test('validateIngestPayload accepts a PDF, infers mime from extension, and strips data-URL prefix', () => {
  const res = validateIngestPayload(
    ingestBody({ filename: 'Deck_v2.PDF', mimeType: undefined, base64Data: `data:application/pdf;base64,${PDF_B64}` }),
    ''
  );
  assert.equal(res.ok, true);
  assert.equal(res.value.mimeType, 'application/pdf');
  assert.equal(res.value.buffer.toString('utf8', 0, 5), '%PDF-');
  assert.equal(res.value.source, 'External Agency', 'default source');
});

test('validateIngestPayload normalizes image/jpg and sanitizes path / header-injection characters in filename', () => {
  const res = validateIngestPayload(
    ingestBody({ filename: '../../etc/ba"d\r\nname.jpg', mimeType: 'IMAGE/JPG' }),
    ''
  );
  assert.equal(res.ok, true);
  assert.equal(res.value.mimeType, 'image/jpeg');
  assert.equal(res.value.filename, 'ba_d__name.jpg');
});

test('validateIngestPayload extracts Bearer token from Authorization header and prefers it over body token', () => {
  for (const header of ['Bearer header-token', 'bearer   header-token  ', ['Bearer header-token']]) {
    const res = validateIngestPayload(ingestBody(), header);
    assert.equal(res.ok, true);
    assert.equal(res.value.token, 'header-token');
  }
  // Non-Bearer schemes are ignored and the body token is used instead.
  const basic = validateIngestPayload(ingestBody(), 'Basic abc123');
  assert.equal(basic.value.token, 'body-token');
  // Header-only token (no body token) works.
  const headerOnly = validateIngestPayload(ingestBody({ token: undefined }), 'Bearer only-header');
  assert.equal(headerOnly.value.token, 'only-header');
});

test('validateIngestPayload rejects missing token with 401', () => {
  for (const [body, header] of [
    [ingestBody({ token: undefined }), undefined],
    [ingestBody({ token: '   ' }), 'Bearer    '],
    [ingestBody({ token: 42 }), 'Basic abc']
  ]) {
    const res = validateIngestPayload(body, header);
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.match(res.error, /Missing ingest token/);
  }
});

test('validateIngestPayload rejects malformed or non-object bodies with 400', () => {
  for (const body of ['{not json', 'null', '[1,2]', null, undefined, 42, []]) {
    const res = validateIngestPayload(body, 'Bearer t');
    assert.equal(res.ok, false, `body ${JSON.stringify(body)} must be rejected`);
    assert.equal(res.status, 400);
  }
});

test('validateIngestPayload rejects invalid issueKey with 401 (auth step) and missing filename with 400', () => {
  for (const issueKey of [undefined, '', 'MKT', '12-MKT', 'MKT-', 'MKT-12; DROP', 7]) {
    const res = validateIngestPayload(ingestBody({ issueKey }), '');
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.match(res.error, /issueKey/);
  }
  for (const filename of [undefined, '', '   ', 'folder/']) {
    const res = validateIngestPayload(ingestBody({ filename }), '');
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.match(res.error, /filename is required/);
  }
});

test('validateIngestPayload rejects unsupported extensions, mime types, and extension/mime mismatch', () => {
  const noMime = (filename) => validateIngestPayload(ingestBody({ filename, mimeType: undefined }), '');
  for (const filename of ['payload.exe', 'hero.gif', 'hero.svg', 'hero.png.html', 'noext']) {
    const res = noMime(filename);
    assert.equal(res.ok, false, `${filename} must be rejected`);
    assert.equal(res.status, 400);
    assert.match(res.error, /Unsupported file type/);
  }

  const badMime = validateIngestPayload(ingestBody({ mimeType: 'image/svg+xml' }), '');
  assert.equal(badMime.status, 400);
  assert.match(badMime.error, /Unsupported mimeType/);

  const mismatch = validateIngestPayload(ingestBody({ filename: 'hero.png', mimeType: 'application/pdf' }), '');
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.error, /does not match/);
});

test('validateIngestPayload rejects missing, invalid, and oversized base64Data', () => {
  for (const base64Data of [undefined, '', '   ', 123]) {
    const res = validateIngestPayload(ingestBody({ base64Data }), '');
    assert.equal(res.status, 400);
    assert.match(res.error, /base64Data is required/);
  }
  for (const base64Data of ['@@@@', 'abcde', 'data:image/png;base64,', 'ab=c']) {
    const res = validateIngestPayload(ingestBody({ base64Data }), '');
    assert.equal(res.ok, false, `${base64Data} must be rejected`);
    assert.equal(res.status, 400);
  }

  assert.equal(MAX_INGEST_BYTES, 3 * 1024 * 1024, 'raw cap is 3 MB');
  const atLimit = Buffer.alloc(MAX_INGEST_BYTES, 1).toString('base64');
  assert.ok(atLimit.length < 4.1 * 1024 * 1024, 'base64 of 3 MB stays near 4 MB, under the 5 MB Forge payload limit');
  assert.equal(validateIngestPayload(ingestBody({ base64Data: atLimit }), '').ok, true, 'exactly 3 MB is allowed');

  const overLimit = Buffer.alloc(MAX_INGEST_BYTES + 1, 1).toString('base64');
  const res = validateIngestPayload(ingestBody({ base64Data: overLimit }), '');
  assert.equal(res.ok, false);
  assert.equal(res.status, 413);
  assert.match(res.error, /3 MB/);
});

test('validateIngestPayload normalizes copyBlocks (trim, drop empty, clamp, keep 0 edge, cap at 300)', () => {
  const res = validateIngestPayload(
    ingestBody({
      copyBlocks: [
        { text: '  Member FDIC  ', xPct: 0, yPct: 0, fontSize: 12 },
        { text: '', xPct: 10, yPct: 10 },
        { text: 42 },
        null,
        { text: 'Edge', xPct: 150, yPct: -20 },
        { text: 'No coords' },
        { text: 'Junk coords', xPct: 'abc', yPct: null }
      ]
    }),
    ''
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.value.copyBlocks, [
    { text: 'Member FDIC', xPct: 0, yPct: 0, fontSize: 12 },
    { text: 'Edge', xPct: 100, yPct: 0 },
    { text: 'No coords', xPct: 50, yPct: 50 },
    { text: 'Junk coords', xPct: 50, yPct: 50 }
  ]);

  const many = Array.from({ length: 350 }, (_, i) => ({ text: `t${i}`, xPct: 1, yPct: 1 }));
  assert.equal(validateIngestPayload(ingestBody({ copyBlocks: many }), '').value.copyBlocks.length, 300);
  assert.deepEqual(validateIngestPayload(ingestBody({ copyBlocks: [] }), '').value.copyBlocks, []);
  assert.equal(validateIngestPayload(ingestBody({ copyBlocks: 'nope' }), '').value.copyBlocks, null);
});

test('verifyIngestToken compares tokens safely (equal, unequal, different lengths, non-strings)', () => {
  const token = 'a'.repeat(48);
  assert.equal(verifyIngestToken(token, token), true);
  assert.equal(verifyIngestToken(`  ${token}  `, token), true, 'surrounding whitespace ignored');
  assert.equal(verifyIngestToken(token, `${token.slice(0, -1)}b`), false);
  // Different lengths must return false (not throw like raw crypto.timingSafeEqual would).
  assert.equal(verifyIngestToken('short', token), false);
  assert.equal(verifyIngestToken(token, 'short'), false);
  assert.equal(verifyIngestToken('Token', 'token'), false, 'case-sensitive');
  for (const [a, b] of [
    ['', ''],
    ['   ', '   '],
    [token, null],
    [token, undefined],
    [null, token],
    [undefined, undefined],
    [123, 123],
    [{ toString: () => token }, token]
  ]) {
    assert.equal(verifyIngestToken(a, b), false);
  }
});

// ---------------------------------------------------------------------------
// Production Forge modules bundled with stubbed @forge/api + @forge/kvs
// ---------------------------------------------------------------------------

// Bundles a real src/ file with esbuild (shipped with the light-table Vite app) and swaps the
// Forge SDKs for in-memory fakes driven by globalThis.__forgeMock, so the tests exercise the
// exact production code paths without the Forge runtime.
async function importWithForgeMocks(t, entry) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const esbuild = createRequire(path.join(repoRoot, 'static/light-table/package.json'))('esbuild');
  const mocks = {
    '@forge/api': `
      const client = () => ({
        requestJira: (...a) => globalThis.__forgeMock.requestJira(...a),
        requestConfluence: (...a) => globalThis.__forgeMock.requestConfluence(...a)
      });
      export const route = (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (i < vals.length ? vals[i] : ''), '');
      export const webTrigger = { getUrl: async () => 'https://example.test/hook' };
      export const fetch = (...a) => globalThis.__forgeMock.fetch(...a);
      export default { asApp: client, asUser: client };`,
    '@forge/resolver': `
      export default class Resolver {
        constructor() { this.defs = {}; }
        define(name, fn) { this.defs[name] = fn; }
        getDefinitions() { return this.defs; }
      }`,
    '@forge/kvs': `
      export const kvs = {
        get: async (k) => globalThis.__forgeMock.kvs.get(k),
        set: async (k, v) => { globalThis.__forgeMock.kvs.set(k, v); },
        delete: async (k) => { globalThis.__forgeMock.kvs.delete(k); },
        getSecret: async (k) => globalThis.__forgeMock.kvs.get('secret:' + k),
        setSecret: async (k, v) => { globalThis.__forgeMock.kvs.set('secret:' + k, v); },
        deleteSecret: async (k) => { globalThis.__forgeMock.kvs.delete('secret:' + k); }
      };`
  };
  const bundle = await esbuild.build({
    entryPoints: [path.join(repoRoot, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'forge-mocks',
      setup(build) {
        build.onResolve({ filter: /^@forge\/(api|kvs|resolver)$/ }, (args) => ({ path: args.path, namespace: 'forge-mock' }));
        build.onLoad({ filter: /.*/, namespace: 'forge-mock' }, (args) => ({ contents: mocks[args.path], loader: 'js' }));
      }
    }]
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-forge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'bundle.mjs');
  fs.writeFileSync(file, bundle.outputFiles[0].text);
  return import(file);
}

const jsonRes = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body)
});

test('parseIngestAuth returns 401 for missing token / bad issueKey before looking at filename or base64Data', () => {
  // Body has NO filename and junk base64: without auth we must still get 401, never 400.
  const unauthBody = { issueKey: 'MKT-12', base64Data: '@@@@' };
  for (const [body, header] of [
    [unauthBody, undefined],
    [JSON.stringify(unauthBody), 'Basic abc'],
    [{ ...unauthBody, issueKey: 'nope', token: 'tok' }, '']
  ]) {
    const auth = parseIngestAuth(body, header);
    assert.equal(auth.ok, false);
    assert.equal(auth.status, 401);
    const full = validateIngestPayload(body, header);
    assert.equal(full.status, 401, 'wrapper also authenticates before file validation');
  }
  const ok = parseIngestAuth(JSON.stringify(unauthBody), 'Bearer header-token');
  assert.equal(ok.ok, true);
  assert.equal(ok.value.issueKey, 'MKT-12');
  assert.equal(ok.value.token, 'header-token');
});

test('ingest webtrigger verifies the KVS token BEFORE filename/base64 validation (real handler)', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/ingest.js');
  const jiraCalls = [];
  globalThis.__forgeMock = {
    kvs: new Map([['ingest_token:MKT-12', 'real-token']]),
    requestJira: async (url) => { jiraCalls.push(url); return jsonRes(500); },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const post = (body, headers = {}) => handler({ method: 'POST', headers, body: JSON.stringify(body) });
  const noFile = { issueKey: 'MKT-12', base64Data: 'not base64!' };

  for (const [label, res] of [
    ['no token', await post(noFile)],
    ['wrong bearer token', await post(noFile, { Authorization: ['Bearer guess'] })],
    ['wrong body token', await post({ ...noFile, token: 'guess' })],
    ['invalid issueKey', await post({ ...noFile, issueKey: 'bad', token: 'real-token' })],
    ['token for an issue with no stored token', await post({ ...noFile, issueKey: 'MKT-99', token: 'real-token' })]
  ]) {
    assert.equal(res.statusCode, 401, `${label} must be 401, got ${res.statusCode}: ${res.body}`);
    assert.doesNotMatch(res.body, /filename|base64/, `${label} must not leak file validation errors`);
  }

  // Authenticated caller with the same bad file fields now gets the 400 validation error.
  const authed = await post(noFile, { authorization: 'Bearer real-token' });
  assert.equal(authed.statusCode, 400);
  assert.match(JSON.parse(authed.body).error, /filename is required/);
  assert.equal(jiraCalls.length, 0, 'no Jira upload is attempted for rejected requests');
});

test('getRawIngestMime detects raw binary Content-Types (ignoring params) and leaves JSON alone', () => {
  assert.equal(getRawIngestMime('image/png'), 'image/png');
  assert.equal(getRawIngestMime('IMAGE/JPG; charset=binary'), 'image/jpeg');
  assert.equal(getRawIngestMime(['image/jpeg']), 'image/jpeg');
  assert.equal(getRawIngestMime('image/webp'), 'image/webp');
  assert.equal(getRawIngestMime('image/gif'), 'image/gif');
  assert.equal(getRawIngestMime('application/pdf;foo=bar'), 'application/pdf');
  for (const ct of ['application/json', 'text/plain', 'image/svg+xml', 'application/octet-stream', '', undefined]) {
    assert.equal(getRawIngestMime(ct), '', `${ct} is not raw binary mode`);
  }
});

test('parseRawIngestAuth reads Bearer or X-ProofLock-Token plus X-ProofLock-Issue, else 401', () => {
  const ok = parseRawIngestAuth({ authorization: 'Bearer abc', tokenHeader: 'other', issueHeader: ' mkt-1 ' });
  assert.deepEqual(ok, { ok: true, value: { issueKey: 'MKT-1', token: 'abc' } });
  const viaHeader = parseRawIngestAuth({ authorization: 'Basic x', tokenHeader: ' tok ', issueHeader: 'MKT-1' });
  assert.equal(viaHeader.value.token, 'tok');
  for (const input of [
    {},
    { issueHeader: 'MKT-1' },
    { authorization: 'Bearer   ', tokenHeader: '  ', issueHeader: 'MKT-1' },
    { authorization: 'Bearer abc' },
    { authorization: 'Bearer abc', issueHeader: 'not-a-key' }
  ]) {
    const res = parseRawIngestAuth(input);
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
  }
});

test('validateRawIngestFile decodes Buffer, Uint8Array, base64 and latin1 bodies, defaults filename and source', () => {
  const png = Buffer.from(PNG_B64, 'base64');
  for (const [label, body, isBase64Encoded] of [
    ['Buffer', png, false],
    ['Uint8Array view', new Uint8Array([0, ...png, 0]).subarray(1, png.length + 1), false],
    ['ArrayBuffer', png.buffer.slice(png.byteOffset, png.byteOffset + png.length), false],
    ['base64 string', PNG_B64, true],
    ['latin1 string', png.toString('latin1'), false]
  ]) {
    const res = validateRawIngestFile({ body, isBase64Encoded, mimeType: 'image/png' });
    assert.equal(res.ok, true, label);
    assert.deepEqual(res.value.buffer, png, `${label} keeps exact bytes`);
    assert.equal(res.value.filename, 'proof_upload.png');
    assert.equal(res.value.source, 'binary-webhook');
    assert.equal(res.value.copyBlocks, null);
  }

  const pdf = validateRawIngestFile({
    body: PDF_B64, isBase64Encoded: true, mimeType: 'application/pdf',
    filename: '../../x/bro"chure\r\n.pdf', source: '  zapier  '
  });
  assert.equal(pdf.value.filename, 'bro_chure__.pdf');
  assert.equal(pdf.value.source, 'zapier');
  assert.equal(validateRawIngestFile({ body: png, mimeType: 'image/gif' }).value.filename, 'proof_upload.gif');
  assert.equal(validateRawIngestFile({ body: png, mimeType: 'image/jpeg', filename: 'hero.JPEG' }).value.filename, 'hero.JPEG');
  assert.equal(validateRawIngestFile({ body: png, mimeType: 'image/png', filename: 'campaign_v2' }).value.filename, 'campaign_v2.png');

  const mismatch = validateRawIngestFile({ body: png, mimeType: 'image/png', filename: 'deck.pdf' });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.error, /does not match/);
  for (const body of [undefined, null, '', Buffer.alloc(0), {}]) {
    assert.equal(validateRawIngestFile({ body, mimeType: 'image/png' }).status, 400);
  }
  assert.equal(validateRawIngestFile({ body: png, mimeType: 'text/html' }).status, 400);
  assert.equal(validateRawIngestFile({ body: Buffer.alloc(MAX_INGEST_BYTES), mimeType: 'image/png' }).ok, true, 'exactly 3 MB is allowed');
  const big = validateRawIngestFile({ body: Buffer.alloc(MAX_INGEST_BYTES + 1), mimeType: 'image/png' });
  assert.equal(big.status, 413);
});

test('raw binary ingest: auth-first 401, 413 over 3 MB, exact bytes uploaded, source in auditLog (real handler)', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/ingest.js');
  const uploads = [];
  const kvsMap = new Map([['ingest_token:MKT-1', 'real-token']]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).endsWith('/attachments')) {
        uploads.push({ url, opts });
        return jsonRes(200, [{ id: `att-${uploads.length}` }]);
      }
      return jsonRes(200);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const png = Buffer.from(PNG_B64, 'base64');
  const pdf = Buffer.from(PDF_B64, 'base64');
  const tooBig = Buffer.alloc(MAX_INGEST_BYTES + 1, 1);
  const post = (headers, body, extra = {}) => handler({ method: 'POST', headers, body, ...extra });

  // OPTIONS advertises the raw binary headers.
  const pre = await handler({ method: 'OPTIONS' });
  assert.match(pre.headers['Access-Control-Allow-Headers'][0], /X-ProofLock-Token, X-ProofLock-Issue, X-ProofLock-Filename, X-ProofLock-Source/);

  // Auth-first: no / wrong token or bad issue is 401, even with an empty or oversized body.
  for (const [label, headers, body] of [
    ['no token, empty body', { 'content-type': ['image/png'], 'x-prooflock-issue': ['MKT-1'] }, ''],
    ['no token, oversized body', { 'content-type': ['image/png'], 'x-prooflock-issue': ['MKT-1'] }, tooBig],
    ['wrong bearer, oversized', { 'content-type': ['image/png'], 'x-prooflock-issue': ['MKT-1'], authorization: ['Bearer guess'] }, tooBig],
    ['wrong X-ProofLock-Token, empty', { 'Content-Type': 'application/pdf', 'X-ProofLock-Issue': 'MKT-1', 'X-ProofLock-Token': 'guess' }, undefined],
    ['missing issue header', { 'content-type': ['image/png'], authorization: ['Bearer real-token'] }, png],
    ['issue with no stored token', { 'content-type': ['image/png'], 'x-prooflock-issue': ['MKT-9'], authorization: ['Bearer real-token'] }, tooBig]
  ]) {
    const res = await post(headers, body);
    assert.equal(res.statusCode, 401, `${label} must be 401, got ${res.statusCode}: ${res.body}`);
  }
  assert.equal(uploads.length, 0);

  // Authenticated but oversized -> 413; authenticated but empty -> 400.
  const authed = { 'content-type': ['image/png'], 'x-prooflock-issue': ['MKT-1'], authorization: ['Bearer real-token'] };
  assert.equal((await post(authed, tooBig)).statusCode, 413);
  assert.equal((await post(authed, tooBig.toString('base64'), { isBase64Encoded: true })).statusCode, 413);
  assert.equal((await post(authed, '')).statusCode, 400);
  assert.equal(uploads.length, 0);

  // Valid PNG as a Buffer, PDF as a Forge isBase64Encoded string (token via X-ProofLock-Token).
  const fileBytes = (opts) => {
    const body = opts.body;
    const start = body.indexOf('\r\n\r\n') + 4;
    const end = body.lastIndexOf(Buffer.from('\r\n--'));
    return body.subarray(start, end);
  };
  const cases = [
    {
      headers: { ...authed, 'x-prooflock-filename': ['campaign_v2.png'], 'x-prooflock-source': ['zapier'] },
      body: png, extra: {}, bytes: png, filename: 'campaign_v2.png', mime: 'image/png', source: 'zapier'
    },
    {
      headers: { 'Content-Type': 'application/pdf; charset=binary', 'X-ProofLock-Issue': 'mkt-1', 'X-ProofLock-Token': 'real-token' },
      body: PDF_B64, extra: { isBase64Encoded: true }, bytes: pdf, filename: 'proof_upload.pdf', mime: 'application/pdf', source: 'binary-webhook'
    },
    {
      headers: { ...authed, 'x-prooflock-filename': ['brochure.png'], 'x-prooflock-source': ['github'] },
      body: PNG_B64, extra: { isBase64Encoded: true }, bytes: png, filename: 'brochure.png', mime: 'image/png', source: 'github'
    }
  ];
  for (const [i, c] of cases.entries()) {
    const res = await post(c.headers, c.body, c.extra);
    assert.equal(res.statusCode, 200, res.body);
    const out = JSON.parse(res.body);
    assert.equal(out.issueKey, 'MKT-1');
    assert.equal(out.filename, c.filename);
    assert.equal(out.attachmentId, `att-${i + 1}`);
    const up = uploads[i];
    assert.match(String(up.url), /\/issue\/MKT-1\/attachments$/);
    assert.deepEqual(fileBytes(up.opts), c.bytes, 'exact bytes reach Jira');
    const head = up.opts.body.toString('latin1', 0, 300);
    assert.match(head, new RegExp(`filename="${c.filename}"`));
    assert.match(head, new RegExp(`Content-Type: ${c.mime}`));
    const record = kvsMap.get('proof:MKT-1');
    assert.equal(record.activeAttachmentId, `att-${i + 1}`);
    assert.equal(record.auditLog[0].action, 'INGESTED_EXTERNAL');
    assert.equal(record.auditLog[0].actor, c.source);
    assert.match(record.auditLog[0].detail, new RegExp(`from ${c.source}`));
  }
  assert.equal(kvsMap.get('proof:MKT-1').baselineAttachmentId, 'att-1');

  // JSON + base64 still works unchanged next to raw mode.
  const json = await post(
    { 'content-type': ['application/json'] },
    JSON.stringify({ issueKey: 'MKT-1', token: 'real-token', filename: 'hero.png', base64Data: PNG_B64 })
  );
  assert.equal(json.statusCode, 200, json.body);
  assert.deepEqual(fileBytes(uploads.at(-1).opts), png);
  assert.equal(kvsMap.get('proof:MKT-1').auditLog[0].actor, 'External Agency');
});

test('normalizeCopyBlocks keeps positive numeric fontSize and drops non-numeric, zero, or negative values', () => {
  const out = normalizeCopyBlocks([
    { text: 'A', xPct: 1, yPct: 1, fontSize: 8.5 },
    { text: 'B', xPct: 1, yPct: 1, fontSize: 11.236 },
    { text: 'C', xPct: 1, yPct: 1, fontSize: '8' },
    { text: 'D', xPct: 1, yPct: 1, fontSize: -4 },
    { text: 'E', xPct: 1, yPct: 1, fontSize: 0 },
    { text: 'F', xPct: 1, yPct: 1, fontSize: NaN },
    { text: 'G', xPct: 1, yPct: 1, fontSize: Infinity },
    { text: 'H', xPct: 1, yPct: 1, fontSize: null },
    { text: 'I', xPct: 1, yPct: 1 }
  ]);
  assert.equal(out[0].fontSize, 8.5);
  assert.equal(out[1].fontSize, 11.24, 'rounded to 2 decimals');
  for (const b of out.slice(2)) {
    assert.equal('fontSize' in b, false, `${b.text} must not carry a fontSize`);
  }
});

test('findUndersizedDisclaimers flags only disclaimer-like copy with 0 < fontSize < 11, pinned at the block', () => {
  const findings = findUndersizedDisclaimers([
    { text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 92, fontSize: 8.5 },
    { text: 'Offer subject to approval', xPct: 20, yPct: 80, fontSize: 10.99 },
    { text: 'See Terms & Conditions', xPct: 70, yPct: 95, fontSize: 11 },
    { text: 'Legal disclaimer', xPct: 10, yPct: 10 },
    { text: 'NovaCard Pro', xPct: 40, yPct: 20, fontSize: 6 },
    { text: 'Rapid approval', xPct: 40, yPct: 30, fontSize: 6 }
  ]);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((f) => [f.xPct, f.yPct]), [[50, 92], [20, 80]]);
  assert.equal(findings[0].ruleName, 'Minimum Legal Disclaimer Font Size (11px)');
  assert.equal(findings[0].severity, 'blocker');
  assert.equal(findings[0].matchedText, 'Disclaimer font size is 8.5px, below the 11px minimum legibility rule');
  assert.deepEqual(findUndersizedDisclaimers(null), []);
});

test('runDeterministicBrandAudit pins a Compliance Blocker on an 8.5px disclaimer and blocks the gate (real storage.js)', async (t) => {
  const { runDeterministicBrandAudit } = await importWithForgeMocks(t, 'src/storage.js');
  const kvsMap = new Map([[
    'proof:MKT-7',
    {
      issueKey: 'MKT-7',
      activeAttachmentId: 'att-1',
      copyLayers: {
        'att-1': {
          blocks: [
            { text: 'NovaCard Pro - $59/mo', xPct: 30, yPct: 40, fontSize: 48 },
            { text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 92, fontSize: 8.5 }
          ]
        }
      }
    }
  ]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const result = await runDeterministicBrandAudit('MKT-7', { useApp: true });
  assert.equal(result.findingCount, 1, JSON.stringify(result.findings));
  const [finding] = result.findings;
  assert.equal(finding.ruleId, 'rule-min-disclaimer-font-size');
  assert.match(finding.matchedText, /8\.5px, below the 11px minimum/);

  const saved = kvsMap.get('proof:MKT-7');
  const pin = saved.pins.find((p) => p.title === 'Minimum Legal Disclaimer Font Size (11px)');
  assert.ok(pin, 'a Rovo pin is created for the finding');
  assert.equal(pin.xPct, 50);
  assert.equal(pin.yPct, 92);
  assert.equal(pin.severity, 'blocker');
  assert.equal(result.gate.allowed, false);
  assert.equal(result.gate.blockerPinCount, 1);
});

// ---------------------------------------------------------------------------
// Clean-room judge edge cases: empty site, no Confluence, Rovo robustness
// ---------------------------------------------------------------------------

test('listProjectProofs on a 0-issue site discovers a creatable project via /project/search (real index.js)', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const calls = [];
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async (url) => {
      calls.push(url);
      if (url.startsWith('/rest/api/3/search/jql')) return jsonRes(200, { issues: [] });
      if (url.startsWith('/rest/api/3/project/search')) {
        return jsonRes(200, { values: [{ key: 'HELP', projectTypeKey: 'service_desk' }, { key: 'TMP', projectTypeKey: 'software' }] });
      }
      return jsonRes(404);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const res = await handler.listProjectProofs({ payload: {}, context: {} });
  assert.equal(res.projectKey, 'TMP', 'non-service-desk project preferred');
  assert.deepEqual(res.items, []);
  const jql = decodeURIComponent(calls.find((u) => u.startsWith('/rest/api/3/search/jql')));
  assert.match(jql, /jql=updated >= -3650d ORDER BY/, 'site-wide JQL must be bounded for /search/jql');
  assert.match(calls.find((u) => u.startsWith('/rest/api/3/project/search')), /action=create/);
});

test('listProjectProofs returns projectKey null (no throw) when JQL and project search both fail', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async (url) => {
      if (url.startsWith('/rest/api/3/project/search')) throw new Error('network down');
      return jsonRes(400, { errorMessages: ['Unbounded JQL'] });
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });
  const res = await handler.listProjectProofs({ payload: {}, context: {} });
  assert.deepEqual(res, { projectKey: null, items: [] });
});

test('seedConfluenceBrandGuide never throws when Confluence is absent (404 / 401 / thrown) and names the built-in rules', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  t.after(() => { delete globalThis.__forgeMock; });
  for (const confluence of [async () => jsonRes(404), async () => jsonRes(401), async () => { throw new Error('No Confluence'); }]) {
    globalThis.__forgeMock = { kvs: new Map(), requestJira: async () => jsonRes(204), requestConfluence: confluence };
    const res = await handler.seedConfluenceBrandGuide({ payload: {}, context: {} });
    assert.equal(res.ok, false);
    assert.equal(res.fallback, true);
    assert.match(res.error, /Using Built-in NovaCard Brand & Compliance Rules/);
  }
});

test('runBrandAudit without Confluence falls back to built-in rules and still flags v2 copy (real index.js)', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([['proof:MKT-3', {
    issueKey: 'MKT-3',
    activeAttachmentId: 'a2',
    copyLayers: { a2: DEMO_COPY_LAYERS['novacard_banner_v2_agency.png'] }
  }]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => { throw new Error('Confluence not installed'); }
  };
  t.after(() => { delete globalThis.__forgeMock; });
  const res = await handler.runBrandAudit({ payload: { issueKey: 'MKT-3' }, context: {} });
  assert.equal(res.ok, true);
  assert.equal(res.result.guidelineSource, 'Built-in NovaCard Brand & Compliance Rules');
  assert.ok(res.result.findingCount > 0);
  assert.equal(res.record.gate.allowed, false);
});

test('Rovo actions: key normalization, 0-attachment issue, missing key, and no unhandled throws (real rovo.js)', async (t) => {
  const rovo = await importWithForgeMocks(t, 'src/rovo.js');
  const kvsMap = new Map();
  globalThis.__forgeMock = { kvs: kvsMap, requestJira: async () => jsonRes(204), requestConfluence: async () => jsonRes(404) };
  t.after(() => { delete globalThis.__forgeMock; });

  // Key extraction from every payload shape, normalized to upper case.
  assert.equal(rovo.extractIssueKey({ issueKey: ' mkt-1 ' }), 'MKT-1');
  assert.equal(rovo.extractIssueKey({ inputs: { issueKey: 'MKT-2' } }), 'MKT-2');
  assert.equal(rovo.extractIssueKey({ context: { jira: { issueKey: 'MKT-3' } } }), 'MKT-3');
  assert.equal(rovo.extractIssueKey({ issueKey: 'not a key' }), null);

  for (const action of ['checkFreezeZones', 'auditBrandGuidelines', 'approveProofCertificate']) {
    const missing = await rovo[action]({});
    assert.equal(missing.ok, false);
    assert.match(missing.error, /issueKey/);
  }

  // Issue with no KVS record and no attachments.
  const check = await rovo.checkFreezeZones({ issueKey: 'mkt-9' });
  assert.equal(check.ok, true);
  assert.equal(check.issueKey, 'MKT-9');
  assert.equal(check.freezeZoneCount, 0);
  assert.deepEqual(check.openBlockerPins, []);

  const audit = await rovo.auditBrandGuidelines({ issueKey: 'MKT-9' });
  assert.equal(audit.ok, true);
  assert.equal(audit.findingCount, 0);
  assert.equal(audit.audited, false);
  assert.match(audit.message, /No creative copy layers/);

  const approve = await rovo.approveProofCertificate({ issueKey: 'MKT-9' });
  assert.equal(approve.ok, false, 'an issue with no proof must not be certified');
  assert.match(approve.error, /No proof found on MKT-9/);
  assert.equal(kvsMap.has('proof:MKT-9'), false, 'read-only paths do not create records');

  // Storage failure surfaces as a JSON error, not a throw.
  globalThis.__forgeMock.kvs = { get: () => { throw new Error('KVS unavailable'); }, set: () => {} };
  const broken = await rovo.checkFreezeZones({ issueKey: 'MKT-9' });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /KVS unavailable/);
});

// ---------------------------------------------------------------------------
// Slack / Microsoft Teams webhook alerts
// ---------------------------------------------------------------------------

const SLACK_URL = 'https://hooks.slack.com/services/T0001ABCD/B0002EFGH/abcdefSECRET123';
const TEAMS_URL = 'https://contoso.webhook.office.com/webhookb2/1111-aaaa@2222-bbbb/IncomingWebhook/3333cccc/4444-dddd/SIGSECRET';
const LOGIC_URL = 'https://prod-01.westus.logic.azure.com:443/workflows/abc123/triggers/manual/paths/invoke?api-version=2016-06-01&sig=SECRETSIG';
const GCHAT_URL = 'https://chat.googleapis.com/v1/spaces/AAAAbCdEfGh/messages?key=AIzaSECRETKEY&token=SECRETTOKEN%3D';

test('validateWebhookUrl accepts only Slack and Teams webhook hosts', () => {
  assert.deepEqual(validateWebhookUrl(`  ${SLACK_URL}  `), { ok: true, provider: 'slack', url: SLACK_URL });
  assert.equal(validateWebhookUrl(TEAMS_URL).provider, 'teams');
  const logic = validateWebhookUrl(LOGIC_URL);
  assert.equal(logic.ok, true, 'explicit default port 443 is normalized away');
  assert.equal(logic.provider, 'teams');
  assert.doesNotMatch(logic.url, /:443/);

  for (const bad of [
    undefined, null, 42, '', '   ', 'not a url',
    'http://hooks.slack.com/services/T/B/X',               // plain http
    'https://hooks.slack.com/',                            // no /services/ path
    'https://hooks.slack.com/api/chat.postMessage',        // wrong Slack path
    'https://hooks.slack.com.evil.com/services/T/B/X',     // suffix trick
    'https://evil.com/services/T/B/X#hooks.slack.com',     // fragment trick
    'https://hooks.slack.com@evil.com/services/T/B/X',     // userinfo trick (host = evil.com)
    'https://user:pw@hooks.slack.com/services/T/B/X',      // credentials
    'https://hooks.slack.com:8443/services/T/B/X',         // custom port
    'https://webhook.office.com/webhookb2/x',              // no tenant subdomain
    'https://evilwebhook.office.com/x',                    // not a real subdomain boundary
    'https://contoso.webhook.office.com.evil.com/x',
    'https://contoso.webhook.office.com/',                 // missing path
    'https://localhost/services/T/B/X',
    'https://127.0.0.1/services/T/B/X',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/services/T/B/X',
    'https://[::1]/services/T/B/X',
    'file:///etc/passwd',
    'javascript:alert(1)',
    `${SLACK_URL}${'a'.repeat(2100)}`
  ]) {
    const res = validateWebhookUrl(bad);
    assert.equal(res.ok, false, `${String(bad).slice(0, 80)} must be rejected`);
    assert.equal(typeof res.error, 'string');
    assert.equal(res.url, undefined);
  }
});

test('maskWebhookUrl hides the secret path segment and query string', () => {
  assert.equal(maskWebhookUrl(SLACK_URL), 'https://hooks.slack.com/services/T00.../B00.../****');
  const teams = maskWebhookUrl(TEAMS_URL);
  assert.match(teams, /^https:\/\/contoso\.webhook\.office\.com\/webhookb2\//);
  assert.ok(teams.endsWith('/****'));
  assert.doesNotMatch(teams, /SIGSECRET|1111-aaaa/);
  const logic = maskWebhookUrl(LOGIC_URL);
  assert.ok(logic.endsWith('?****'));
  assert.doesNotMatch(logic, /SECRETSIG/);
  assert.equal(maskWebhookUrl('junk'), '');
  assert.equal(maskWebhookUrl(undefined), '');
});

test('buildAlertPayload emits Slack Block Kit and a Teams Adaptive Card', () => {
  const input = {
    issueKey: 'MKT-12',
    summary: 'Spring <promo> & banner',
    gate: { allowed: false, blockerPinCount: 2, summary: 'Blocked: 1 Lock Box violation(s).' },
    violatedZones: [{ label: 'FDIC Disclaimer', driftPct: 4.25 }],
    siteUrl: 'https://acme.atlassian.net/'
  };

  const slack = buildAlertPayload({ ...input, provider: 'slack' });
  assert.match(slack.text, /PROOFLOCK Blocked: MKT-12/);
  assert.equal(slack.blocks[0].type, 'header');
  assert.equal(slack.blocks[0].text.type, 'plain_text');
  assert.equal(slack.blocks[0].text.text, 'PROOFLOCK Blocked: MKT-12');
  const fields = slack.blocks[1].fields.map((f) => f.text).join('\n');
  assert.match(fields, /<https:\/\/acme\.atlassian\.net\/browse\/MKT-12\|MKT-12>/);
  assert.match(fields, /\*Open blocker pins\*\n2/);
  const all = JSON.stringify(slack.blocks);
  assert.match(all, /Spring &lt;promo&gt; &amp; banner/, 'mrkdwn is escaped');
  assert.match(all, /FDIC Disclaimer \(4\.3% drift\)/);
  assert.equal(slack.blocks.at(-1).type, 'context');

  const teams = buildAlertPayload({ ...input, provider: 'teams', isTest: true });
  assert.equal(teams.type, 'message');
  assert.equal(teams.attachments.length, 1);
  assert.equal(teams.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  const card = teams.attachments[0].content;
  assert.equal(card.type, 'AdaptiveCard');
  assert.equal(card.version, '1.4');
  assert.equal(card.body[0].text, '[Test] PROOFLOCK Blocked: MKT-12');
  assert.equal(card.body[0].color, 'Attention');
  assert.deepEqual(card.body[1].facts.find((f) => f.title === 'Open blocker pins'), { title: 'Open blocker pins', value: '2' });
  assert.match(JSON.stringify(card.body), /FDIC Disclaimer \(4\.3% drift\)/);
  assert.deepEqual(card.actions, [{ type: 'Action.OpenUrl', title: 'Open in Jira', url: 'https://acme.atlassian.net/browse/MKT-12' }]);

  const noSite = buildAlertPayload({ ...input, provider: 'teams', siteUrl: 'javascript:alert(1)' });
  assert.equal(noSite.attachments[0].content.actions, undefined, 'non-https siteUrl is never linked');
  assert.throws(() => buildAlertPayload({ ...input, provider: 'discord' }), /Unsupported webhook provider/);
});

test('validateWebhookUrl accepts Google Chat space webhooks and rejects lookalikes', () => {
  assert.deepEqual(validateWebhookUrl(`  ${GCHAT_URL}  `), { ok: true, provider: 'gchat', url: GCHAT_URL });
  const threaded = validateWebhookUrl(`${GCHAT_URL}&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`);
  assert.equal(threaded.provider, 'gchat');
  assert.equal(validateWebhookUrl(GCHAT_URL.replace('chat.googleapis.com', 'chat.googleapis.com:443')).ok, true);

  for (const bad of [
    GCHAT_URL.replace('https:', 'http:'),
    'https://chat.googleapis.com/v1/spaces/AAAA/members?key=k&token=t',
    'https://chat.googleapis.com/v1/spaces/AAAA/messages/extra?key=k&token=t',
    'https://chat.googleapis.com/v1/spaces//messages?key=k&token=t',
    'https://chat.googleapis.com/v2/spaces/AAAA/messages?key=k&token=t',
    'https://chat.googleapis.com/?key=k&token=t',
    'https://chat.googleapis.com/v1/spaces/AAAA/messages',
    'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k',
    'https://chat.googleapis.com/v1/spaces/AAAA/messages?token=t',
    'https://chat.googleapis.com:8443/v1/spaces/AAAA/messages?key=k&token=t',
    'https://user:pw@chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t',
    'https://chat.googleapis.com@evil.com/v1/spaces/AAAA/messages?key=k&token=t',
    'https://chat.googleapis.com.evil.com/v1/spaces/AAAA/messages?key=k&token=t',
    'https://evil.chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t',
    'https://www.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t',
    'https://evil.com/v1/spaces/AAAA/messages?key=k&token=t#chat.googleapis.com',
    'https://localhost/v1/spaces/AAAA/messages?key=k&token=t',
    'https://169.254.169.254/v1/spaces/AAAA/messages?key=k&token=t'
  ]) {
    const res = validateWebhookUrl(bad);
    assert.equal(res.ok, false, `${bad} must be rejected`);
    assert.equal(res.url, undefined);
  }
});

test('maskWebhookUrl hides Google Chat key and token query values', () => {
  const masked = maskWebhookUrl(GCHAT_URL);
  assert.equal(masked, 'https://chat.googleapis.com/v1/spaces/AAA.../messages?key=****&token=****');
  assert.doesNotMatch(masked, /AIzaSECRETKEY|SECRETTOKEN|AAAAbCdEfGh/);
  const extra = maskWebhookUrl(`${GCHAT_URL}&threadKey=launch`);
  assert.ok(extra.endsWith('?key=****&token=****&threadKey=****'));
});

test('buildAlertPayload emits a Google Chat Cards v2 message', () => {
  const input = {
    issueKey: 'MKT-12',
    summary: 'Spring <promo> & banner',
    gate: { allowed: false, blockerPinCount: 2, summary: 'Blocked: 1 Lock Box violation(s).' },
    violatedZones: [{ label: 'FDIC <Disclaimer>', driftPct: 4.25 }],
    siteUrl: 'https://acme.atlassian.net/'
  };
  const msg = buildAlertPayload({ ...input, provider: 'gchat', isTest: true });
  assert.equal(msg.text, '[Test] PROOFLOCK Blocked: MKT-12 - Blocked: 1 Lock Box violation(s).');
  assert.equal(msg.cardsV2.length, 1);
  const { cardId, card } = msg.cardsV2[0];
  assert.equal(typeof cardId, 'string');
  assert.ok(cardId.length > 0);
  assert.deepEqual(card.header, { title: '[Test] PROOFLOCK Blocked: MKT-12', subtitle: 'Blocked' });
  assert.ok(Array.isArray(card.sections) && card.sections.length === 3);
  for (const section of card.sections) assert.ok(Array.isArray(section.widgets) && section.widgets.length > 0);
  const facts = card.sections[0].widgets.map((w) => w.decoratedText);
  assert.deepEqual(facts.find((f) => f.topLabel === 'Open blocker pins'), { topLabel: 'Open blocker pins', text: '2' });
  assert.equal(facts.find((f) => f.topLabel === 'Summary').text, 'Spring &lt;promo&gt; &amp; banner');
  assert.equal(card.sections[1].header, 'Violated Lock Boxes');
  assert.equal(card.sections[1].widgets[0].textParagraph.text, '- FDIC &lt;Disclaimer&gt; (4.3% drift)');
  const button = card.sections[2].widgets.find((w) => w.buttonList).buttonList.buttons[0];
  assert.deepEqual(button, { text: 'Open in Jira', onClick: { openLink: { url: 'https://acme.atlassian.net/browse/MKT-12' } } });

  const clean = buildAlertPayload({ provider: 'gchat', issueKey: 'MKT-1', gate: { allowed: true }, siteUrl: 'javascript:alert(1)' });
  const cleanCard = clean.cardsV2[0].card;
  assert.equal(cleanCard.header.subtitle, 'Cleared');
  assert.equal(cleanCard.sections.length, 2, 'no Lock Box section when nothing is violated');
  assert.equal(JSON.stringify(cleanCard).includes('buttonList'), false, 'non-https siteUrl is never linked');
});

test('gateViolationSignature fingerprints violated zones and open blocker pins only', () => {
  assert.equal(gateViolationSignature({}), '');
  assert.equal(
    gateViolationSignature({
      freezeZones: [{ id: 'z2', violated: true }, { id: 'z1', violated: false }],
      pins: [{ id: 'p1', severity: 'blocker' }, { id: 'p2', severity: 'blocker', resolved: true }, { id: 'p3', severity: 'info' }]
    }),
    'pin:p1|zone:z2'
  );
});

test('webhook resolvers enforce permissions, never return the raw URL, and saveProofMutations alerts once per new violation (real index.js)', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([['proof:MKT-1', { issueKey: 'MKT-1', freezeZones: [{ id: 'z1', label: 'FDIC', violated: false }], pins: [] }]]);
  const posts = [];
  let canEdit = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (url.startsWith('/rest/api/3/mypermissions')) {
        assert.match(url, /projectKey=MKT&permissions=EDIT_ISSUES,ADMINISTER_PROJECTS/);
        return jsonRes(200, { permissions: { EDIT_ISSUES: { havePermission: canEdit }, ADMINISTER_PROJECTS: { havePermission: false } } });
      }
      if (url.startsWith('/rest/api/3/issue/MKT-1?fields=summary')) return jsonRes(200, { fields: { summary: 'Spring banner' } });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404),
    fetch: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return jsonRes(200); }
  };
  t.after(() => { delete globalThis.__forgeMock; });
  const ctx = { context: { siteUrl: 'https://acme.atlassian.net' } };

  // No permission -> cannot configure or test.
  await assert.rejects(handler.saveWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1', url: SLACK_URL } }), /Edit Issues or Administer Projects/);
  await assert.rejects(handler.sendTestWebhook({ ...ctx, payload: { issueKey: 'MKT-1' } }), /Edit Issues or Administer Projects/);
  canEdit = true;

  const bad = await handler.saveWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1', url: 'https://evil.com/x' } });
  assert.equal(bad.ok, false);
  const saved = await handler.saveWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1', url: SLACK_URL } });
  assert.deepEqual(saved, { projectKey: 'MKT', ok: true, configured: true, enabled: true, provider: 'slack', maskedUrl: 'https://hooks.slack.com/services/T00.../B00.../****' });
  assert.equal(kvsMap.get('secret:webhook_url:MKT'), SLACK_URL);
  const read = await handler.getWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1' } });
  assert.doesNotMatch(JSON.stringify([saved, read]), /SECRET123/, 'raw URL never reaches the browser');

  // Clean save -> no alert. Violation -> one alert. Same violation again -> no duplicate.
  const violate = { ...ctx, payload: { issueKey: 'MKT-1', freezeZones: [{ id: 'z1', label: 'FDIC', violated: true, driftPct: 4.2 }] } };
  await handler.saveProofMutations({ ...ctx, payload: { issueKey: 'MKT-1', freezeZones: [{ id: 'z1', label: 'FDIC', violated: false }] } });
  assert.equal(posts.length, 0);
  await handler.saveProofMutations(violate);
  await handler.saveProofMutations(violate);
  assert.equal(posts.length, 1, 'same violation signature alerts only once');
  assert.equal(posts[0].url, SLACK_URL);
  assert.match(JSON.stringify(posts[0].body), /PROOFLOCK Blocked: MKT-1.*Spring banner.*FDIC \(4\.2% drift\)/);
  assert.equal(kvsMap.get('proof:MKT-1').lastNotifiedSig, 'zone:z1');

  // Cleared -> signature reset, so a re-violation alerts again.
  await handler.saveProofMutations({ ...ctx, payload: { issueKey: 'MKT-1', freezeZones: [{ id: 'z1', label: 'FDIC', violated: false }] } });
  assert.equal(kvsMap.get('proof:MKT-1').lastNotifiedSig, null);
  await handler.saveProofMutations(violate);
  assert.equal(posts.length, 2);

  // Disabled -> no alert, but a test alert still goes out. Webhook failure never blocks saving.
  await handler.saveWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1', enabled: false } });
  await handler.saveProofMutations({ ...ctx, payload: { issueKey: 'MKT-1', pins: [{ id: 'p9', severity: 'blocker' }] } });
  assert.equal(posts.length, 2);
  const test1 = await handler.sendTestWebhook({ ...ctx, payload: { issueKey: 'MKT-1' } });
  assert.deepEqual(test1, { ok: true, status: 200, provider: 'slack' });
  assert.match(posts[2].body.blocks[0].text.text, /^\[Test\]/);

  await handler.saveWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1', enabled: true } });
  globalThis.__forgeMock.fetch = async () => { throw new Error('network down'); };
  const res = await handler.saveProofMutations({ ...ctx, payload: { issueKey: 'MKT-1', pins: [{ id: 'p10', severity: 'blocker' }] } });
  assert.equal(res.ok, true, 'save succeeds even when the webhook throws');
  const failedTest = await handler.sendTestWebhook({ ...ctx, payload: { issueKey: 'MKT-1' } });
  assert.deepEqual(failedTest, { ok: false, status: 0, provider: 'slack', error: 'network down' });

  // Remove clears both the secret and the metadata.
  const removed = await handler.saveWebhookConfig({ ...ctx, payload: { issueKey: 'MKT-1', url: '' } });
  assert.equal(removed.configured, false);
  assert.equal(kvsMap.has('secret:webhook_url:MKT'), false);
});
