import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_BANNERS, DEMO_COPY_LAYERS } from '../src/demoAssets.js';
import {
  isPdfAttachment,
  isProofAttachment,
  matchesMagicBytes,
  normalizeCopyBlocks,
  normalizeProofMime,
  validateFreezeZones,
  validatePins,
  extractAddedAttachments,
  appendPinReply,
  collectLinkedIssueKeys,
  mapLinkedIssuesResponse,
  isGatedTransition,
  buildAdfDescription,
  validateIngestPayload,
  parseIngestAuth,
  parseRawIngestAuth,
  validateRawIngestFile,
  verifyIngestToken,
  findUndersizedDisclaimers,
  MAX_INGEST_BYTES,
  findParaphrasedClaim,
  hashAuditEntry,
  appendHashedAuditEntry,
  verifyAuditChain,
  findAuditGenesisHash,
  canonicalJson,
  computeProofFingerprint,
  collectFingerprintInputs,
  findFingerprintMismatch
} from '../src/proofHelpers.js';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const jsonRes = (status, body = {}, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: (name) => {
      const target = name.toLowerCase();
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target) return v;
      }
      return null;
    }
  },
  json: async () => body,
  text: async () => JSON.stringify(body),
  // Attachment content reads hash these bytes, so every mocked response can stand in for a proof file.
  arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer
});

// The live SHA-256 that the backend computes for an attachment served by jsonRes(204).
const EMPTY_BODY_SHA256 = crypto.createHash('sha256').update('{}').digest('hex');

function permResponse(url, granted = {}) {
  const query = String(url).split('?')[1] || '';
  const params = new URLSearchParams(query);
  const requested = (params.get('permissions') || '').split(',').filter(Boolean);
  const permissions = {};
  for (const p of requested) {
    permissions[p] = { havePermission: p in granted ? Boolean(granted[p]) : true };
  }
  return jsonRes(200, { permissions });
}

async function importWithForgeMocks(t, entry) {
  const esbuild = createRequire(path.join(REPO_ROOT, 'static/light-table/package.json'))('esbuild');
  const mocks = {
    '@forge/api': `
      const client = () => {
        const c = {
          requestJira: (...a) => globalThis.__forgeMock.requestJira(...a),
          requestConfluence: (...a) => globalThis.__forgeMock.requestConfluence(...a),
          requestGraph: async (...a) => {
            if (!globalThis.__forgeMock.requestGraph) throw new Error('Teamwork Graph is not mocked');
            return globalThis.__forgeMock.requestGraph(...a);
          }
        };
        if (globalThis.__forgeMock?.requestTeamworkGraph) {
          c.requestTeamworkGraph = (...a) => globalThis.__forgeMock.requestTeamworkGraph(...a);
        }
        return c;
      };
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
    entryPoints: [path.join(REPO_ROOT, entry)],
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

test('Demo assets contain valid base64 PNGs for v1, v2, v3 and v3 copy aliases v1', () => {
  for (const name of [
    'novacard_banner_v1.png',
    'novacard_banner_v2_agency.png',
    'novacard_banner_v3_fixed.png'
  ]) {
    const buf = Buffer.from(DEMO_BANNERS[name], 'base64');
    assert.equal(matchesMagicBytes(buf, 'image/png'), true, `${name} must have valid PNG signature`);
    assert.ok(buf.length > 100000, `${name} should be crisp >100KB PNG`);
  }
  assert.equal(
    DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png'],
    DEMO_COPY_LAYERS['novacard_banner_v1.png'],
    'v3 copy layers should alias v1'
  );
});

test('Production auditAndPinBrandViolations uses neutral defaults (bakery flyer passes with 0 findings) and enforces Confluence-seeded NovaCard rules (FDIC, retired price, banned claims, bulleted rules)', async (t) => {
  const { auditAndPinBrandViolations, SEEDED_BRAND_GUIDE_TITLE } = await importWithForgeMocks(t, 'src/storage.js');
  const kvsMap = new Map();
  let confluenceGuideEnabled = false;
  const seededConfluenceBody = [
    '<h2>NovaCard Brand &amp; Regulatory Compliance Guidelines</h2>',
    '<p><strong>MANDATORY:</strong> Member FDIC, variable APR.</p>',
    '<p><strong>RETIRED_PRICE:</strong> $49/mo, $39/mo.</p>',
    '<p><strong>BANNED:</strong> guaranteed, zero risk, 0% forever, risk-free, free forever.</p>',
    '<ul><li>Avoid: instant approval</li><li>Do not use: hidden fees</li></ul>'
  ].join('');
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => {
      if (!confluenceGuideEnabled) return jsonRes(404);
      return jsonRes(200, {
        results: [
          {
            id: 'pg-nova',
            title: SEEDED_BRAND_GUIDE_TITLE,
            body: { storage: { value: seededConfluenceBody } }
          }
        ]
      });
    }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // (a) Neutral defaults: a bakery flyer PDF with no FDIC text passes with 0 findings.
  kvsMap.set('proof:BAK-1', { issueKey: 'BAK-1', activeAttachmentId: 'pdf-1' });
  kvsMap.set('copy:BAK-1:pdf-1', {
    blocks: [
      { text: 'Artisan Sourdough Bakery - Fresh Croissants $4.50', xPct: 50, yPct: 20, fontSize: 28 },
      { text: 'Open Daily 7am-6pm on Main Street', xPct: 50, yPct: 85, fontSize: 14 }
    ]
  });
  const bakeryRes = await auditAndPinBrandViolations('BAK-1');
  assert.equal(bakeryRes.findingCount, 0, 'non-fintech bakery flyer must pass neutral defaults with 0 findings');
  assert.equal(bakeryRes.gate.allowed, true);

  // Neutral defaults still catch universal banned claims ("Guaranteed") without Confluence.
  kvsMap.set('proof:BAK-2', { issueKey: 'BAK-2', activeAttachmentId: 'pdf-2' });
  kvsMap.set('copy:BAK-2:pdf-2', {
    blocks: [{ text: '100% Risk-Free Sourdough - Guaranteed Fresh!', xPct: 50, yPct: 30, fontSize: 24 }]
  });
  const bakeryBad = await auditAndPinBrandViolations('BAK-2');
  assert.equal(bakeryBad.findingCount, 1);
  assert.equal(bakeryBad.gate.allowed, false);

  // (b) Confluence-seeded NovaCard rules: FDIC + retired price + banned claims + bulleted rules all fire.
  confluenceGuideEnabled = true;

  kvsMap.set('proof:MKT-1', { issueKey: 'MKT-1', activeAttachmentId: 'v1' });
  kvsMap.set('copy:MKT-1:v1', DEMO_COPY_LAYERS['novacard_banner_v1.png']);
  const r1 = await auditAndPinBrandViolations('MKT-1');
  assert.equal(r1.findingCount, 0, 'v1 baseline must have 0 brand violations');

  kvsMap.set('proof:MKT-2', { issueKey: 'MKT-2', activeAttachmentId: 'v2' });
  kvsMap.set('copy:MKT-2:v2', DEMO_COPY_LAYERS['novacard_banner_v2_agency.png']);
  const r2 = await auditAndPinBrandViolations('MKT-2');
  assert.equal(r2.findingCount, 2, 'v2 agency edit must trigger banned claim + missing FDIC disclosure');
  assert.equal(r2.gate.allowed, false);

  // Retired price + bulleted Confluence rules fire when present.
  kvsMap.set('proof:MKT-2B', { issueKey: 'MKT-2B', activeAttachmentId: 'v2b' });
  kvsMap.set('copy:MKT-2B:v2b', {
    blocks: [
      { text: 'NovaCard Pro $49/mo with instant approval', xPct: 30, yPct: 40 },
      { text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 90 }
    ]
  });
  const r2b = await auditAndPinBrandViolations('MKT-2B');
  assert.equal(r2b.findingCount, 2, 'retired price ($49/mo) + bulleted Avoid (instant approval) must both fire');
  assert.ok(r2b.findings.some((f) => f.ruleId === 'rule-confluence-retired-price'));
  assert.ok(r2b.findings.some((f) => f.ruleId === 'rule-confluence-banned'));

  // Add human reply, resolved state, and linkedIssueKey to a Rovo pin, then re-audit: must be preserved.
  const rec2 = kvsMap.get('proof:MKT-2');
  const firstPin = rec2.pins[0];
  firstPin.replies = [{ id: 'rep-1', author: 'Maya', text: 'Fixing in v3', createdAt: '2026-01-01T00:00:00.000Z' }];
  firstPin.resolved = true;
  firstPin.linkedIssueKey = 'MKT-99';
  kvsMap.set('proof:MKT-2', rec2);

  await auditAndPinBrandViolations('MKT-2');
  const reconciled = kvsMap.get('proof:MKT-2').pins.find((p) => p.id === firstPin.id);
  assert.ok(reconciled, 're-audit must preserve matching Rovo pin ID');
  assert.equal(reconciled.resolved, true, 're-audit must preserve resolved state');
  assert.equal(reconciled.linkedIssueKey, 'MKT-99', 're-audit must preserve linkedIssueKey');
  assert.equal(reconciled.replies.length, 1, 're-audit must preserve human replies');

  // v3 passes cleanly.
  kvsMap.set('proof:MKT-3', { issueKey: 'MKT-3', activeAttachmentId: 'v3' });
  kvsMap.set('copy:MKT-3:v3', DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png']);
  const r3 = await auditAndPinBrandViolations('MKT-3');
  assert.equal(r3.findingCount, 0, 'v3 fixed version must have 0 brand violations');

  // Active attachment without its own copy layer must NOT fall back to another attachment's copy layer.
  kvsMap.set('proof:MKT-4', {
    issueKey: 'MKT-4',
    activeAttachmentId: 'v2-no-copy',
    copyLayers: { v1: DEMO_COPY_LAYERS['novacard_banner_v2_agency.png'] }
  });
  const r4 = await auditAndPinBrandViolations('MKT-4');
  assert.equal(r4.audited, false);
  assert.equal(r4.findingCount, 0);
});

test('Real PDF proof: Chrome prints a PDF, production pdfEngine.ts renders it to PNG and extracts its copy (Web Worker and CSP main-thread fallback)', async (t) => {
  const lightTable = path.join(REPO_ROOT, 'static/light-table');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-pdf-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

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
  ], { stdio: 'ignore', timeout: 20000 });
  const pdfBytes = fs.readFileSync(pdfPath);
  assert.equal(pdfBytes.toString('latin1', 0, 5), '%PDF-', 'Chrome must emit a valid PDF');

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

  const page = `<!doctype html><html><body><script type="module">
    import { renderPdfAttachment } from '/engine.js';
    const send = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) });
    try {
      const res = await renderPdfAttachment('data:application/pdf;base64,${pdfBytes.toString('base64')}');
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
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`pdfEngine did not report within 20s on ${urlPath}`)), 20000); })
      ]);
    } finally {
      clearTimeout(timer);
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
  assert.equal(result.pageCount, 1);
  assert.equal(result.pngPrefix, 'data:image/png;base64,');
  assert.ok(result.width >= 900 && result.height > result.width, `expected a portrait page ~960px wide, got ${result.width}x${result.height}`);
  assert.ok(result.dark > 500, `rendered PNG must contain painted glyphs (dark pixels: ${result.dark})`);
  const claimBlock = result.blocks.find((b) => b.text.includes('Guaranteed 0% Forever'));
  assert.ok(claimBlock, `text layer must contain the claim, got ${JSON.stringify(result.blocks)}`);
  assert.equal(claimBlock.text, claim, 'tokens on one line must be grouped into the exact claim');
  assert.ok(claimBlock.yPct < 20, 'claim sits near the top of the page');
});

test('Production bundled pixelDiff.ts catches FDIC drift in v2 while Price Badge stays 0% and v3 passes 0%', async (t) => {
  const lightTable = path.join(REPO_ROOT, 'static/light-table');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-pixeldiff-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const esbuild = createRequire(path.join(lightTable, 'package.json'))('esbuild');
  const bundle = await esbuild.build({
    entryPoints: [path.join(lightTable, 'src/pixelDiff.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent'
  });
  const pixelDiffJs = bundle.outputFiles[0].text;

  const page = `<!doctype html><html><body><script type="module">
    import { loadImage, evaluateFreezeZones } from '/pixelDiff.js';
    const B = ${JSON.stringify(DEMO_BANNERS)};
    const zones = [
      { id: 'fdic', label: 'FDIC', owner: 'Legal', xPct: 4.3, yPct: 84.4, wPct: 91.4, hPct: 11.4, tolerancePct: 1.5, driftPct: 0, violated: false, baselineAttachmentId: 'v1' },
      { id: 'price', label: 'Price', owner: 'Finance', xPct: 5.2, yPct: 55.2, wPct: 21.8, hPct: 14.6, tolerancePct: 1.5, driftPct: 0, violated: false, baselineAttachmentId: 'v1' }
    ];
    try {
      const [i1, i2, i3] = await Promise.all([
        loadImage('data:image/png;base64,' + B['novacard_banner_v1.png']),
        loadImage('data:image/png;base64,' + B['novacard_banner_v2_agency.png']),
        loadImage('data:image/png;base64,' + B['novacard_banner_v3_fixed.png'])
      ]);
      const out = {
        ok: true,
        v1_vs_v2: evaluateFreezeZones(i1, i2, zones, false),
        v1_vs_v3: evaluateFreezeZones(i1, i3, zones, false)
      };
      await fetch('/result', { method: 'POST', body: JSON.stringify(out) });
    } catch (err) {
      await fetch('/result', { method: 'POST', body: JSON.stringify({ ok: false, error: String(err && err.stack || err) }) });
    }
  </script></body></html>`;

  let resolveResult;
  const resultPromise = new Promise((resolve) => { resolveResult = resolve; });
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/result') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { res.end('ok'); resolveResult(JSON.parse(body)); });
      return;
    }
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end(page);
      return;
    }
    if (req.url === '/pixelDiff.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(pixelDiffJs);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    `http://127.0.0.1:${server.address().port}/`
  ], { stdio: 'ignore' });
  let timer;
  let res;
  try {
    res = await Promise.race([
      resultPromise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('pixelDiff.ts did not report within 20s')), 20000); })
    ]);
  } finally {
    clearTimeout(timer);
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill();
      await exited;
    }
  }

  assert.equal(res.ok, true, `pixelDiff.ts threw: ${res.error}`);
  const v2Fdic = res.v1_vs_v2.find((z) => z.id === 'fdic');
  const v2Price = res.v1_vs_v2.find((z) => z.id === 'price');
  const v3Fdic = res.v1_vs_v3.find((z) => z.id === 'fdic');
  const v3Price = res.v1_vs_v3.find((z) => z.id === 'price');

  assert.equal(v2Fdic.violated, true, `FDIC disclaimer MUST be violated in v2 (got ${v2Fdic.driftPct}%)`);
  assert.equal(v2Price.violated, false, `Price badge MUST remain untouched in v2 (got ${v2Price.driftPct}%)`);
  assert.equal(v3Fdic.violated, false, `FDIC disclaimer MUST pass in v3 (got ${v3Fdic.driftPct}%)`);
  assert.equal(v3Price.violated, false, `Price badge MUST pass in v3 (got ${v3Price.driftPct}%)`);
});

test('extractAddedAttachments ignores missing/non-string toString and never yields function toString()', () => {
  const items = [
    { field: 'Attachment' },
    { field: 'Attachment', toString: null },
    { field: 'Attachment', toString: '' },
    { field: 'Attachment', toString: '   ' },
    { field: 'status', toString: 'Done' },
    { field: 'Attachment', to: '101', toString: 'novacard_banner_v2.png' },
    { field: 'Attachment', to: 102, toString: '  hero_v3.png  ' }
  ];

  const added = extractAddedAttachments(items);
  assert.deepEqual(added, [
    { id: '101', name: 'novacard_banner_v2.png' },
    { id: '102', name: 'hero_v3.png' }
  ]);
  for (const entry of added) {
    assert.ok(!entry.name.includes('function toString'), 'must never leak Object.prototype.toString');
  }

  assert.deepEqual(extractAddedAttachments([{ field: 'Attachment', fromString: 'old.png' }]), []);
  assert.deepEqual(extractAddedAttachments(null), []);
});

test('appendPinReply initializes replies array, preserves existing replies, uses UUID IDs, and defaults author', () => {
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
  assert.match(step1.reply.id, /^reply-[0-9a-f-]{36}$/i);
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
      { id: 'fz1', linkedIssueKey: 'MKT-101' },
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

test('isProofAttachment and isPdfAttachment classify proofs and normalizeCopyBlocks normalizes PDF blocks', () => {
  assert.equal(isProofAttachment({ filename: 'banner.png', mimeType: 'image/png' }), true);
  assert.equal(isProofAttachment({ filename: 'deck_v1.pdf', mimeType: 'application/pdf' }), true);
  assert.equal(isProofAttachment({ filename: 'brochure.PDF', mimeType: 'application/octet-stream' }), true);
  assert.equal(isProofAttachment({ filename: 'export', mimeType: 'application/pdf' }), true);
  assert.equal(isProofAttachment({ filename: 'photo.webp', mimeType: '' }), true);
  assert.equal(isProofAttachment({ filename: 'logo.svg', mimeType: 'image/svg+xml' }), false);
  assert.equal(isProofAttachment({ filename: 'scan.tiff', mimeType: 'image/tiff' }), false);
  assert.equal(isProofAttachment({ filename: 'photo.heic', mimeType: 'image/heic' }), false);
  assert.equal(isProofAttachment({ filename: 'notes.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), false);
  assert.equal(isProofAttachment({ filename: 'archive.zip', mimeType: 'application/zip' }), false);
  assert.equal(isProofAttachment(null), false);

  assert.equal(isPdfAttachment({ filename: 'deck.pdf', mimeType: 'application/pdf' }), true);
  assert.equal(isPdfAttachment({ filename: 'brochure.PDF', mimeType: 'application/octet-stream' }), true);
  assert.equal(isPdfAttachment({ filename: 'hero.png', mimeType: 'image/png' }), false);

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

const PNG_BUF = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG_BUF = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const WEBP_BUF = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1');
const GIF_BUF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const PDF_BUF = Buffer.from('%PDF-1.7\n%test\n', 'utf8');

const PNG_B64 = PNG_BUF.toString('base64');
const JPG_B64 = JPG_BUF.toString('base64');
const WEBP_B64 = WEBP_BUF.toString('base64');
const GIF_B64 = GIF_BUF.toString('base64');
const PDF_B64 = PDF_BUF.toString('base64');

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

test('matchesMagicBytes verifies PNG, JPEG, WebP, GIF, and PDF signatures and rejects spoofed content', () => {
  assert.equal(matchesMagicBytes(PNG_BUF, 'image/png'), true);
  assert.equal(matchesMagicBytes(JPG_BUF, 'image/jpeg'), true);
  assert.equal(matchesMagicBytes(WEBP_BUF, 'image/webp'), true);
  assert.equal(matchesMagicBytes(GIF_BUF, 'image/gif'), true);
  assert.equal(matchesMagicBytes(PDF_BUF, 'application/pdf'), true);

  assert.equal(matchesMagicBytes(Buffer.from('<html>alert(1)</html>'), 'image/png'), false);
  assert.equal(matchesMagicBytes(PNG_BUF, 'application/pdf'), false);
  assert.equal(matchesMagicBytes(PDF_BUF, 'image/jpeg'), false);
  assert.equal(matchesMagicBytes(Buffer.from('RIFF1234AVI '), 'image/webp'), false);

  const spoofedJson = validateIngestPayload(
    ingestBody({ filename: 'evil.png', mimeType: 'image/png', base64Data: Buffer.from('<script>').toString('base64') }),
    ''
  );
  assert.equal(spoofedJson.ok, false);
  assert.equal(spoofedJson.status, 400);
  assert.match(spoofedJson.error, /does not match/);

  const spoofedRaw = validateRawIngestFile({ body: Buffer.from('<svg></svg>'), mimeType: 'image/png' });
  assert.equal(spoofedRaw.ok, false);
  assert.equal(spoofedRaw.status, 400);
  assert.match(spoofedRaw.error, /does not match/);
});

test('validateIngestPayload accepts valid PNG, JPEG, WebP, GIF, and PDF payloads', () => {
  const pngRes = validateIngestPayload(JSON.stringify(ingestBody({ source: '  Figma Plugin  ' })), '');
  assert.equal(pngRes.ok, true);
  assert.equal(pngRes.value.issueKey, 'MKT-12');
  assert.equal(pngRes.value.token, 'body-token');
  assert.equal(pngRes.value.filename, 'hero.png');
  assert.equal(pngRes.value.mimeType, 'image/png');
  assert.equal(pngRes.value.source, 'Figma Plugin');
  assert.equal(pngRes.value.sizeBytes, 11);
  assert.equal(pngRes.value.copyBlocks, null);

  const pdfRes = validateIngestPayload(
    ingestBody({ filename: 'Deck_v2.PDF', mimeType: undefined, base64Data: `data:application/pdf;base64,${PDF_B64}` }),
    ''
  );
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.value.mimeType, 'application/pdf');
  assert.equal(pdfRes.value.source, 'External Agency');

  assert.equal(validateIngestPayload(ingestBody({ filename: 'a.webp', mimeType: 'image/webp', base64Data: WEBP_B64 }), '').ok, true);
  assert.equal(validateIngestPayload(ingestBody({ filename: 'a.gif', mimeType: 'image/gif', base64Data: GIF_B64 }), '').ok, true);
});

test('validateIngestPayload normalizes image/jpg and sanitizes path / header-injection characters in filename', () => {
  const res = validateIngestPayload(
    ingestBody({ filename: '../../etc/ba"d\r\nname.jpg', mimeType: 'IMAGE/JPG', base64Data: JPG_B64 }),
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
  const basic = validateIngestPayload(ingestBody(), 'Basic abc123');
  assert.equal(basic.value.token, 'body-token');
  const headerOnly = validateIngestPayload(ingestBody({ token: undefined }), 'Bearer only-header');
  assert.equal(headerOnly.value.token, 'only-header');
});

test('validateIngestPayload rejects missing token with 401 and malformed bodies with 400', () => {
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
  for (const body of ['{not json', 'null', '[1,2]', null, undefined, 42, []]) {
    const res = validateIngestPayload(body, 'Bearer t');
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
  }
});

test('validateIngestPayload rejects invalid issueKey, missing filename, unsupported types, and oversized payloads', () => {
  for (const issueKey of [undefined, '', 'MKT', '12-MKT', 'MKT-', 'MKT-12; DROP', 7]) {
    const res = validateIngestPayload(ingestBody({ issueKey }), '');
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
  }
  for (const filename of [undefined, '', '   ', 'folder/']) {
    const res = validateIngestPayload(ingestBody({ filename }), '');
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.match(res.error, /filename is required/);
  }

  for (const filename of ['payload.exe', 'hero.svg', 'hero.png.html', 'noext']) {
    const res = validateIngestPayload(ingestBody({ filename, mimeType: undefined }), '');
    assert.equal(res.ok, false, `${filename} must be rejected`);
    assert.equal(res.status, 400);
    assert.match(res.error, /Unsupported file type/);
  }

  const badMime = validateIngestPayload(ingestBody({ mimeType: 'image/svg+xml' }), '');
  assert.equal(badMime.status, 400);
  assert.match(badMime.error, /Unsupported mimeType/);

  const mismatch = validateIngestPayload(ingestBody({ filename: 'hero.png', mimeType: 'application/pdf' }), '');
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.error, /does not match/);

  for (const base64Data of [undefined, '', '   ', 123]) {
    assert.equal(validateIngestPayload(ingestBody({ base64Data }), '').status, 400);
  }
  for (const base64Data of ['@@@@', 'abcde', 'data:image/png;base64,', 'ab=c']) {
    assert.equal(validateIngestPayload(ingestBody({ base64Data }), '').status, 400);
  }

  assert.equal(MAX_INGEST_BYTES, 3 * 1024 * 1024);
  const atLimitBuf = Buffer.alloc(MAX_INGEST_BYTES, 1);
  PNG_BUF.copy(atLimitBuf, 0);
  assert.equal(validateIngestPayload(ingestBody({ base64Data: atLimitBuf.toString('base64') }), '').ok, true);

  const overLimitBuf = Buffer.alloc(MAX_INGEST_BYTES + 1, 1);
  PNG_BUF.copy(overLimitBuf, 0);
  const over = validateIngestPayload(ingestBody({ base64Data: overLimitBuf.toString('base64') }), '');
  assert.equal(over.ok, false);
  assert.equal(over.status, 413);
});

test('validateIngestPayload normalizes copyBlocks and verifyIngestToken compares safely', () => {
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

  const token = 'a'.repeat(48);
  assert.equal(verifyIngestToken(token, token), true);
  assert.equal(verifyIngestToken(`  ${token}  `, token), true);
  assert.equal(verifyIngestToken(token, `${token.slice(0, -1)}b`), false);
  assert.equal(verifyIngestToken('short', token), false);
  assert.equal(verifyIngestToken('Token', 'token'), false);
  for (const [a, b] of [['', ''], [token, null], [123, 123], [{ toString: () => token }, token]]) {
    assert.equal(verifyIngestToken(a, b), false);
  }
});

test('parseIngestAuth returns 401 before file validation and ingest handler migrates legacy KVS tokens to secrets + returns generic 500', async (t) => {
  const unauthBody = { issueKey: 'MKT-12', base64Data: '@@@@' };
  assert.equal(parseIngestAuth(unauthBody, undefined).status, 401);
  assert.equal(validateIngestPayload(unauthBody, undefined).status, 401);

  const { handler } = await importWithForgeMocks(t, 'src/ingest.js');
  const kvsMap = new Map([['ingest_token:MKT-12', 'legacy-token']]);
  let failUpload = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (failUpload && String(url).endsWith('/attachments')) {
        throw new Error('SECRET_INTERNAL_STACK_DETAIL');
      }
      if (String(url).endsWith('/attachments')) return jsonRes(200, [{ id: 'att-77' }]);
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const post = (body, headers = {}) => handler({ method: 'POST', headers, body: JSON.stringify(body) });

  // Unauthenticated caller with bad file fields gets 401, not 400.
  const denied = await post({ issueKey: 'MKT-12', base64Data: 'not-base64!' }, { authorization: 'Bearer wrong' });
  assert.equal(denied.statusCode, 401);
  assert.doesNotMatch(denied.body, /filename|base64/);

  // Legacy plaintext token is accepted and migrated to secret storage.
  const okRes = await post(
    ingestBody({
      issueKey: 'MKT-12',
      token: undefined,
      copyBlocks: [{ text: 'Member FDIC', xPct: 50, yPct: 90 }]
    }),
    { authorization: 'Bearer legacy-token' }
  );
  assert.equal(okRes.statusCode, 200, okRes.body);
  assert.equal(kvsMap.get('secret:ingest_token:MKT-12'), 'legacy-token', 'migrated to secret');
  assert.equal(kvsMap.has('ingest_token:MKT-12'), false, 'plaintext legacy token deleted');
  assert.ok(kvsMap.get('copy:MKT-12:att-77'), 'copy layer stored under separate KVS key');
  assert.ok(kvsMap.get('proof:MKT-12').ingestedAttachmentIds.includes('att-77'));

  // Internal errors return generic 500 without leaking raw exception message.
  failUpload = true;
  const errRes = await post(
    ingestBody({ issueKey: 'MKT-12', token: undefined }),
    { authorization: 'Bearer legacy-token' }
  );
  assert.equal(errRes.statusCode, 500);
  assert.doesNotMatch(errRes.body, /SECRET_INTERNAL_STACK_DETAIL/);
  assert.match(JSON.parse(errRes.body).error, /Internal server error/);
});

test('raw binary ingest helpers and handler enforce auth-first, magic bytes, 3 MB cap, and exact upload bytes', async (t) => {
  assert.equal(normalizeProofMime('image/png'), 'image/png');
  assert.equal(normalizeProofMime('IMAGE/JPG; charset=binary'), 'image/jpeg');
  assert.equal(normalizeProofMime('image/gif'), 'image/gif');
  assert.equal(normalizeProofMime('application/json'), '');

  assert.deepEqual(
    parseRawIngestAuth({ authorization: 'Bearer abc', tokenHeader: 'other', issueHeader: ' mkt-1 ' }),
    { ok: true, value: { issueKey: 'MKT-1', token: 'abc' } }
  );
  assert.equal(parseRawIngestAuth({ authorization: 'Bearer abc' }).status, 401);

  for (const [label, body, isBase64Encoded] of [
    ['Buffer', PNG_BUF, false],
    ['Uint8Array view', new Uint8Array([0, ...PNG_BUF, 0]).subarray(1, PNG_BUF.length + 1), false],
    ['ArrayBuffer', PNG_BUF.buffer.slice(PNG_BUF.byteOffset, PNG_BUF.byteOffset + PNG_BUF.length), false],
    ['base64 string', PNG_B64, true],
    ['latin1 string', PNG_BUF.toString('latin1'), false]
  ]) {
    const res = validateRawIngestFile({ body, isBase64Encoded, mimeType: 'image/png' });
    assert.equal(res.ok, true, label);
    assert.deepEqual(res.value.buffer, PNG_BUF);
  }
  assert.equal(validateRawIngestFile({ body: GIF_BUF, mimeType: 'image/gif' }).value.filename, 'proof_upload.gif');
  assert.equal(validateRawIngestFile({ body: JPG_BUF, mimeType: 'image/jpeg', filename: 'hero.JPEG' }).value.filename, 'hero.JPEG');

  const { handler } = await importWithForgeMocks(t, 'src/ingest.js');
  const uploads = [];
  const kvsMap = new Map([['secret:ingest_token:MKT-1', 'real-token']]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).endsWith('/attachments')) {
        uploads.push({ url, opts });
        return jsonRes(200, [{ id: `att-${uploads.length}` }]);
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const authed = { 'content-type': ['image/png'], 'x-prooflock-issue': ['MKT-1'], authorization: ['Bearer real-token'] };
  const tooBig = Buffer.alloc(MAX_INGEST_BYTES + 1, 1);
  PNG_BUF.copy(tooBig, 0);
  assert.equal((await handler({ method: 'POST', headers: authed, body: tooBig })).statusCode, 413);

  const res = await handler({
    method: 'POST',
    headers: { ...authed, 'x-prooflock-filename': ['campaign_v2.png'], 'x-prooflock-source': ['zapier'] },
    body: PNG_BUF
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(uploads.length, 1);
});

test('normalizeCopyBlocks and findUndersizedDisclaimers enforce 11px legal legibility rule', async (t) => {
  const out = normalizeCopyBlocks([
    { text: 'A', xPct: 1, yPct: 1, fontSize: 8.5 },
    { text: 'B', xPct: 1, yPct: 1, fontSize: 11.236 },
    { text: 'C', xPct: 1, yPct: 1, fontSize: '8' },
    { text: 'D', xPct: 1, yPct: 1, fontSize: -4 },
    { text: 'E', xPct: 1, yPct: 1, fontSize: 0 }
  ]);
  assert.equal(out[0].fontSize, 8.5);
  assert.equal(out[1].fontSize, 11.24);
  for (const b of out.slice(2)) assert.equal('fontSize' in b, false);

  const findings = findUndersizedDisclaimers([
    { text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 92, fontSize: 8.5 },
    { text: 'Offer subject to approval', xPct: 20, yPct: 80, fontSize: 10.99 },
    { text: 'See Terms & Conditions', xPct: 70, yPct: 95, fontSize: 11 },
    { text: 'NovaCard Pro', xPct: 40, yPct: 20, fontSize: 6 }
  ]);
  assert.equal(findings.length, 2);

  const { auditAndPinBrandViolations } = await importWithForgeMocks(t, 'src/storage.js');
  const kvsMap = new Map([
    ['proof:MKT-7', { issueKey: 'MKT-7', activeAttachmentId: 'att-1' }],
    ['copy:MKT-7:att-1', {
      blocks: [
        { text: 'NovaCard Pro - $59/mo', xPct: 30, yPct: 40, fontSize: 48 },
        { text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 92, fontSize: 8.5 }
      ]
    }]
  ]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const result = await auditAndPinBrandViolations('MKT-7');
  assert.equal(result.findingCount, 1);
  assert.equal(result.findings[0].ruleId, 'rule-min-disclaimer-font-size');
  assert.equal(result.gate.allowed, false);
});

test('fetchConfluenceBrandGuidelines queries limit=50 and parses multiple BANNED lines across HTML block tags', async (t) => {
  const { fetchConfluenceBrandGuidelines } = await importWithForgeMocks(t, 'src/storage.js');
  let requestedUrl = '';
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async () => jsonRes(204),
    requestConfluence: async (url) => {
      requestedUrl = String(url);
      return jsonRes(200, {
        results: [
          {
            id: 'pg-1',
            title: 'Brand Compliance Guide',
            body: {
              storage: {
                value: '<p>BANNED: magic returns, instant wealth</p><p>Keep copy factual.</p><ul><li>BANNED: no-loss promise<br/>Next line</li></ul>'
              }
            }
          }
        ]
      });
    }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const guide = await fetchConfluenceBrandGuidelines();
  assert.match(requestedUrl, /status=current/);
  assert.match(requestedUrl, /limit=50/);
  const bannedRule = guide.rules.find((r) => r.id === 'rule-confluence-banned');
  assert.ok(bannedRule, 'must build dynamic banned-terms rule');
  const rx = new RegExp(bannedRule.pattern, 'i');
  assert.equal(rx.test('magic returns'), true);
  assert.equal(rx.test('instant wealth'), true);
  assert.equal(rx.test('no-loss promise'), true);
  assert.equal(rx.test('Keep copy factual'), false, 'must not greedily match across </p> boundary');
});

test('syncIssueProperty throws on non-OK Jira HTTP response so KVS and workflow gate never silently desync', async (t) => {
  const { saveProofRecord } = await importWithForgeMocks(t, 'src/storage.js');
  const kvsMap = new Map();
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(403, { errorMessages: ['Forbidden'] }),
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(
    saveProofRecord('MKT-5', { issueKey: 'MKT-5', freezeZones: [], pins: [] }),
    /syncIssueProperty\(MKT-5\) failed \(403\)/
  );
  assert.equal(kvsMap.has('proof:MKT-5'), false, 'KVS must not be written when Jira property sync fails');
});

test('listProjectProofs validates projectKey (blocks JQL injection) and discovers creatable project on empty site', async (t) => {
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

  for (const badKey of ['MKT" OR project is not EMPTY --', '123', 'MKT-1', 'bad key']) {
    await assert.rejects(
      handler.listProjectProofs({ payload: { projectKey: badKey }, context: {} }),
      /Invalid projectKey/
    );
  }
  assert.equal(calls.length, 0, 'rejected projectKeys must never reach Jira JQL');

  const res = await handler.listProjectProofs({ payload: {}, context: {} });
  assert.equal(res.projectKey, 'TMP');
  assert.deepEqual(res.items, []);
});

test('runIssueTransition always queries live Jira transition metadata and fails closed on lookup error', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-20',
    {
      issueKey: 'MKT-20',
      freezeZones: [{ id: 'z1', label: 'FDIC', violated: true, driftPct: 4.1 }],
      pins: []
    }
  ]]);
  let transitionLookupMode = 'done';
  let postCalled = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).endsWith('/transitions') && (!opts || !opts.method || opts.method === 'GET')) {
        if (transitionLookupMode === 'error') return jsonRes(500, { errorMessages: ['Jira down'] });
        if (transitionLookupMode === 'throw') throw new Error('network timeout');
        return jsonRes(200, {
          transitions: [
            { id: '31', name: 'Ship It', to: { name: 'Done', statusCategory: { key: 'done' } } },
            { id: '21', name: 'In Review', to: { name: 'In Review', statusCategory: { key: 'indeterminate' } } }
          ]
        });
      }
      if (String(url).endsWith('/transitions') && opts?.method === 'POST') {
        postCalled = true;
        return jsonRes(204);
      }
      return jsonRes(200, { fields: { status: { name: 'In Review' } } });
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Client spoofs toCategory: 'indeterminate', but live Jira metadata says 'done' -> must block!
  const spoofed = await handler.runIssueTransition({
    payload: { issueKey: 'MKT-20', transitionId: '31', transitionName: 'Start Work', toCategory: 'indeterminate' },
    context: {}
  });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.blocked, true);
  assert.equal(postCalled, false);

  // Lookup HTTP 500 -> fail closed!
  transitionLookupMode = 'error';
  const failed500 = await handler.runIssueTransition({
    payload: { issueKey: 'MKT-20', transitionId: '21' },
    context: {}
  });
  assert.equal(failed500.ok, false);
  assert.equal(failed500.blocked, true);
  assert.equal(postCalled, false);

  // Lookup throws -> fail closed!
  transitionLookupMode = 'throw';
  const failedThrow = await handler.runIssueTransition({
    payload: { issueKey: 'MKT-20', transitionId: '21' },
    context: {}
  });
  assert.equal(failedThrow.ok, false);
  assert.equal(failedThrow.blocked, true);
  assert.equal(postCalled, false);

  // Non-gated transition succeeds when live metadata confirms indeterminate.
  transitionLookupMode = 'done';
  const ok = await handler.runIssueTransition({
    payload: { issueKey: 'MKT-20', transitionId: '21' },
    context: {}
  });
  assert.equal(ok.ok, true);
  assert.equal(postCalled, true);
});

test('attachCertificate enforces EDIT_ISSUES permission and rejects when Publish Gate is blocked', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-30',
    {
      issueKey: 'MKT-30',
      freezeZones: [{ id: 'z1', label: 'FDIC', violated: true, driftPct: 3.2 }],
      pins: []
    }
  ]]);
  let canEdit = false;
  let uploaded = 0;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: canEdit });
      if (String(url).endsWith('/attachments')) { uploaded++; return jsonRes(200, [{ id: 'cert-1' }]); }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const payload = { issueKey: 'MKT-30', dataUri: `data:image/png;base64,${PNG_B64}` };
  await assert.rejects(handler.attachCertificate({ payload, context: {} }), /EDIT_ISSUES/);

  canEdit = true;
  await assert.rejects(handler.attachCertificate({ payload, context: {} }), /Publish Gate is blocked/);
  assert.equal(uploaded, 0, 'blocked gate must never upload a certificate');

  kvsMap.set('proof:MKT-30', {
    issueKey: 'MKT-30',
    freezeZones: [{ id: 'z1', label: 'FDIC', violated: false, driftPct: 0 }],
    pins: []
  });
  const ok = await handler.attachCertificate({ payload, context: { accountId: 'acct-reviewer' } });
  assert.equal(ok.ok, true);
  assert.equal(uploaded, 2, 'one certificate PNG and one signed certificate JSON');
  assert.ok(ok.record.approvedAt);
});

test('getAttachmentData validates attachmentId, enforces 10 MB cap, and derives safeMime from Jira Content-Type', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  let mockResp = { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : '11') }, arrayBuffer: async () => PNG_BUF };
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async () => mockResp,
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(handler.getAttachmentData({ payload: { attachmentId: '../123' } }), /numeric attachmentId/);

  // Ignores spoofed client mimeType and uses Jira Content-Type.
  const ok = await handler.getAttachmentData({ payload: { attachmentId: '42', mimeType: 'text/html' } });
  assert.equal(ok.mimeType, 'image/png');
  assert.match(ok.dataUri, /^data:image\/png;base64,/);

  // Rejects disallowed Content-Type from Jira.
  mockResp = { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html' : '20') }, arrayBuffer: async () => Buffer.from('<html/>') };
  await assert.rejects(handler.getAttachmentData({ payload: { attachmentId: '42' } }), /Unsupported attachment content type/);

  // Rejects oversized Content-Length (>10 MB).
  mockResp = { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(11 * 1024 * 1024) : 'image/png') }, arrayBuffer: async () => PNG_BUF };
  await assert.rejects(handler.getAttachmentData({ payload: { attachmentId: '42' } }), /10 MB/);
});

test('seedGoldenDemo refuses to overwrite existing proof data without confirmOverwrite and onIssueUpdated filters/dedupes/rethrows', async (t) => {
  const { handler, onIssueUpdated } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-40',
    {
      issueKey: 'MKT-40',
      freezeZones: [{ id: 'fz-1', label: 'FDIC', violated: false, driftPct: 0 }],
      pins: [],
      ingestedAttachmentIds: ['att-already'],
      approvedAt: '2026-01-01T00:00:00.000Z',
      approvedBy: 'Reviewer'
    }
  ]]);
  let failSync = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      return failSync ? jsonRes(503, { errorMessages: ['Unavailable'] }) : jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(
    handler.seedGoldenDemo({ payload: { issueKey: 'MKT-40' }, context: {} }),
    /confirmOverwrite: true/
  );

  // Non-proof attachment (.docx) must NOT lock gate.
  await onIssueUpdated({
    issue: { key: 'MKT-40' },
    changelog: { items: [{ field: 'Attachment', to: '900', toString: 'brief.docx' }] }
  });
  assert.equal(kvsMap.get('proof:MKT-40').pendingVerification, undefined);

  // Already-ingested attachment ID must NOT relock gate.
  await onIssueUpdated({
    issue: { key: 'MKT-40' },
    changelog: { items: [{ field: 'Attachment', to: 'att-already', toString: 'banner_v2.png' }] }
  });
  assert.equal(kvsMap.get('proof:MKT-40').approvedBy, 'Reviewer');

  // New external proof attachment locks gate and clears BOTH approvedAt and approvedBy.
  await onIssueUpdated({
    issue: { key: 'MKT-40' },
    changelog: { items: [{ field: 'Attachment', to: 'att-external', toString: 'banner_v3.png' }] }
  });
  const locked = kvsMap.get('proof:MKT-40');
  assert.equal(locked.pendingVerification, true);
  assert.equal(locked.approvedAt, null);
  assert.equal(locked.approvedBy, null);

  // Transient error in syncIssueProperty must rethrow so Forge retries.
  failSync = true;
  await assert.rejects(
    onIssueUpdated({
      issue: { key: 'MKT-40' },
      changelog: { items: [{ field: 'Attachment', to: 'att-external-2', toString: 'banner_v4.png' }] }
    }),
    /syncIssueProperty/
  );
});

test('seedConfluenceBrandGuide falls back cleanly and runBrandAudit enforces EDIT_ISSUES permission', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    ['proof:MKT-3', { issueKey: 'MKT-3', activeAttachmentId: 'a2' }],
    ['copy:MKT-3:a2', DEMO_COPY_LAYERS['novacard_banner_v2_agency.png']]
  ]);
  let canEdit = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: canEdit });
      return jsonRes(204);
    },
    requestConfluence: async () => { throw new Error('Confluence not installed'); }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const guide = await handler.seedConfluenceBrandGuide({ payload: {}, context: {} });
  assert.equal(guide.ok, false);
  assert.equal(guide.fallback, true);
  assert.match(guide.error, /Using Built-in Brand & Compliance Rules/);

  await assert.rejects(handler.runBrandAudit({ payload: { issueKey: 'MKT-3' }, context: {} }), /EDIT_ISSUES/);

  canEdit = true;
  const res = await handler.runBrandAudit({ payload: { issueKey: 'MKT-3' }, context: {} });
  assert.equal(res.ok, true);
  assert.equal(res.result.guidelineSource, 'Built-in Brand & Compliance Rules');
  assert.ok(res.result.findingCount > 0);
  assert.equal(res.record.gate.allowed, false);
});

test('zero-egress backend: outbound chat webhook resolvers are gone and saveProofMutations still enforces EDIT_ISSUES', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  for (const removed of ['getWebhookConfig', 'saveWebhookConfig', 'sendTestWebhook']) {
    assert.equal(handler[removed], undefined, `${removed} resolver must not exist`);
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/notify.js')), false, 'src/notify.js must be deleted');
  for (const file of fs.readdirSync(path.join(REPO_ROOT, 'src'))) {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src', file), 'utf8');
    assert.doesNotMatch(source, /import\s*\{[^}]*\bfetch\b[^}]*\}\s*from\s*'@forge\/api'/, `${file} must not import outbound fetch`);
  }

  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: false });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404),
    fetch: async () => { throw new Error('outbound fetch is not allowed'); }
  };
  t.after(() => { delete globalThis.__forgeMock; });
  await assert.rejects(handler.saveProofMutations({ payload: { issueKey: 'MKT-1', pins: [] }, context: {} }), /EDIT_ISSUES/);
});

test('validatePins accepts all frontend severities (info, change, blocker, warning) and rejects invalid pins; validateFreezeZones validates bounds', () => {
  const validPins = validatePins([
    { id: ' p1 ', severity: 'info', xPct: 10, yPct: 20, resolved: false },
    { id: 'p2', severity: 'change', xPct: 50, yPct: 50, resolved: false },
    { id: 'p3', severity: 'blocker', xPct: 0, yPct: 100, resolved: true },
    { id: 'p4', severity: 'warning' },
    { id: 'p5' }
  ]);
  assert.equal(validPins[0].id, 'p1');
  assert.equal(validPins[1].severity, 'change');
  assert.equal(validPins[2].severity, 'blocker');
  assert.equal(validPins[3].severity, 'warning');
  assert.equal(validPins[4].severity, 'info');

  assert.throws(() => validatePins('not-an-array'), /pins must be an array/);
  assert.throws(() => validatePins([{ id: 'p1', severity: 'critical' }]), /invalid severity/);
  assert.throws(() => validatePins([{ id: 'p1', resolved: 'yes' }]), /resolved must be a boolean/);
  assert.throws(() => validatePins([{ id: 'p1', xPct: 105 }]), /invalid xPct/);
  assert.throws(() => validatePins([{ id: '' }]), /requires a string id/);

  const validZones = validateFreezeZones([
    { id: ' fz1 ', label: ' FDIC ', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0.5, tolerancePct: 1.5, violated: false }
  ]);
  assert.equal(validZones[0].id, 'fz1');
  assert.equal(validZones[0].label, 'FDIC');

  assert.throws(() => validateFreezeZones(null), /freezeZones must be an array/);
  assert.throws(() => validateFreezeZones([{ id: '', label: 'FDIC' }]), /requires a string id/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: '   ' }]), /requires a string label/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'FDIC', wPct: 0 }]), /wPct > 0/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'FDIC', hPct: 0 }]), /hPct > 0/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'FDIC', xPct: -1 }]), /invalid xPct/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'FDIC', driftPct: -0.1 }]), /invalid driftPct/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'FDIC', violated: 'no' }]), /violated must be a boolean/);
});

test('getProofState is strictly read-only: computes default baseline/active IDs in memory without saving or hitting PUT /properties', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let putCalls = 0;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (opts?.method === 'PUT') {
        putCalls++;
        return jsonRes(403, { errorMessages: ['Read-only user cannot edit issue properties'] });
      }
      if (String(url).startsWith('/rest/api/3/issue/MKT-50')) {
        return jsonRes(200, {
          fields: {
            summary: 'Read-only proof',
            status: { name: 'In Review' },
            project: { key: 'MKT' },
            attachment: [
              { id: '101', filename: 'banner_v1.png', mimeType: 'image/png', size: 1000, created: '2026-01-01T00:00:00Z' },
              { id: '102', filename: 'banner_v2.png', mimeType: 'image/png', size: 1200, created: '2026-01-02T00:00:00Z' }
            ]
          }
        });
      }
      return jsonRes(200, {});
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const state = await handler.getProofState({ payload: { issueKey: 'MKT-50' }, context: {} });
  assert.equal(state.record.baselineAttachmentId, '101');
  assert.equal(state.record.activeAttachmentId, '102');
  assert.equal(putCalls, 0, 'getProofState must never call PUT /properties on read');
  assert.equal(kvsMap.size, 0, 'getProofState must not write to KVS on read');
});

test('auditAndPinBrandViolations auto-resolves stale v2 Rovo blockers when compliant v3 is audited while keeping human pins', async (t) => {
  const { auditAndPinBrandViolations } = await importWithForgeMocks(t, 'src/storage.js');
  const kvsMap = new Map();
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  kvsMap.set('proof:MKT-60', {
    issueKey: 'MKT-60',
    activeAttachmentId: 'v2',
    pins: [
      {
        id: 'human-1',
        attachmentId: 'v2',
        severity: 'change',
        author: 'Maya',
        authorType: 'human',
        text: 'Tweak kerning',
        resolved: false
      }
    ]
  });
  kvsMap.set('copy:MKT-60:v2', DEMO_COPY_LAYERS['novacard_banner_v2_agency.png']);
  const r2 = await auditAndPinBrandViolations('MKT-60');
  assert.equal(r2.findingCount, 1);
  assert.equal(r2.gate.allowed, false);

  // Switch active attachment to compliant v3 (simulating Figma/Photoshop/Zapier/CLI ingest) and re-audit.
  const recAfterV2 = kvsMap.get('proof:MKT-60');
  recAfterV2.activeAttachmentId = 'v3';
  kvsMap.set('proof:MKT-60', recAfterV2);
  kvsMap.set('copy:MKT-60:v3', DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png']);

  const r3 = await auditAndPinBrandViolations('MKT-60');
  assert.equal(r3.findingCount, 0);
  assert.equal(r3.gate.allowed, true, 'compliant v3 audit must clear the gate');
  const finalPins = kvsMap.get('proof:MKT-60').pins;
  const v2RovoPins = finalPins.filter((p) => p.authorType === 'rovo' && p.attachmentId === 'v2');
  assert.equal(v2RovoPins.length, 1);
  assert.ok(v2RovoPins.every((p) => p.resolved === true), 'stale v2 Rovo blockers must auto-resolve');
  const humanPin = finalPins.find((p) => p.id === 'human-1');
  assert.equal(humanPin.resolved, false, 'human pins must not be auto-resolved');
});

test('saveProofMutations guards pendingVerification with evaluatedAttachmentId', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    [
      'proof:MKT-70',
      {
        issueKey: 'MKT-70',
        baselineAttachmentId: 'v1',
        activeAttachmentId: 'v3',
        pendingVerification: true,
        freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }],
        pins: []
      }
    ]
  ]);

  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Mismatched evaluatedAttachmentId must NOT clear pendingVerification.
  const stale = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-70',
      evaluatedAttachmentId: 'v2',
      freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }]
    },
    context: {}
  });
  assert.equal(stale.record.pendingVerification, true, 'stale attachment evaluation must not clear pendingVerification');

  // Matching evaluatedAttachmentId clears pendingVerification.
  const matched = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-70',
      evaluatedAttachmentId: 'v3',
      freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 4.5, violated: true, evaluatedAttachmentId: 'v3' }]
    },
    context: {}
  });
  assert.equal(matched.record.pendingVerification, false, 'matching evaluatedAttachmentId clears pendingVerification');
  assert.equal(matched.record.gate.allowed, false, 'violated zone still blocks the gate');
});

test('fetchConfluenceBrandGuidelines queries the exact seeded title first and falls back to first 50 current pages when absent', async (t) => {
  const { fetchConfluenceBrandGuidelines, SEEDED_BRAND_GUIDE_TITLE } = await importWithForgeMocks(t, 'src/storage.js');
  const urls = [];
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async () => jsonRes(204),
    requestConfluence: async (url) => {
      urls.push(String(url));
      if (urls.length === 1) {
        return jsonRes(200, {
          results: [
            {
              id: 'pg-seeded',
              title: SEEDED_BRAND_GUIDE_TITLE,
              body: { storage: { value: '<p>BANNED: hidden fee free</p>' } }
            }
          ]
        });
      }
      return jsonRes(200, { results: [] });
    }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const guide = await fetchConfluenceBrandGuidelines();
  assert.equal(urls.length, 1);
  assert.match(urls[0], /title=NovaCard Brand & Regulatory Compliance Guidelines/);
  assert.match(urls[0], /status=current/);
  assert.equal(guide.pages[0].id, 'pg-seeded');
  const bannedRule = guide.rules.find((r) => r.id === 'rule-confluence-banned');
  assert.ok(bannedRule && new RegExp(bannedRule.pattern, 'i').test('hidden fee free'));
});

test('seedGoldenDemo, uploadFixedV3, and createLinkedJiraTask enforce upfront EDIT_ISSUES before uploading or creating artifacts', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  let mutations = 0;
  globalThis.__forgeMock = {
    kvs: new Map([['proof:MKT-80', { issueKey: 'MKT-80', freezeZones: [], pins: [] }]]),
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: false });
      if (opts?.method === 'POST' || opts?.method === 'PUT') mutations++;
      return jsonRes(200, {});
    },
    requestConfluence: async () => { mutations++; return jsonRes(200, {}); }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(handler.seedGoldenDemo({ payload: { issueKey: 'MKT-80' }, context: {} }), /EDIT_ISSUES/);
  await assert.rejects(handler.uploadFixedV3({ payload: { issueKey: 'MKT-80' }, context: {} }), /EDIT_ISSUES/);
  await assert.rejects(handler.createLinkedJiraTask({ payload: { issueKey: 'MKT-80' }, context: {} }), /EDIT_ISSUES/);
  assert.equal(mutations, 0, 'denied EDIT_ISSUES must prevent all uploads and issue/Confluence creations');
});

test('attachCertificate validates non-empty PNG magic bytes, 5 MB cap, and requires proof attachment or freeze zone', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([['proof:MKT-85', { issueKey: 'MKT-85', freezeZones: [], pins: [] }]]);
  let uploads = 0;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url).endsWith('/attachments')) { uploads++; return jsonRes(200, [{ id: 'cert-99' }]); }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Empty issue with no attachment and no freeze zones is rejected.
  await assert.rejects(
    handler.attachCertificate({ payload: { issueKey: 'MKT-85', dataUri: `data:image/png;base64,${PNG_B64}` }, context: {} }),
    /No proof found/
  );

  // Add active attachment so proof exists.
  kvsMap.set('proof:MKT-85', { issueKey: 'MKT-85', activeAttachmentId: 'att-1', freezeZones: [], pins: [] });

  // Invalid base64 rejected.
  await assert.rejects(
    handler.attachCertificate({ payload: { issueKey: 'MKT-85', dataUri: 'data:image/png;base64,@@@@' }, context: {} }),
    /valid base64/
  );

  // Non-PNG bytes rejected.
  await assert.rejects(
    handler.attachCertificate({ payload: { issueKey: 'MKT-85', dataUri: `data:image/png;base64,${JPG_B64}` }, context: {} }),
    /not a valid PNG/
  );

  // Over 5 MB PNG rejected.
  const bigPng = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
  PNG_BUF.copy(bigPng, 0);
  await assert.rejects(
    handler.attachCertificate({ payload: { issueKey: 'MKT-85', dataUri: `data:image/png;base64,${bigPng.toString('base64')}` }, context: {} }),
    /5 MB/
  );
  assert.equal(uploads, 0, 'invalid certificates must never upload');
});

test('mutation resolvers return hydrated copyLayers so frontend preserves text layer state', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const layer = { blocks: [{ text: '0% Introductory APR for 12 Months. Member FDIC. Variable APR applies.', xPct: 50, yPct: 90 }] };
  const kvsMap = new Map([
    [
      'proof:MKT-90',
      {
        issueKey: 'MKT-90',
        baselineAttachmentId: 'att-1',
        activeAttachmentId: 'att-1',
        freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }],
        pins: [{ id: 'pin-1', severity: 'change', text: 'Check contrast', resolved: false }]
      }
    ],
    ['copy:MKT-90:att-1', layer]
  ]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url).endsWith('/attachments')) return jsonRes(200, [{ id: 'cert-1' }]);
      if (String(url) === '/rest/api/3/issue' && opts?.method === 'POST') return jsonRes(201, { key: 'MKT-91' });
      if (String(url).startsWith('/rest/api/3/issue/MKT-90?fields=project,summary')) {
        return jsonRes(200, { fields: { project: { key: 'MKT' }, summary: 'Parent' } });
      }
      if (String(url).includes('/createmeta/')) return jsonRes(200, { issueTypes: [{ id: '10001', name: 'Task', subtask: false }] });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const rMut = await handler.saveProofMutations({
    payload: { issueKey: 'MKT-90', pins: [{ id: 'pin-1', severity: 'change', text: 'Check contrast', resolved: false }] },
    context: {}
  });
  assert.deepEqual(rMut.record.copyLayers['att-1'], layer, 'saveProofMutations must hydrate copyLayers');

  const rReply = await handler.addPinReply({
    payload: { issueKey: 'MKT-90', pinId: 'pin-1', text: 'Updated!', author: 'Maya' },
    context: {}
  });
  assert.deepEqual(rReply.record.copyLayers['att-1'], layer, 'addPinReply must hydrate copyLayers');

  const rLink = await handler.createLinkedJiraTask({
    payload: { issueKey: 'MKT-90', pinId: 'pin-1' },
    context: {}
  });
  assert.deepEqual(rLink.record.copyLayers['att-1'], layer, 'createLinkedJiraTask must hydrate copyLayers');

  const rAudit = await handler.runBrandAudit({ payload: { issueKey: 'MKT-90' }, context: {} });
  assert.deepEqual(rAudit.record.copyLayers['att-1'], layer, 'runBrandAudit must hydrate copyLayers');

  const rCert = await handler.attachCertificate({
    payload: { issueKey: 'MKT-90', dataUri: `data:image/png;base64,${PNG_B64}` },
    context: { accountId: 'acct-reviewer' }
  });
  assert.deepEqual(rCert.record.copyLayers['att-1'], layer, 'attachCertificate must hydrate copyLayers');
});

test('validateIngestPayload normalizes unrecognized extensions consistently with validateRawIngestFile', () => {
  const jsonResHtml = validateIngestPayload(
    ingestBody({ filename: 'evil.html', mimeType: 'image/png', base64Data: PNG_B64 }),
    ''
  );
  assert.equal(jsonResHtml.ok, true);
  assert.equal(jsonResHtml.value.filename, 'evil.html.png');

  const rawResHtml = validateRawIngestFile({
    body: PNG_BUF,
    mimeType: 'image/png',
    filename: 'evil.html'
  });
  assert.equal(rawResHtml.ok, true);
  assert.equal(rawResHtml.value.filename, 'evil.html.png');
});

test('validateFreezeZones accepts positive integer page (default 1) and rejects page 0 or negative/float values', () => {
  const zones = validateFreezeZones([
    { id: 'fz-p1', label: 'Page 1 default', xPct: 5, yPct: 10, wPct: 40, hPct: 15 },
    { id: 'fz-p2', label: 'Page 2 footer', xPct: 5, yPct: 80, wPct: 90, hPct: 12, page: 2 }
  ]);
  assert.equal(zones[0].page, 1);
  assert.equal(zones[1].page, 2);

  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'Bad', page: 0 }]), /positive integer/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'Bad', page: -1 }]), /positive integer/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'Bad', page: 1.5 }]), /positive integer/);
  assert.throws(() => validateFreezeZones([{ id: 'z1', label: 'Bad', page: '2' }]), /positive integer/);
});

test('Fix 1: getProofState returns latestAttachmentId & currentUserName, advances stale activeAttachmentId in memory, and onIssueUpdated advances activeAttachmentId', async (t) => {
  const { handler, onIssueUpdated } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-110',
    {
      issueKey: 'MKT-110',
      baselineAttachmentId: '101',
      activeAttachmentId: '101',
      freezeZones: [{ id: 'fz-1', label: 'Disclaimer', violated: false, driftPct: 0 }],
      pins: []
    }
  ]]);
  let myselfOk = true;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url) === '/rest/api/3/myself') {
        return myselfOk ? jsonRes(200, { displayName: 'Elena Vance' }) : jsonRes(403);
      }
      if (String(url).startsWith('/rest/api/3/issue/MKT-110')) {
        return jsonRes(200, {
          fields: {
            summary: 'Banner v4',
            status: { name: 'In Review' },
            project: { key: 'MKT' },
            attachment: [
              { id: '101', filename: 'banner_v1.png', mimeType: 'image/png', size: 1000, created: '2026-01-01T00:00:00Z' },
              { id: '104', filename: 'banner_v4.png', mimeType: 'image/png', size: 1200, created: '2026-01-04T00:00:00Z' }
            ]
          }
        });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const state = await handler.getProofState({ payload: { issueKey: 'MKT-110' }, context: {} });
  assert.equal(state.latestAttachmentId, '104');
  assert.equal(state.currentUserName, 'Elena Vance');
  assert.equal(state.record.activeAttachmentId, '104', 'stale activeAttachmentId must advance to latestAttachmentId in memory');

  myselfOk = false;
  const fallbackState = await handler.getProofState({ payload: { issueKey: 'MKT-110' }, context: {} });
  assert.equal(fallbackState.currentUserName, 'Jira User');

  // onIssueUpdated advances activeAttachmentId to newest external attachment ID and clears approval.
  await onIssueUpdated({
    issue: { key: 'MKT-110' },
    changelog: { items: [{ field: 'Attachment', to: '105', toString: 'banner_v5.png' }] }
  });
  const afterTrigger = kvsMap.get('proof:MKT-110');
  assert.equal(afterTrigger.activeAttachmentId, '105');
  assert.equal(afterTrigger.pendingVerification, true);
  assert.equal(afterTrigger.approvedAt, null);
  assert.equal(afterTrigger.approvedBy, null);
});

test('Fix 1: saveProofMutations initializes baseline/active on fresh issue, refuses stale v1 evaluation when v2 is newest, and refuses Set base on active while Freeze-Magnet is violated', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let jiraAttachments = [
    { id: '201', filename: 'flyer_v1.png', mimeType: 'image/png', size: 1000, created: '2026-01-01T00:00:00Z' }
  ];
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Marcus Chen' });
      if (String(url).startsWith('/rest/api/3/issue/MKT-120')) {
        return jsonRes(200, {
          fields: {
            summary: 'Fresh proof',
            status: { name: 'In Progress' },
            project: { key: 'MKT' },
            attachment: jiraAttachments
          }
        });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // 1. Fresh issue first Lock Box save initializes baselineAttachmentId and activeAttachmentId from Jira attachments.
  const firstSave = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-120',
      evaluatedAttachmentId: '201',
      freezeZones: [{ id: 'fz-1', label: 'Legal Footer', owner: 'Reviewer', xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, page: 1 }],
      pins: [{ id: 'p-1', severity: 'info', author: 'Reviewer', text: 'Check alignment', resolved: false }],
      auditEntry: { actor: 'Reviewer', action: 'LOCK_BOX_ADDED', detail: 'Added Legal Footer' }
    },
    context: {}
  });
  assert.equal(firstSave.record.baselineAttachmentId, '201');
  assert.equal(firstSave.record.activeAttachmentId, '201');
  assert.equal(firstSave.record.freezeZones[0].owner, 'Marcus Chen', 'newly created zone owner Reviewer replaced with real user');
  assert.equal(firstSave.record.pins[0].author, 'Marcus Chen', 'newly created pin author Reviewer replaced with real user');
  assert.equal(firstSave.record.auditLog[0].actor, 'Marcus Chen', 'auditEntry actor stamped with real user');

  // 2. New v2 attachment arrives in Jira and locks pendingVerification.
  jiraAttachments = [
    { id: '201', filename: 'flyer_v1.png', mimeType: 'image/png', size: 1000, created: '2026-01-01T00:00:00Z' },
    { id: '202', filename: 'flyer_v2.png', mimeType: 'image/png', size: 1100, created: '2026-01-02T00:00:00Z' }
  ];
  const cur = kvsMap.get('proof:MKT-120');
  cur.pendingVerification = true;
  cur.activeAttachmentId = '202';
  kvsMap.set('proof:MKT-120', cur);

  // Caller attempts to downgrade activeAttachmentId to v1 and clear pendingVerification with evaluatedAttachmentId='201'.
  const downgradeAttempt = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-120',
      activeAttachmentId: '201',
      evaluatedAttachmentId: '201',
      freezeZones: [{ id: 'fz-1', label: 'Legal Footer', xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false }]
    },
    context: {}
  });
  assert.equal(downgradeAttempt.record.activeAttachmentId, '202', 'activeAttachmentId must stay pinned to latestAttachmentId');
  assert.equal(downgradeAttempt.record.pendingVerification, true, 'evaluating v1 while v2 is newest must NOT clear pendingVerification');

  // 3. Evaluating v2 marks the Freeze-Magnet violated and clears pendingVerification.
  const evaluatedV2 = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-120',
      evaluatedAttachmentId: '202',
      freezeZones: [{ id: 'fz-1', label: 'Legal Footer', xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 6.8, violated: true, evaluatedAttachmentId: '202' }]
    },
    context: {}
  });
  assert.equal(evaluatedV2.record.pendingVerification, false);
  assert.equal(evaluatedV2.record.gate.allowed, false);

  // 4. Attempting to set baselineAttachmentId === activeAttachmentId ('202') while violated is rejected.
  await assert.rejects(
    handler.saveProofMutations({
      payload: {
        issueKey: 'MKT-120',
        baselineAttachmentId: '202'
      },
      context: {}
    }),
    /Cannot set baseline to the active proof while a Freeze-Magnet is violated/
  );
  assert.equal(kvsMap.get('proof:MKT-120').baselineAttachmentId, '201');
});

test('Fix 2: uploadProofFile enforces permissions, rejects spoofed magic bytes, and uploads valid proofs with attribution', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let perms = { EDIT_ISSUES: false, CREATE_ATTACHMENTS: false };
  let uploadSeq = 300;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, perms);
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Priya Nair' });
      if (String(url).endsWith('/attachments')) {
        uploadSeq += 1;
        return jsonRes(200, [{ id: String(uploadSeq), filename: 'uploaded.png', mimeType: 'image/png', size: PNG_BUF.length }]);
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const validPayload = {
    issueKey: 'MKT-130',
    filename: 'bakery_v1.png',
    mimeType: 'image/png',
    base64Data: PNG_B64
  };

  // Missing EDIT_ISSUES rejected.
  await assert.rejects(handler.uploadProofFile({ payload: validPayload, context: {} }), /EDIT_ISSUES/);

  // Missing CREATE_ATTACHMENTS rejected.
  perms = { EDIT_ISSUES: true, CREATE_ATTACHMENTS: false };
  await assert.rejects(handler.uploadProofFile({ payload: validPayload, context: {} }), /CREATE_ATTACHMENTS/);

  perms = { EDIT_ISSUES: true, CREATE_ATTACHMENTS: true };

  // Spoofed magic bytes rejected before upload.
  await assert.rejects(
    handler.uploadProofFile({
      payload: {
        issueKey: 'MKT-130',
        filename: 'fake.png',
        mimeType: 'image/png',
        base64Data: Buffer.from('<html>not a png</html>').toString('base64')
      },
      context: {}
    }),
    /does not match declared type/
  );
  assert.equal(uploadSeq, 300, 'invalid file must never reach Jira attachments API');

  // Happy path: first upload sets both baselineAttachmentId and activeAttachmentId.
  const first = await handler.uploadProofFile({ payload: validPayload, context: {} });
  assert.equal(first.ok, true);
  assert.equal(first.attachment.id, '301');
  assert.equal(first.record.baselineAttachmentId, '301');
  assert.equal(first.record.activeAttachmentId, '301');
  assert.equal(first.record.pendingVerification, false);
  assert.ok(first.record.ingestedAttachmentIds.includes('301'));
  assert.equal(first.record.auditLog[0].actor, 'Priya Nair');
  assert.equal(first.record.auditLog[0].action, 'PROOF_UPLOADED');

  // Add a Freeze-Magnet and upload v2: pendingVerification becomes true and activeAttachmentId advances.
  const rec = kvsMap.get('proof:MKT-130');
  rec.freezeZones = [{ id: 'fz-1', label: 'Logo', xPct: 10, yPct: 10, wPct: 20, hPct: 20, driftPct: 0, violated: false }];
  rec.approvedAt = '2026-01-01T00:00:00.000Z';
  rec.approvedBy = 'Priya Nair';
  kvsMap.set('proof:MKT-130', rec);

  const second = await handler.uploadProofFile({
    payload: { issueKey: 'MKT-130', filename: 'bakery_v2.pdf', mimeType: 'application/pdf', base64Data: PDF_B64 },
    context: {}
  });
  assert.equal(second.ok, true);
  assert.equal(second.record.baselineAttachmentId, '301');
  assert.equal(second.record.activeAttachmentId, '302');
  assert.equal(second.record.pendingVerification, true);
  assert.equal(second.record.approvedAt, null);
  assert.equal(second.record.approvedBy, null);
});

test('Fix 3: attachCertificate stores real approvedBy displayName and validated approvedSha256 in record and auditLog', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-140',
    {
      issueKey: 'MKT-140',
      baselineAttachmentId: '401',
      activeAttachmentId: '402',
      freezeZones: [{ id: 'fz-1', label: 'Disclaimer', xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false }],
      pins: []
    }
  ]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Jordan Reyes' });
      if (String(url).endsWith('/attachments')) return jsonRes(200, [{ id: 'cert-401' }]);
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Invalid sha256 rejected.
  await assert.rejects(
    handler.attachCertificate({
      payload: { issueKey: 'MKT-140', dataUri: `data:image/png;base64,${PNG_B64}`, sha256: 'not-a-sha256' },
      context: {}
    }),
    /64-character hex/
  );

  const hash = 'A'.repeat(64);
  const res = await handler.attachCertificate({
    payload: { issueKey: 'MKT-140', dataUri: `data:image/png;base64,${PNG_B64}`, sha256: hash },
    context: { accountId: 'acct-reviewer' }
  });
  assert.equal(res.ok, true);
  assert.equal(res.record.approvedBy, 'Jordan Reyes');
  // The server binds the approval to the live attachment bytes. The viewer hash stays in the audit detail.
  assert.equal(res.record.approvedSha256, EMPTY_BODY_SHA256);
  assert.equal(res.record.auditLog[0].actor, 'Jordan Reyes');
  assert.match(res.record.auditLog[0].detail, /Jordan Reyes/);
  assert.match(res.record.auditLog[0].detail, new RegExp(hash.toLowerCase()));
});

test('Chunked upload: stageUploadChunk + chunked uploadProofFile + chunked attachCertificate reassemble and clean up KVS', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let perms = { EDIT_ISSUES: true, CREATE_ATTACHMENTS: true };
  let uploadSeq = 500;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, perms);
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Elena Vance' });
      if (String(url).endsWith('/attachments')) {
        uploadSeq += 1;
        return jsonRes(200, [{ id: String(uploadSeq), filename: 'chunked.png', mimeType: 'image/png', size: 120 }]);
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Permission enforcement on stageUploadChunk.
  perms = { EDIT_ISSUES: false, CREATE_ATTACHMENTS: true };
  await assert.rejects(
    handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: 'upload_abc123', chunkIndex: 0, totalChunks: 2, data: 'AAAA' },
      context: {}
    }),
    /EDIT_ISSUES/
  );
  perms = { EDIT_ISSUES: true, CREATE_ATTACHMENTS: false };
  await assert.rejects(
    handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: 'upload_abc123', chunkIndex: 0, totalChunks: 2, data: 'AAAA' },
      context: {}
    }),
    /CREATE_ATTACHMENTS/
  );

  // Input validation on stageUploadChunk.
  perms = { EDIT_ISSUES: true, CREATE_ATTACHMENTS: true };
  await assert.rejects(
    handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: 'bad', chunkIndex: 0, totalChunks: 2, data: 'AAAA' },
      context: {}
    }),
    /uploadId/
  );
  await assert.rejects(
    handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: 'upload_abc123', chunkIndex: 2, totalChunks: 2, data: 'AAAA' },
      context: {}
    }),
    /chunkIndex/
  );
  await assert.rejects(
    handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: 'upload_abc123', chunkIndex: 0, totalChunks: 41, data: 'AAAA' },
      context: {}
    }),
    /totalChunks/
  );
  await assert.rejects(
    handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: 'upload_abc123', chunkIndex: 0, totalChunks: 1, data: 'A'.repeat(180_001) },
      context: {}
    }),
    /180000/
  );

  // Stage 2 chunks for uploadProofFile.
  const mid = Math.ceil(PNG_B64.length / 2);
  const part0 = PNG_B64.slice(0, mid);
  const part1 = PNG_B64.slice(mid);
  const proofUploadId = 'proof_up_123456';
  assert.deepEqual(
    await handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: proofUploadId, chunkIndex: 0, totalChunks: 2, data: part0 },
      context: {}
    }),
    { ok: true }
  );
  assert.deepEqual(
    await handler.stageUploadChunk({
      payload: { issueKey: 'MKT-150', uploadId: proofUploadId, chunkIndex: 1, totalChunks: 2, data: part1 },
      context: {}
    }),
    { ok: true }
  );
  assert.ok(kvsMap.has(`upload_chunk:MKT-150:${proofUploadId}:0`));
  assert.ok(kvsMap.has(`upload_chunk:MKT-150:${proofUploadId}:1`));

  const uploaded = await handler.uploadProofFile({
    payload: {
      issueKey: 'MKT-150',
      filename: 'hero_chunked.png',
      mimeType: 'image/png',
      uploadId: proofUploadId,
      totalChunks: 2
    },
    context: {}
  });
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.attachment.id, '501');
  assert.equal(kvsMap.has(`upload_chunk:MKT-150:${proofUploadId}:0`), false, 'chunk 0 must be deleted after reassembly');
  assert.equal(kvsMap.has(`upload_chunk:MKT-150:${proofUploadId}:1`), false, 'chunk 1 must be deleted after reassembly');

  // Missing chunk throws AND cleans up existing chunks in finally.
  const partialUploadId = 'partial_up_1234';
  await handler.stageUploadChunk({
    payload: { issueKey: 'MKT-150', uploadId: partialUploadId, chunkIndex: 0, totalChunks: 2, data: part0 },
    context: {}
  });
  await assert.rejects(
    handler.uploadProofFile({
      payload: {
        issueKey: 'MKT-150',
        filename: 'partial.png',
        mimeType: 'image/png',
        uploadId: partialUploadId,
        totalChunks: 2
      },
      context: {}
    }),
    /Missing upload chunk 1/
  );
  assert.equal(kvsMap.has(`upload_chunk:MKT-150:${partialUploadId}:0`), false, 'partial chunk must be cleaned up on failure');

  // Chunked attachCertificate reassembles dataUri, validates PNG magic bytes, and cleans up chunks.
  const certDataUri = `data:image/png;base64,${PNG_B64}`;
  const certMid = Math.ceil(certDataUri.length / 2);
  const certUploadId = 'cert_up_1234567';
  await handler.stageUploadChunk({
    payload: { issueKey: 'MKT-150', uploadId: certUploadId, chunkIndex: 0, totalChunks: 2, data: certDataUri.slice(0, certMid) },
    context: {}
  });
  await handler.stageUploadChunk({
    payload: { issueKey: 'MKT-150', uploadId: certUploadId, chunkIndex: 1, totalChunks: 2, data: certDataUri.slice(certMid) },
    context: {}
  });
  const certHash = 'b'.repeat(64);
  const certRes = await handler.attachCertificate({
    payload: { issueKey: 'MKT-150', uploadId: certUploadId, totalChunks: 2, sha256: certHash },
    context: { accountId: 'acct-reviewer' }
  });
  assert.equal(certRes.ok, true);
  assert.equal(certRes.record.approvedBy, 'Elena Vance');
  assert.equal(certRes.record.approvedSha256, EMPTY_BODY_SHA256);
  assert.equal(kvsMap.has(`upload_chunk:MKT-150:${certUploadId}:0`), false, 'cert chunk 0 must be deleted');
  assert.equal(kvsMap.has(`upload_chunk:MKT-150:${certUploadId}:1`), false, 'cert chunk 1 must be deleted');
});

test('Multi-page PDF pendingVerification stays true when Page 2 zone has stale evaluatedAttachmentId and clears once all zones match', async (t) => {
  assert.equal(
    validateFreezeZones([
      { id: 'z1', label: 'P1', page: 1, evaluatedAttachmentId: 'pdf-2' },
      { id: 'z2', label: 'P2', page: 2, evaluatedAttachmentId: null }
    ])[1].evaluatedAttachmentId,
    null
  );
  assert.throws(
    () => validateFreezeZones([{ id: 'z1', label: 'Bad', evaluatedAttachmentId: 123 }]),
    /invalid evaluatedAttachmentId/
  );

  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-160',
    {
      issueKey: 'MKT-160',
      baselineAttachmentId: '601',
      activeAttachmentId: '602',
      pendingVerification: true,
      freezeZones: [
        { id: 'fz-p1', label: 'Page 1 Legal', page: 1, xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, evaluatedAttachmentId: '601' },
        { id: 'fz-p2', label: 'Page 2 Legal', page: 2, xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, evaluatedAttachmentId: '601' }
      ],
      pins: []
    }
  ]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Samira Patel' });
      if (String(url).startsWith('/rest/api/3/issue/MKT-160')) {
        return jsonRes(200, {
          fields: {
            summary: 'Multi-page brochure',
            status: { name: 'In Progress' },
            project: { key: 'MKT' },
            attachment: [
              { id: '601', filename: 'brochure_v1.pdf', mimeType: 'application/pdf', size: 1000, created: '2026-01-01T00:00:00Z' },
              { id: '602', filename: 'brochure_v2.pdf', mimeType: 'application/pdf', size: 1100, created: '2026-01-02T00:00:00Z' }
            ]
          }
        });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Page 1 evaluated on v2 ('602'), Page 2 still stale ('601'): pendingVerification MUST stay true!
  const partial = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-160',
      evaluatedAttachmentId: '602',
      freezeZones: [
        { id: 'fz-p1', label: 'Page 1 Legal', page: 1, xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, evaluatedAttachmentId: '602' },
        { id: 'fz-p2', label: 'Page 2 Legal', page: 2, xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, evaluatedAttachmentId: '601' }
      ]
    },
    context: {}
  });
  assert.equal(partial.record.pendingVerification, true, 'stale Page 2 zone must keep pendingVerification true');
  assert.equal(partial.record.gate.allowed, false);

  // Both pages evaluated on v2 ('602'): pendingVerification clears.
  const complete = await handler.saveProofMutations({
    payload: {
      issueKey: 'MKT-160',
      evaluatedAttachmentId: '602',
      freezeZones: [
        { id: 'fz-p1', label: 'Page 1 Legal', page: 1, xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, evaluatedAttachmentId: '602' },
        { id: 'fz-p2', label: 'Page 2 Legal', page: 2, xPct: 5, yPct: 85, wPct: 90, hPct: 10, driftPct: 0, violated: false, evaluatedAttachmentId: '602' }
      ]
    },
    context: {}
  });
  assert.equal(complete.record.pendingVerification, false, 'all zones evaluated for v2 clears pendingVerification');
  assert.equal(complete.record.gate.allowed, true);
});

test('Confluence MANDATORY rules enforce AND logic across all listed terms and remove invented section citations', async (t) => {
  const { auditAndPinBrandViolations, DEFAULT_BRAND_RULES, BUILT_IN_RULES_SOURCE } = await importWithForgeMocks(t, 'src/storage.js');

  assert.equal(DEFAULT_BRAND_RULES[0].source, BUILT_IN_RULES_SOURCE);
  assert.equal(DEFAULT_BRAND_RULES[0].source.includes('§'), false);
  const undersized = findUndersizedDisclaimers([{ text: 'Member FDIC disclaimer', xPct: 50, yPct: 90, fontSize: 8 }]);
  assert.equal(undersized[0].source, 'Disclaimer Legibility Rule');
  assert.equal(undersized[0].source.includes('§'), false);

  const kvsMap = new Map();
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(200, {
      results: [{
        id: 'pg-and',
        title: 'NovaCard Brand Guidelines',
        body: { storage: { value: '<p><strong>MANDATORY:</strong> Member FDIC, variable APR.</p>' } }
      }]
    })
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Only 1 of 2 mandatory terms present -> must FAIL.
  kvsMap.set('proof:MKT-170', { issueKey: 'MKT-170', activeAttachmentId: 'v1' });
  kvsMap.set('copy:MKT-170:v1', {
    blocks: [{ text: 'NovaCard Pro $59/mo. Member FDIC.', xPct: 50, yPct: 90 }]
  });
  const onlyOne = await auditAndPinBrandViolations('MKT-170');
  assert.equal(onlyOne.findingCount, 1, 'having only Member FDIC without variable APR must fail MANDATORY AND rule');
  assert.equal(onlyOne.findings[0].ruleId, 'rule-confluence-mandatory');
  assert.match(onlyOne.findings[0].matchedText, /variable APR/i);
  assert.equal(onlyOne.gate.allowed, false);

  // Both mandatory terms present -> must PASS.
  kvsMap.set('proof:MKT-171', { issueKey: 'MKT-171', activeAttachmentId: 'v1' });
  kvsMap.set('copy:MKT-171:v1', {
    blocks: [{ text: 'NovaCard Pro $59/mo. Member FDIC. 19.99% variable APR applies.', xPct: 50, yPct: 90 }]
  });
  const both = await auditAndPinBrandViolations('MKT-171');
  assert.equal(both.findingCount, 0, 'having both Member FDIC and variable APR must pass MANDATORY AND rule');
  assert.equal(both.gate.allowed, true);
});

test('seedGoldenDemo starts with pendingVerification true so Publish Gate fails closed immediately', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let attSeq = 700;
  const uploadedAttachments = [];
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url).endsWith('/attachments') && opts?.method === 'POST') {
        attSeq += 1;
        const att = {
          id: String(attSeq),
          filename: attSeq === 701 ? 'novacard_banner_v1.png' : 'novacard_banner_v2_agency.png',
          mimeType: 'image/png',
          size: 5000,
          created: `2026-01-0${attSeq - 700}T00:00:00Z`
        };
        uploadedAttachments.push(att);
        return jsonRes(200, [att]);
      }
      if (String(url).startsWith('/rest/api/3/issue/MKT-180')) {
        return jsonRes(200, {
          fields: {
            summary: 'NovaCard Demo',
            status: { name: 'To Do' },
            project: { key: 'MKT' },
            attachment: uploadedAttachments
          }
        });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const seeded = await handler.seedGoldenDemo({ payload: { issueKey: 'MKT-180' }, context: {} });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.record.pendingVerification, true, 'seeded demo must start pendingVerification: true');
  assert.equal(seeded.record.gate.allowed, false, 'seeded demo Publish Gate must fail closed immediately');
});

test('SHA-256 hash-chained audit ledger: passes intact chain, supports legacy entries, and detects tampered detail or actor', async (t) => {
  assert.deepEqual(verifyAuditChain([]), { valid: true, count: 0, brokenIndex: null });
  assert.deepEqual(
    verifyAuditChain([{ at: '2026-01-01T00:00:00.000Z', actor: 'Legacy', action: 'OLD', detail: 'unchained' }]),
    { valid: true, count: 1, brokenIndex: null }
  );

  let log = [];
  log = appendHashedAuditEntry(log, { at: '2026-01-01T00:00:00.000Z', actor: 'Alice', action: 'UPLOAD', detail: 'v1.png' });
  log = appendHashedAuditEntry(log, { at: '2026-01-01T00:01:00.000Z', actor: 'Bob', action: 'VERIFY', detail: '0% drift' });
  log = appendHashedAuditEntry(log, { at: '2026-01-01T00:02:00.000Z', actor: 'Carol', action: 'APPROVE', detail: 'cleared' });

  assert.equal(log.length, 3);
  assert.equal(log[2].prevHash, 'GENESIS');
  assert.equal(log[1].prevHash, log[2].entryHash);
  assert.equal(log[0].prevHash, log[1].entryHash);
  assert.equal(log[2].entryHash, hashAuditEntry('GENESIS', log[2]));
  assert.deepEqual(verifyAuditChain(log), { valid: true, count: 3, brokenIndex: null });

  // Tamper detail on middle entry
  const tamperedDetail = log.map((e, i) => (i === 1 ? { ...e, detail: 'tampered detail' } : e));
  const detailRes = verifyAuditChain(tamperedDetail);
  assert.equal(detailRes.valid, false);
  assert.equal(detailRes.brokenIndex, 1);

  // Tamper actor on oldest entry
  const tamperedActor = log.map((e, i) => (i === 2 ? { ...e, actor: 'Mallory' } : e));
  const actorRes = verifyAuditChain(tamperedActor);
  assert.equal(actorRes.valid, false);
  assert.equal(actorRes.brokenIndex, 2);

  // Truncation at 500 entries remains valid back to oldest retained entry's prevHash,
  // also with the genesis anchor, because a full log is allowed to have dropped its first entry.
  let bigLog = [];
  for (let i = 0; i < 505; i += 1) {
    bigLog = appendHashedAuditEntry(bigLog, { actor: 'Bot', action: 'STEP', detail: `step-${i}` });
  }
  assert.equal(bigLog.length, 500);
  assert.notEqual(bigLog[499].prevHash, 'GENESIS');
  assert.deepEqual(verifyAuditChain(bigLog), { valid: true, count: 500, brokenIndex: null });
  assert.deepEqual(verifyAuditChain(bigLog, { genesisHash: 'f'.repeat(64) }), { valid: true, count: 500, brokenIndex: null });

  // A short log that lost its anchored genesis entry had its oldest entries deleted.
  const genesisHash = findAuditGenesisHash(log);
  assert.equal(genesisHash, log[2].entryHash);
  assert.deepEqual(verifyAuditChain(log, { genesisHash }), { valid: true, count: 3, brokenIndex: null });
  assert.deepEqual(verifyAuditChain(log.slice(0, 2), { genesisHash }), { valid: false, count: 2, brokenIndex: 1 });
  assert.deepEqual(verifyAuditChain([], { genesisHash }), { valid: false, count: 0, brokenIndex: 0 });

  // verifyAuditLedger resolver + getProofState.auditChain
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:MKT-190',
    { issueKey: 'MKT-190', activeAttachmentId: '1', freezeZones: [], pins: [], auditLog: log }
  ]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { BROWSE_PROJECTS: true });
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Alice' });
      if (String(url).startsWith('/rest/api/3/issue/MKT-190')) {
        return jsonRes(200, { fields: { summary: 'Audit Test', status: { name: 'Open' }, project: { key: 'MKT' }, attachment: [] } });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const ledgerOk = await handler.verifyAuditLedger({ payload: { issueKey: 'MKT-190' }, context: {} });
  assert.deepEqual(ledgerOk, { ok: true, valid: true, count: 3, brokenIndex: null });

  const stateRes = await handler.getProofState({ payload: { issueKey: 'MKT-190' }, context: {} });
  assert.deepEqual(stateRes.auditChain, { valid: true, count: 3, brokenIndex: null });
});

test('validatePublishGate: enforces Forge KVS gate, newer attachment check, audit chain integrity, and fails closed on errors', async (t) => {
  const { validatePublishGate } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let jiraAttachments = [];
  let jiraFailStatus = null;
  let jiraThrow = false;

  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (jiraThrow) throw new Error('Jira network timeout');
      if (jiraFailStatus) return jsonRes(jiraFailStatus, { errorMessages: ['boom'] });
      if (String(url).includes('?fields=attachment')) {
        return jsonRes(200, { fields: { attachment: jiraAttachments } });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Missing issueKey fails closed
  const missingKey = await validatePublishGate({});
  assert.equal(missingKey.result, false);
  assert.match(missingKey.errorMessage, /could not identify/i);

  // Non-PROOFLOCK issue (no KVS record) passes through
  const nonProof = await validatePublishGate({ issue: { key: 'OPS-99' } });
  assert.deepEqual(nonProof, { result: true });

  // Violated KVS record blocks even if Jira issue property were tampered to allowed: true
  const validAudit = appendHashedAuditEntry([], { actor: 'Alice', action: 'UPLOAD', detail: 'v1' });
  jiraAttachments = [
    { id: '101', filename: 'banner_v1.png', mimeType: 'image/png', created: '2026-01-01T00:00:00Z' }
  ];
  kvsMap.set('proof:MKT-200', {
    issueKey: 'MKT-200',
    activeAttachmentId: '101',
    pendingVerification: false,
    freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', violated: true, driftPct: 4.2 }],
    pins: [],
    auditLog: validAudit,
    gate: { allowed: true, summary: 'tampered cached gate' }
  });
  const blockedViolated = await validatePublishGate({ issue: { key: 'MKT-200' } });
  assert.equal(blockedViolated.result, false);
  assert.match(blockedViolated.errorMessage, /PROOFLOCK Blocked:.*FDIC Footer/);

  // Pending KVS record blocks
  kvsMap.set('proof:MKT-201', {
    issueKey: 'MKT-201',
    activeAttachmentId: '101',
    pendingVerification: true,
    freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', violated: false, driftPct: 0 }],
    pins: [],
    auditLog: validAudit
  });
  const blockedPending = await validatePublishGate({ issue: { key: 'MKT-201' } });
  assert.equal(blockedPending.result, false);
  assert.match(blockedPending.errorMessage, /pending Lock Box verification/i);

  // Newer Jira attachment than activeAttachmentId blocks
  jiraAttachments = [
    { id: '101', filename: 'banner_v1.png', mimeType: 'image/png', created: '2026-01-01T00:00:00Z' },
    { id: '102', filename: 'banner_v2.png', mimeType: 'image/png', created: '2026-01-02T00:00:00Z' }
  ];
  kvsMap.set('proof:MKT-202', {
    issueKey: 'MKT-202',
    activeAttachmentId: '101',
    pendingVerification: false,
    freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', violated: false, driftPct: 0 }],
    pins: [],
    auditLog: validAudit
  });
  const blockedNewer = await validatePublishGate({ issue: { key: 'MKT-202' } });
  assert.equal(blockedNewer.result, false);
  assert.match(blockedNewer.errorMessage, /newer proof attachment/i);

  // Tampered audit chain blocks
  const tamperedAudit = [{ ...validAudit[0], detail: 'forged' }];
  kvsMap.set('proof:MKT-203', {
    issueKey: 'MKT-203',
    activeAttachmentId: '102',
    pendingVerification: false,
    freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', violated: false, driftPct: 0 }],
    pins: [],
    auditLog: tamperedAudit
  });
  const blockedTampered = await validatePublishGate({ issue: { key: 'MKT-203' } });
  assert.equal(blockedTampered.result, false);
  assert.match(blockedTampered.errorMessage, /audit chain tamper detected/i);

  // Cleared record passes (certificate attachments are ignored when finding latest proof attachment)
  jiraAttachments = [
    { id: '101', filename: 'banner_v1.png', mimeType: 'image/png', created: '2026-01-01T00:00:00Z' },
    { id: '102', filename: 'banner_v2.png', mimeType: 'image/png', created: '2026-01-02T00:00:00Z' },
    { id: '103', filename: 'PROOFLOCK_CERTIFICATE_MKT-204_123.png', mimeType: 'image/png', created: '2026-01-03T00:00:00Z' }
  ];
  kvsMap.set('proof:MKT-204', {
    issueKey: 'MKT-204',
    activeAttachmentId: '102',
    pendingVerification: false,
    freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', violated: false, driftPct: 0 }],
    pins: [],
    auditLog: validAudit
  });
  // Strict SoD is the default and blocks an unapproved record. An admin explicitly turned it off here.
  const strictBlocked = await validatePublishGate({ issue: { key: 'MKT-204' } });
  assert.equal(strictBlocked.result, false);
  assert.match(strictBlocked.errorMessage, /independent approval is required/);
  kvsMap.set('sod_policy:MKT', { strict: false });
  const passed = await validatePublishGate({ issue: { key: 'MKT-204' } });
  assert.deepEqual(passed, { result: true });

  // Jira API error fails closed (HTTP 500 and thrown exception)
  jiraFailStatus = 500;
  const api500 = await validatePublishGate({ issue: { key: 'MKT-204' } });
  assert.equal(api500.result, false);
  assert.match(api500.errorMessage, /could not verify the proof gate/i);

  jiraFailStatus = null;
  jiraThrow = true;
  const apiThrow = await validatePublishGate({ issue: { key: 'MKT-204' } });
  assert.equal(apiThrow.result, false);
  assert.match(apiThrow.errorMessage, /could not verify the proof gate/i);
});

test('Separation of Duties: strict by default blocks self-approval and allows a second user; an admin can turn it off for solo approval', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  let attSeq = 800;

  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) {
        return permResponse(url, { BROWSE_PROJECTS: true, EDIT_ISSUES: true, CREATE_ATTACHMENTS: true, ADMINISTER_PROJECTS: true });
      }
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Elena Vance' });
      if (String(url).endsWith('/attachments') && opts?.method === 'POST') {
        attSeq += 1;
        return jsonRes(200, [{ id: String(attSeq), filename: 'proof.png', mimeType: 'image/png', size: 11, created: '2026-01-01T00:00:00Z' }]);
      }
      if (String(url).startsWith('/rest/api/3/issue/SOD-1')) {
        return jsonRes(200, {
          fields: {
            summary: 'SoD Campaign',
            status: { name: 'In Progress' },
            project: { key: 'SOD' },
            attachment: [{ id: '801', filename: 'proof.png', mimeType: 'image/png', size: 11, created: '2026-01-01T00:00:00Z' }]
          }
        });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Upload proof as acct-1
  const uploaded = await handler.uploadProofFile({
    payload: { issueKey: 'SOD-1', filename: 'proof.png', mimeType: 'image/png', base64Data: PNG_B64 },
    context: { accountId: 'acct-1' }
  });
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.record.uploadedByAccountId, 'acct-1');

  // Default policy is strict: true (fail closed), and getProofState surfaces selfApprovalWarning
  const defaultPolicy = await handler.getSodPolicy({ payload: { projectKey: 'SOD' }, context: {} });
  assert.deepEqual(defaultPolicy, { projectKey: 'SOD', strict: true });

  const stateSameUser = await handler.getProofState({ payload: { issueKey: 'SOD-1' }, context: { accountId: 'acct-1' } });
  assert.equal(stateSameUser.strictSod, true);
  assert.equal(stateSameUser.selfApprovalWarning, true);

  const certDataUri = `data:image/png;base64,${PNG_B64}`;

  // Self-approval is rejected for the uploader under the default policy
  await assert.rejects(
    handler.attachCertificate({
      payload: { issueKey: 'SOD-1', dataUri: certDataUri },
      context: { accountId: 'acct-1' }
    }),
    /Separation of duties: the account that uploaded this proof cannot self-approve it\./
  );

  // Second user (acct-2) is allowed under strict SoD
  const stateSecondUser = await handler.getProofState({ payload: { issueKey: 'SOD-1' }, context: { accountId: 'acct-2' } });
  assert.equal(stateSecondUser.strictSod, true);
  assert.equal(stateSecondUser.selfApprovalWarning, false);

  const secondCert = await handler.attachCertificate({
    payload: { issueKey: 'SOD-1', dataUri: certDataUri },
    context: { accountId: 'acct-2' }
  });
  assert.equal(secondCert.ok, true);
  assert.equal(secondCert.record.approvedByAccountId, 'acct-2', 'manual approval stores the approver account for strict SoD at publish');
  assert.equal(secondCert.certificate.payload.strictSod, true);

  // A project admin explicitly turns strict SoD off, so a solo judge can self-approve cleanly
  const savedPolicy = await handler.saveSodPolicy({
    payload: { projectKey: 'SOD', strict: false },
    context: { accountId: 'acct-1' }
  });
  assert.deepEqual(savedPolicy, { ok: true, projectKey: 'SOD', strict: false, strictSod: false });
  assert.equal(kvsMap.get('sod_policy:SOD').auditLog[0].action, 'SOD_POLICY_UPDATED');

  const soloCert = await handler.attachCertificate({
    payload: { issueKey: 'SOD-1', dataUri: certDataUri },
    context: { accountId: 'acct-1' }
  });
  assert.equal(soloCert.ok, true);

  // A proof attached directly in Jira makes its author the uploader of the current version.
  await handler.saveProofMutations({
    payload: { issueKey: 'SOD-1', freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }] },
    context: { accountId: 'acct-2' }
  });
  const { onIssueUpdated } = await importWithForgeMocks(t, 'src/index.js');
  await onIssueUpdated({
    issue: { key: 'SOD-1' },
    atlassianId: 'acct-2',
    changelog: { items: [{ field: 'Attachment', to: '802', toString: 'proof_v2.png' }] }
  });
  assert.equal(kvsMap.get('proof:SOD-1').uploadedByAccountId, 'acct-2');
});

test('computeGate: tamperFrozen always forces allowed false with a clear reason', async (t) => {
  const { computeGate } = await importWithForgeMocks(t, 'src/storage.js');
  const clean = computeGate({ freezeZones: [], pins: [] });
  assert.equal(clean.allowed, true);
  assert.equal(clean.tamperFrozen, false);

  const frozen = computeGate({ freezeZones: [], pins: [], tamperFrozen: true });
  assert.equal(frozen.allowed, false);
  assert.equal(frozen.tamperFrozen, true);
  assert.match(frozen.summary, /Audit chain tamper detected/);
});

test('Live tamper drill: runTamperDrill forges a historical entry, verifyAuditChain catches the exact index, gate freezes, clearTamperDrill restores the verified chain', async (t) => {
  const { handler, validatePublishGate } = await importWithForgeMocks(t, 'src/index.js');
  let auditLog = appendHashedAuditEntry([], { actor: 'Maya', action: 'PROOF_UPLOADED', detail: 'Uploaded v1.' });
  auditLog = appendHashedAuditEntry(auditLog, { actor: 'Leo', action: 'APPROVED_CERTIFICATE', detail: 'Approved v1.' });
  // Approval is optional here (an admin turned strict SoD off), so the drill alone decides the gate.
  const kvsMap = new Map([
    ['proof:DRL-1', { issueKey: 'DRL-1', activeAttachmentId: '901', freezeZones: [], pins: [], auditLog }],
    ['sod_policy:DRL', { strict: false }]
  ]);
  let canEdit = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: canEdit });
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Drill Lead' });
      if (String(url).startsWith('/rest/api/3/issue/DRL-1?fields=attachment')) {
        return jsonRes(200, { fields: { attachment: [{ id: '901', filename: 'a.png', mimeType: 'image/png', created: '2026-01-01T00:00:00Z' }] } });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(handler.runTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} }), /EDIT_ISSUES/);
  canEdit = true;
  assert.equal((await validatePublishGate({ issue: { key: 'DRL-1' } })).result, true, 'clean chain passes before the drill');

  const drill = await handler.runTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} });
  assert.equal(drill.ok, true);
  assert.equal(drill.detected, true);
  assert.equal(drill.tamperedIndex, 1);
  assert.deepEqual(drill.auditChain, { valid: false, count: 3, brokenIndex: 1 });
  assert.equal(drill.record.auditLog[0].action, 'TAMPER_DRILL_STARTED');
  assert.match(drill.record.auditLog[1].detail, /UNAUTHORIZED EDIT/);
  assert.equal(drill.record.tamperFrozen, true);
  assert.equal(drill.record.gate.allowed, false);
  assert.match(drill.record.gate.summary, /tamper/i);

  // Frozen gate blocks the workflow validator, approval, and a second drill.
  assert.equal((await validatePublishGate({ issue: { key: 'DRL-1' } })).result, false);
  await assert.rejects(
    handler.attachCertificate({ payload: { issueKey: 'DRL-1', dataUri: `data:image/png;base64,${PNG_B64}` }, context: { accountId: 'acct-9' } }),
    /Publish Gate is blocked/
  );
  await assert.rejects(handler.runTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} }), /already active/);

  // Other writes while frozen keep the freeze.
  await handler.saveProofMutations({ payload: { issueKey: 'DRL-1', pins: [] }, context: {} });
  assert.equal(kvsMap.get('proof:DRL-1').gate.allowed, false);

  const cleared = await handler.clearTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.restored, true);
  assert.equal(cleared.auditChain.valid, true);
  assert.equal(cleared.record.tamperFrozen, false);
  assert.equal(cleared.record.tamperDrill, null);
  assert.equal(cleared.record.gate.allowed, true);
  assert.equal(cleared.record.auditLog[0].action, 'TAMPER_DRILL_CLEARED');
  assert.equal(cleared.record.auditLog.find((e) => e.action === 'APPROVED_CERTIFICATE').detail, 'Approved v1.');
  assert.equal((await validatePublishGate({ issue: { key: 'DRL-1' } })).result, true);
  await assert.rejects(handler.clearTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} }), /No tamper drill is active/);

  // A real tamper outside the drill keeps the gate frozen after clear.
  await handler.runTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} });
  const rec = kvsMap.get('proof:DRL-1');
  const lastIndex = rec.auditLog.length - 1;
  rec.auditLog[lastIndex] = { ...rec.auditLog[lastIndex], detail: 'Real unauthorized edit.' };
  kvsMap.set('proof:DRL-1', rec);
  const stillFrozen = await handler.clearTamperDrill({ payload: { issueKey: 'DRL-1' }, context: {} });
  assert.equal(stillFrozen.ok, false);
  assert.equal(stillFrozen.record.tamperFrozen, true);
  assert.equal(stillFrozen.record.gate.allowed, false);

  // A drill needs history to forge.
  kvsMap.set('proof:DRL-2', { issueKey: 'DRL-2', auditLog: [] });
  await assert.rejects(handler.runTamperDrill({ payload: { issueKey: 'DRL-2' }, context: {} }), /no audit history/);
});

test('Semantic paraphrase layer: findParaphrasedClaim catches reworded banned claims and leaves compliant copy alone', () => {
  const hits = [
    ['Never pay interest again with NovaCard', 'semantic-no-interest-forever'],
    ['No interest, ever.', 'semantic-no-interest-forever'],
    ['Enjoy 0% APR for life', 'semantic-no-interest-forever'],
    ['100 percent safe for your savings', 'semantic-no-risk'],
    ['You can’t lose with this card', 'semantic-no-risk'],
    ['Everyone is approved, no credit check', 'semantic-assured-approval'],
    ['Never pay a fee on transfers', 'semantic-free-forever']
  ];
  for (const [text, ruleId] of hits) {
    assert.equal(findParaphrasedClaim(text)?.ruleId, ruleId, `"${text}" must match ${ruleId}`);
  }
  for (const text of [
    '0% Introductory APR for 12 Months on business purchases.',
    '*Subject to credit approval. 0% intro APR for 12 months, then 19.99% variable APR. Pro tier fee $59/mo billed monthly. Member FDIC.',
    'Artisan Sourdough Bakery - Fresh Croissants $4.50',
    '10% for life members only',
    ''
  ]) {
    assert.equal(findParaphrasedClaim(text), null, `"${text}" must not match`);
  }
});

test('auditAndPinBrandViolations: deterministic rules run first, semantic rules flag paraphrases on unflagged blocks only, with zero outbound fetch', async (t) => {
  const { auditAndPinBrandViolations } = await importWithForgeMocks(t, 'src/storage.js');
  const kvsMap = new Map();
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(404),
    fetch: async () => { throw new Error('outbound fetch is not allowed'); }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  kvsMap.set('proof:SEM-1', { issueKey: 'SEM-1', activeAttachmentId: 'a1' });
  kvsMap.set('copy:SEM-1:a1', {
    blocks: [
      { text: 'Never pay interest again!', xPct: 30, yPct: 30 },
      { text: 'Guaranteed: no risk at all', xPct: 30, yPct: 50 },
      { text: 'Open daily on Main Street', xPct: 30, yPct: 70 }
    ]
  });
  const res = await auditAndPinBrandViolations('SEM-1');
  assert.equal(res.findingCount, 2, 'one semantic finding plus one deterministic finding, no double pin');
  const semantic = res.findings.find((f) => f.ruleId === 'semantic-no-interest-forever');
  assert.equal(semantic.source, 'Semantic Paraphrase Rules');
  assert.equal(semantic.severity, 'blocker');
  assert.equal(res.findings.find((f) => f.fullBlockText === 'Guaranteed: no risk at all').ruleId, 'rule-no-guaranteed');
  assert.equal(res.gate.allowed, false);
});

test('verifyAuditChain allows unhashed legacy entries only as the oldest tail and rejects an unhashed entry newer than a hashed one', () => {
  const legacyTail = [
    { at: '2025-12-01T00:00:00.000Z', actor: 'Legacy', action: 'OLD_2', detail: 'before hashing' },
    { at: '2025-11-01T00:00:00.000Z', actor: 'Legacy', action: 'OLD_1', detail: 'before hashing' }
  ];
  let log = appendHashedAuditEntry(legacyTail, { at: '2026-01-01T00:00:00.000Z', actor: 'Alice', action: 'UPLOAD', detail: 'v1' });
  log = appendHashedAuditEntry(log, { at: '2026-01-02T00:00:00.000Z', actor: 'Bob', action: 'VERIFY', detail: '0% drift' });
  assert.equal(log[1].prevHash, 'GENESIS', 'the first hashed entry on a legacy tail starts a new chain');
  assert.deepEqual(verifyAuditChain(log), { valid: true, count: 4, brokenIndex: null });

  // An unsigned entry on top of the hashed chain is an unsigned insert.
  const unsignedNewest = [{ at: '2026-01-03T00:00:00.000Z', actor: 'Mallory', action: 'APPROVED_CERTIFICATE', detail: 'forged' }, ...log];
  assert.deepEqual(verifyAuditChain(unsignedNewest), { valid: false, count: 5, brokenIndex: 0 });

  // An unsigned entry between two hashed entries breaks the chain.
  const unsignedMiddle = [log[0], { actor: 'Mallory', action: 'NOTE', detail: 'inserted' }, ...log.slice(1)];
  assert.equal(verifyAuditChain(unsignedMiddle).valid, false);

  // An entry with only one of the two hash fields is never treated as legacy.
  const { prevHash, ...halfHashed } = log[0];
  assert.equal(typeof prevHash, 'string');
  assert.deepEqual(verifyAuditChain([halfHashed, ...log.slice(1)]), { valid: false, count: 4, brokenIndex: 0 });
});

test('computeGate fails closed on a broken audit chain and on strict SoD without an approval from a non-uploader account', async (t) => {
  const { computeGate } = await importWithForgeMocks(t, 'src/storage.js');
  const auditLog = appendHashedAuditEntry([], { actor: 'Alice', action: 'UPLOAD', detail: 'v1' });
  const clean = { freezeZones: [], pins: [], auditLog, uploadedByAccountId: 'acct-up' };
  assert.equal(computeGate(clean).allowed, true);

  const broken = computeGate({ ...clean, auditLog: [{ ...auditLog[0], detail: 'forged' }] });
  assert.equal(broken.allowed, false);
  assert.match(broken.summary, /Audit chain broken at entry 0/);

  // Without strict SoD, an unapproved clean record passes. With strict SoD it needs an approval.
  const noApproval = computeGate(clean, { strictSod: true });
  assert.equal(noApproval.allowed, false);
  assert.match(noApproval.summary, /independent approval is required/);

  const approved = { ...clean, approvedAt: '2026-01-02T00:00:00.000Z', approvedBy: 'Reviewer' };
  for (const approvedByAccountId of [null, undefined, 'acct-up']) {
    const gate = computeGate({ ...approved, approvedByAccountId }, { strictSod: true });
    assert.equal(gate.allowed, false, `approvedByAccountId=${approvedByAccountId} must not satisfy strict SoD`);
    assert.match(gate.summary, /not from a verified account other than the uploader/);
  }

  const independent = { ...approved, approvedByAccountId: 'acct-reviewer', approvedSha256: 'a'.repeat(64) };
  assert.equal(computeGate(independent, { strictSod: true, currentSha256: 'a'.repeat(64) }).allowed, true);
  const staleSha = computeGate(independent, { strictSod: true, currentSha256: 'b'.repeat(64) });
  assert.equal(staleSha.allowed, false);
  assert.match(staleSha.summary, /approved SHA-256 does not match/);

  // A broken chain still blocks a fully approved record.
  assert.equal(
    computeGate({ ...independent, auditLog: [{ ...auditLog[0], actor: 'Mallory' }] }, { strictSod: true, currentSha256: 'a'.repeat(64) }).allowed,
    false
  );
});

test('validateFreezeZones and saveProofMutations reject a Lock Box that extends past the proof edge', async (t) => {
  assert.throws(
    () => validateFreezeZones([{ id: 'z1', label: 'FDIC', xPct: 50, yPct: 10, wPct: 60, hPct: 10 }]),
    /right edge \(xPct \+ wPct > 100\)/
  );
  assert.throws(
    () => validateFreezeZones([{ id: 'z1', label: 'FDIC', xPct: 10, yPct: 90, wPct: 10, hPct: 20 }]),
    /bottom edge \(yPct \+ hPct > 100\)/
  );
  assert.equal(validateFreezeZones([{ id: 'z1', label: 'Full', xPct: 0, yPct: 0, wPct: 100, hPct: 100 }]).length, 1);
  assert.equal(validateFreezeZones([{ id: 'z1', label: 'Float', xPct: 10.1, yPct: 10.1, wPct: 89.9, hPct: 89.9 }]).length, 1);

  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const stored = {
    issueKey: 'MKT-210',
    freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }],
    pins: []
  };
  const kvsMap = new Map([['proof:MKT-210', structuredClone(stored)]]);
  let putCalls = 0;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (opts?.method === 'PUT') putCalls++;
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(
    handler.saveProofMutations({
      payload: { issueKey: 'MKT-210', freezeZones: [{ id: 'z1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 97, hPct: 12 }] },
      context: {}
    }),
    /right edge/
  );
  assert.deepEqual(kvsMap.get('proof:MKT-210'), stored, 'a rejected Lock Box must not change the stored record');
  assert.equal(putCalls, 0, 'a rejected Lock Box must not sync the issue property');
});

test('Confluence brand guide parser decodes HTML entities before it extracts rules', async (t) => {
  const { decodeHtmlEntities, fetchConfluenceBrandGuidelines } = await importWithForgeMocks(t, 'src/storage.js');
  assert.equal(decodeHtmlEntities('Brand &amp; Legal'), 'Brand & Legal');
  assert.equal(decodeHtmlEntities('&quot;0% forever&quot;'), '"0% forever"');
  assert.equal(decodeHtmlEntities('you can&#39;t lose'), "you can't lose");
  assert.equal(decodeHtmlEntities('&lt;b&gt;&nbsp;x'), '<b> x');
  assert.equal(decodeHtmlEntities('&amp;lt;'), '&lt;', '&amp; decodes last, so it never creates a new entity');
  assert.equal(decodeHtmlEntities(null), '');

  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(200, {
      results: [{
        id: 'pg-ent',
        title: 'Brand Compliance Guide',
        body: { storage: { value: '<p>BANNED: you can&#39;t miss, cash &amp; carry, &quot;sure thing&quot;</p>' } }
      }]
    })
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const guide = await fetchConfluenceBrandGuidelines();
  const bannedRule = guide.rules.find((r) => r.id === 'rule-confluence-banned');
  assert.ok(bannedRule, 'must build the banned-terms rule from entity-encoded storage HTML');
  const rx = new RegExp(bannedRule.pattern, 'i');
  assert.equal(rx.test("You can't miss this"), true, '&#39; must not cut the term at its semicolon');
  assert.equal(rx.test('Cash & carry deals'), true);
  assert.equal(rx.test('A sure thing'), true, 'quotes around a term are removed');
  assert.equal(rx.test('cash &amp; carry'), false, 'the rule matches decoded text, not raw entities');
  assert.doesNotMatch(guide.excerpt, /&amp;|&#39;|&quot;/);
});

test('getIngestConfig records the token creator so ingested proofs are attributed for Separation of Duties', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map();
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { CREATE_ATTACHMENTS: true });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const res = await handler.getIngestConfig({ payload: { issueKey: 'MKT-220' }, context: { accountId: 'acct-agency' } });
  assert.equal(res.ok, true);
  assert.equal(kvsMap.get('secret:ingest_token:MKT-220'), res.token);
  assert.equal(kvsMap.get('ingest_config:MKT-220').createdByAccountId, 'acct-agency');
});

test('Proof fingerprint: canonical JSON is key-order independent, drift is excluded, and findFingerprintMismatch reports each change', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: null, c: 'x' }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');

  const zoneA = { id: 'fz-a', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false };
  const zoneB = { id: 'fz-b', label: 'Price', xPct: 5, yPct: 55, wPct: 20, hPct: 14 };
  const auditLog = appendHashedAuditEntry([], { actor: 'Alice', action: 'UPLOAD', detail: 'v1' });
  const record = { freezeZones: [zoneA, zoneB], pins: [], auditLog };
  const fingerprint = computeProofFingerprint({ activeAttachmentSha256: 'a'.repeat(64), ...collectFingerprintInputs(record), auditHeadHash: auditLog[0].entryHash });

  const reordered = { ...record, freezeZones: [{ ...zoneB }, { ...zoneA, driftPct: 0.4 }] };
  assert.equal(
    computeProofFingerprint({ activeAttachmentSha256: 'a'.repeat(64), ...collectFingerprintInputs(reordered), auditHeadHash: auditLog[0].entryHash }),
    fingerprint,
    'zone order and a new drift measurement do not change the fingerprint'
  );

  const approved = { ...record, approvedFingerprint: fingerprint, approvedAuditHead: auditLog[0].entryHash };
  assert.equal(findFingerprintMismatch(approved, 'a'.repeat(64)), null);
  assert.match(findFingerprintMismatch(approved, 'b'.repeat(64)), /fingerprint mismatch/);
  assert.match(findFingerprintMismatch({ ...approved, freezeZones: [{ ...zoneA, xPct: 5 }, zoneB] }, 'a'.repeat(64)), /fingerprint mismatch/);
  assert.match(
    findFingerprintMismatch({ ...approved, pins: [{ id: 'p1', severity: 'blocker', resolved: false }] }, 'a'.repeat(64)),
    /fingerprint mismatch/
  );
  assert.match(findFingerprintMismatch({ ...approved, auditLog: [] }, 'a'.repeat(64)), /no longer in the audit log/);
  assert.match(findFingerprintMismatch(record, 'a'.repeat(64)), /no proof fingerprint/);
});

test('validatePublishGate two-phase: strict SoD needs an independent approval bound to the live SHA-256 and the proof fingerprint, and the signed certificate verifies offline', async (t) => {
  const { handler, validatePublishGate } = await importWithForgeMocks(t, 'src/index.js');
  const validAudit = appendHashedAuditEntry([], { actor: 'Uploader', action: 'PROOF_UPLOADED', detail: 'v1' });
  const kvsMap = new Map([[
    'proof:GATE-1',
    {
      issueKey: 'GATE-1',
      baselineAttachmentId: '501',
      activeAttachmentId: '501',
      uploadedByAccountId: 'acct-up',
      freezeZones: [{ id: 'fz-1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }],
      pins: [],
      auditLog: validAudit
    }
  ]]);
  let proofBytes = 'proof-v1-bytes';
  let contentStatus = 200;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Rita Reviewer' });
      if (String(url).startsWith('/rest/api/3/issue/GATE-1?fields=attachment')) {
        return jsonRes(200, { fields: { attachment: [{ id: '501', filename: 'banner.png', mimeType: 'image/png', created: '2026-01-01T00:00:00Z' }] } });
      }
      if (String(url) === '/rest/api/3/attachment/content/501') {
        if (contentStatus !== 200) return jsonRes(contentStatus);
        return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(proofBytes).buffer };
      }
      if (String(url).endsWith('/attachments') && opts?.method === 'POST') return jsonRes(200, [{ id: 'cert-1' }]);
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Phase one has not happened: strict SoD (the default) blocks publish.
  const unapproved = await validatePublishGate({ issue: { key: 'GATE-1' } });
  assert.equal(unapproved.result, false);
  assert.match(unapproved.errorMessage, /independent approval is required/);

  const approval = await handler.attachCertificate({
    payload: { issueKey: 'GATE-1', dataUri: `data:image/png;base64,${PNG_B64}` },
    context: { accountId: 'acct-reviewer' }
  });
  const liveSha256 = crypto.createHash('sha256').update(proofBytes).digest('hex');
  assert.equal(approval.record.approvedSha256, liveSha256);
  assert.match(approval.record.approvedFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(approval.certificate.payload.proofFingerprint, approval.record.approvedFingerprint);
  assert.equal(approval.certificate.signature.algorithm, 'Ed25519');
  assert.equal(approval.certificate.auditTrail[0].action, 'CERTIFICATE_EXPORTED');

  const stateRes = await handler.getProofState({ payload: { issueKey: 'GATE-1' }, context: {} });
  assert.equal(stateRes.certificate.payload.proofFingerprint, approval.record.approvedFingerprint);

  // Phase two: the live bytes and the record still match the approval.
  assert.deepEqual(await validatePublishGate({ issue: { key: 'GATE-1' } }), { result: true });

  // Offline verification outside Jira with the zero-dependency script.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-cert-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const certificatePath = path.join(tmp, 'certificate.json');
  const proofPath = path.join(tmp, 'banner.png');
  fs.writeFileSync(certificatePath, JSON.stringify(approval.certificate));
  fs.writeFileSync(proofPath, proofBytes);
  const verifierPath = path.join(REPO_ROOT, 'scripts/verify-certificate.mjs');
  const verifierOutput = execFileSync(process.execPath, [verifierPath, certificatePath, proofPath], { encoding: 'utf8' });
  assert.match(verifierOutput, /PASS {2}Ed25519 signature/);
  assert.match(verifierOutput, /PASS {2}Proof fingerprint/);
  assert.doesNotMatch(verifierOutput, /FAIL/);
  fs.writeFileSync(proofPath, 'swapped-bytes');
  assert.throws(() => execFileSync(process.execPath, [verifierPath, certificatePath, proofPath], { encoding: 'utf8', stdio: 'pipe' }));
  const forged = { ...approval.certificate, payload: { ...approval.certificate.payload, approvedBy: 'Mallory' } };
  fs.writeFileSync(certificatePath, JSON.stringify(forged));
  assert.throws(() => execFileSync(process.execPath, [verifierPath, certificatePath], { encoding: 'utf8', stdio: 'pipe' }));

  // The attachment bytes change in Jira after approval: blocked.
  proofBytes = 'proof-v1-bytes-swapped';
  const swapped = await validatePublishGate({ issue: { key: 'GATE-1' } });
  assert.equal(swapped.result, false);
  assert.match(swapped.errorMessage, /approved SHA-256 does not match/);
  proofBytes = 'proof-v1-bytes';

  // A Lock Box moves after approval: the fingerprint no longer matches.
  kvsMap.get('proof:GATE-1').freezeZones[0].xPct = 5;
  const moved = await validatePublishGate({ issue: { key: 'GATE-1' } });
  assert.equal(moved.result, false);
  assert.match(moved.errorMessage, /fingerprint mismatch/);
  kvsMap.get('proof:GATE-1').freezeZones[0].xPct = 4;
  assert.deepEqual(await validatePublishGate({ issue: { key: 'GATE-1' } }), { result: true });

  // Jira cannot serve the attachment: fail closed.
  contentStatus = 500;
  const jiraDown = await validatePublishGate({ issue: { key: 'GATE-1' } });
  assert.equal(jiraDown.result, false);
  assert.match(jiraDown.errorMessage, /could not verify the proof gate/i);
});

test('getComplianceRadar counts blocked, cleared, and tampered proofs with top clauses and mean revisions across browsable projects', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    ['project_index:RAD', { 'RAD-1': {}, 'RAD-2': {}, 'RAD-3': {} }],
    ['proof:RAD-1', { issueKey: 'RAD-1', activeAttachmentId: '3', ingestedAttachmentIds: ['1', '2', '3'], freezeZones: [], pins: [] }],
    ['proof:RAD-2', {
      issueKey: 'RAD-2',
      activeAttachmentId: '4',
      ingestedAttachmentIds: ['4'],
      freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', violated: true, driftPct: 4.2 }],
      pins: [{ id: 'p1', severity: 'blocker', resolved: false, title: 'No Unsubstantiated Guarantees' }]
    }],
    ['proof:RAD-3', { issueKey: 'RAD-3', activeAttachmentId: '5', tamperFrozen: true, freezeZones: [], pins: [] }]
  ]);
  let canBrowse = true;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { BROWSE_PROJECTS: canBrowse });
      if (String(url).startsWith('/rest/api/3/project/search')) return jsonRes(200, { values: [{ key: 'RAD' }, { key: 'EMPTY' }] });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const radar = await handler.getComplianceRadar({ payload: {}, context: { extension: { type: 'jira:dashboardGadget' } } });
  assert.equal(radar.totalProofs, 3);
  assert.equal(radar.clearedCount, 1);
  assert.equal(radar.blockedCount, 2);
  assert.equal(radar.tamperedCount, 1);
  assert.equal(radar.meanRevisions, 1.67);
  assert.deepEqual(radar.projectBreakdown, [{ projectKey: 'RAD', totalProofs: 3, blockedCount: 2, clearedCount: 1, tamperedCount: 1 }]);
  assert.deepEqual(
    radar.topViolatedClauses.map((c) => c.clause).sort(),
    ['Lock Box: FDIC Footer', 'No Unsubstantiated Guarantees']
  );

  canBrowse = false;
  await assert.rejects(handler.getComplianceRadar({ payload: { projectKey: 'RAD' }, context: {} }), /Browse Projects/);
});

test('Lock Box templates: save from an issue, replace by name, apply to another issue with pending verification, and reject bad input', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    ['proof:TPL-1', {
      issueKey: 'TPL-1',
      freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 3.1, violated: true, owner: 'Legal' }],
      pins: []
    }],
    ['proof:TPL-2', {
      issueKey: 'TPL-2',
      baselineAttachmentId: 'a1',
      activeAttachmentId: 'a2',
      approvedAt: '2026-01-01T00:00:00.000Z',
      approvedBy: 'Rita',
      freezeZones: [],
      pins: []
    }]
  ]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Lena Legal' });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const saved = await handler.saveLockBoxTemplate({ payload: { issueKey: 'TPL-1', name: 'FDIC footer set' }, context: {} });
  assert.equal(saved.projectKey, 'TPL');
  assert.equal(saved.template.zones.length, 1);
  assert.equal(saved.template.zones[0].driftPct, undefined, 'drift results are not part of a template');
  assert.equal(saved.template.zones[0].violated, undefined);
  assert.equal(saved.template.updatedBy, 'Lena Legal');

  const again = await handler.saveLockBoxTemplate({ payload: { issueKey: 'TPL-1', name: 'fdic FOOTER set' }, context: {} });
  assert.equal(again.template.id, saved.template.id, 'the same name replaces the template');
  const listed = await handler.listLockBoxTemplates({ payload: { projectKey: 'TPL' }, context: {} });
  assert.equal(listed.templates.length, 1);

  const applied = await handler.applyLockBoxTemplate({ payload: { issueKey: 'TPL-2', templateId: saved.template.id }, context: {} });
  assert.equal(applied.appliedCount, 1);
  assert.equal(applied.record.freezeZones[0].id, `${saved.template.id}:fz-1`);
  assert.equal(applied.record.pendingVerification, true, 'new Lock Boxes must be measured before the gate clears');
  assert.equal(applied.record.approvedAt, null, 'applying a template voids the earlier approval');
  assert.equal(applied.record.gate.allowed, false);
  assert.equal(applied.record.auditLog[0].action, 'LOCK_BOX_TEMPLATE_APPLIED');

  await assert.rejects(handler.applyLockBoxTemplate({ payload: { issueKey: 'TPL-2', templateId: 'tpl-missing' }, context: {} }), /was not found/);
  await assert.rejects(handler.saveLockBoxTemplate({ payload: { projectKey: 'TPL', name: '  ', zones: [] }, context: {} }), /name is required/);
  await assert.rejects(handler.saveLockBoxTemplate({ payload: { projectKey: 'TPL', name: 'Empty', zones: [] }, context: {} }), /at least one Lock Box/);
});

test('getGuidelineImpact checks every proof read-only, falls back to built-in rules on Confluence 404, and flags proofs that a new Confluence rule breaks', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    ['project_index:GDL', { 'GDL-1': {}, 'GDL-2': {}, 'GDL-3': {} }],
    ['proof:GDL-1', { issueKey: 'GDL-1', activeAttachmentId: 'g1', freezeZones: [], pins: [] }],
    ['copy:GDL-1:g1', { blocks: [{ text: 'Instant approval for business owners. Member FDIC.', xPct: 50, yPct: 80 }] }],
    ['proof:GDL-2', { issueKey: 'GDL-2', activeAttachmentId: 'g2', approvedAt: '2026-01-01T00:00:00.000Z', freezeZones: [], pins: [] }],
    ['copy:GDL-2:g2', { blocks: [{ text: 'Guaranteed 0% Forever!', xPct: 30, yPct: 40 }] }],
    ['proof:GDL-3', { issueKey: 'GDL-3', freezeZones: [], pins: [] }]
  ]);
  let confluenceUp = false;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      return jsonRes(204);
    },
    requestConfluence: async () => {
      if (!confluenceUp) return jsonRes(404);
      return jsonRes(200, { results: [{ id: 'pg-1', title: 'Brand Compliance Guide', body: { storage: { value: '<p>BANNED: instant approval</p>' } } }] });
    }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const offline = await handler.getGuidelineImpact({ payload: { projectKey: 'GDL' }, context: {} });
  assert.equal(offline.guidelineSource, 'Built-in Brand & Compliance Rules');
  assert.equal(offline.checkedCount, 2);
  assert.deepEqual(offline.withoutCopy, ['GDL-3']);
  assert.deepEqual(offline.affected.map((a) => a.issueKey), ['GDL-2']);
  assert.equal(offline.affected[0].approved, true, 'an approved proof that breaks the rules is reported too');
  assert.equal(offline.affected[0].violatedClauses[0].ruleId, 'rule-no-guaranteed');
  assert.equal(kvsMap.get('proof:GDL-2').pins.length, 0, 'guideline impact writes no pins');

  confluenceUp = true;
  const live = await handler.getGuidelineImpact({ payload: { projectKey: 'GDL' }, context: {} });
  assert.equal(live.guidelineSource, 'Confluence: "Brand Compliance Guide"');
  assert.deepEqual(live.affected.map((a) => a.issueKey).sort(), ['GDL-1', 'GDL-2']);
  assert.equal(live.affected.find((a) => a.issueKey === 'GDL-1').violatedClauses[0].ruleId, 'rule-confluence-banned');
});

test('getCampaignContext returns REST context with a degraded status when Teamwork Graph is missing, refused, empty, or Jira fails, and live when the graph answers', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  let issueStatus = 200;
  let graphArgs = null;
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      if (String(url).startsWith('/rest/api/3/issue/TWG-1?fields=summary,parent,issuelinks,project')) {
        if (issueStatus !== 200) return jsonRes(issueStatus);
        return jsonRes(200, {
          id: '10001',
          fields: {
            summary: 'Spring launch banner',
            parent: { key: 'TWG-100', fields: { summary: 'Spring Campaign', issuetype: { name: 'Epic' } } },
            issuelinks: [{
              type: { outward: 'blocks', inward: 'is blocked by' },
              outwardIssue: { key: 'TWG-2', fields: { summary: 'Legal review', status: { name: 'In Progress' } } }
            }]
          }
        });
      }
      if (String(url) === '/rest/api/3/issue/TWG-1/remotelink') {
        return jsonRes(200, [
          { application: { type: 'com.atlassian.confluence' }, object: { title: 'Brand Guide', url: 'https://example.test/wiki/1' } },
          { application: { type: 'com.example.other' }, object: { title: 'Elsewhere' } }
        ]);
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });
  const call = (context = { cloudId: 'cloud-1' }) => handler.getCampaignContext({ payload: { issueKey: 'TWG-1' }, context });

  const missing = await call();
  assert.equal(missing.status, 'degraded');
  assert.match(missing.reason, /Teamwork Graph/);
  assert.equal(missing.context.epic.key, 'TWG-100');
  assert.deepEqual(missing.context.relatedIssues, [{ key: 'TWG-2', summary: 'Legal review', status: 'In Progress', relation: 'blocks' }]);
  assert.deepEqual(missing.context.confluencePages, [{ title: 'Brand Guide', url: 'https://example.test/wiki/1' }]);

  globalThis.__forgeMock.requestGraph = async () => ({ json: async () => ({ errors: [{ message: 'Forbidden' }] }) });
  const refused = await call();
  assert.equal(refused.status, 'degraded');
  assert.match(refused.reason, /not permitted/);

  globalThis.__forgeMock.requestGraph = async () => ({ json: async () => ({ data: { graphStore: { contentReferencedEntityInverse: { edges: [] } } } }) });
  assert.match((await call()).reason, /no related entities/);

  globalThis.__forgeMock.requestGraph = async (query, variables) => {
    graphArgs = variables;
    return { json: async () => ({ data: { graphStore: { contentReferencedEntityInverse: { edges: [{ id: 'ari:cloud:confluence:cloud-1:page/77' }] } } } }) };
  };
  const live = await call();
  assert.equal(live.status, 'live');
  assert.equal(live.reason, null);
  assert.deepEqual(live.context.graphEntities, ['ari:cloud:confluence:cloud-1:page/77']);
  assert.deepEqual(graphArgs, { issueAri: 'ari:cloud:jira:cloud-1:issue/10001' });

  assert.match((await call({})).reason, /cloudId/);

  issueStatus = 500;
  const jiraDown = await call();
  assert.equal(jiraDown.status, 'degraded');
  assert.match(jiraDown.reason, /Could not read TWG-1 from Jira \(500\)/);
});

test('uploadFixedV3 computes the real verification state: pending until Lock Boxes are re-measured, approval voided, and Rovo pins superseded only by a real brand audit', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([[
    'proof:UFX-1',
    {
      issueKey: 'UFX-1',
      baselineAttachmentId: 'v1',
      activeAttachmentId: 'v2',
      approvedAt: '2026-01-01T00:00:00.000Z',
      approvedBy: 'Rita',
      freezeZones: [{ id: 'fz-1', label: 'FDIC Footer', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 4.2, violated: true }],
      pins: [
        { id: 'rovo-1', authorType: 'rovo', attachmentId: 'v2', severity: 'blocker', resolved: false, title: 'No Unsubstantiated Guarantees' },
        { id: 'human-1', authorType: 'human', severity: 'info', resolved: false, title: 'CTA looks sharper' }
      ]
    }
  ]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Agency Lead' });
      if (String(url).endsWith('/attachments') && opts?.method === 'POST') {
        return jsonRes(200, [{ id: 'v3', filename: 'novacard_banner_v3_fixed.png', mimeType: 'image/png', created: '2026-01-03T00:00:00Z' }]);
      }
      if (String(url).startsWith('/rest/api/3/issue/UFX-1?fields=summary')) {
        return jsonRes(200, { fields: { summary: 'Fix', status: { name: 'In Review' }, project: { key: 'UFX' }, attachment: [] } });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const res = await handler.uploadFixedV3({ payload: { issueKey: 'UFX-1' }, context: { accountId: 'acct-agency' } });
  assert.equal(res.ok, true);
  assert.equal(res.record.activeAttachmentId, 'v3');
  assert.equal(res.record.pendingVerification, true, 'v3 is unverified until the Light-Table re-measures each Lock Box');
  assert.equal(res.record.freezeZones[0].violated, true, 'no Lock Box result is cleared without a measurement');
  assert.equal(res.record.approvedAt, null);
  assert.equal(res.record.gate.allowed, false);
  assert.equal(res.brandAudit.findingCount, 0);
  assert.equal(res.record.pins.find((p) => p.id === 'rovo-1').resolved, true, 'the v2 Rovo pin is superseded by the clean v3 audit');
  assert.equal(res.record.pins.find((p) => p.id === 'human-1').resolved, false, 'human pins stay open');
  const actions = res.record.auditLog.map((e) => e.action);
  assert.deepEqual(actions.slice(0, 2), ['BRAND_AUDIT', 'UPLOADED_V3']);
  assert.equal(res.strictSod, true);
  assert.equal(res.currentUserName, 'Agency Lead');
  assert.equal(res.latestAttachmentId, 'v3');
  assert.equal(res.certificate, null);
  assert.equal(res.auditChain.valid, true);
});

test('Wave 4A: Lock Box template driftPct/violated initialization, metadata (zoneCount/createdBy/createdAt), and saveLockBoxTemplate cross-project IDOR block', async (t) => {
  // validateFreezeZones always initializes driftPct: 0 and violated: false when omitted.
  const defaulted = validateFreezeZones([
    { id: 'fz-min', label: 'Minimal Zone', xPct: 5, yPct: 10, wPct: 40, hPct: 15 }
  ]);
  assert.equal(defaulted[0].driftPct, 0);
  assert.equal(defaulted[0].violated, false);

  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    ['proof:PUB-1', {
      issueKey: 'PUB-1',
      baselineAttachmentId: 'a1',
      activeAttachmentId: 'a2',
      freezeZones: [{ id: 'fz-pub', label: 'Public Disclaimer', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 2.5, violated: true, owner: 'Legal' }],
      pins: []
    }],
    ['proof:PUB-2', {
      issueKey: 'PUB-2',
      baselineAttachmentId: 'b1',
      activeAttachmentId: 'b2',
      freezeZones: [],
      pins: []
    }],
    ['proof:SECRET-1', {
      issueKey: 'SECRET-1',
      freezeZones: [{ id: 'fz-secret', label: 'Confidential Pricing Zone', xPct: 10, yPct: 10, wPct: 30, hPct: 10, driftPct: 0, violated: false, owner: 'Exec' }],
      pins: []
    }]
  ]);

  let browseIssueAllowed = true;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) {
        if (String(url).includes('issueKey=PUB-1')) {
          return permResponse(url, { BROWSE_PROJECTS: browseIssueAllowed });
        }
        return permResponse(url, { EDIT_ISSUES: true, BROWSE_PROJECTS: true });
      }
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Template Admin' });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // Cross-project IDOR: caller with EDIT_ISSUES in PUB tries to extract zones from SECRET-1.
  await assert.rejects(
    handler.saveLockBoxTemplate({
      payload: { projectKey: 'PUB', issueKey: 'SECRET-1', name: 'Stolen Secret Template' },
      context: {}
    }),
    /does not belong to project PUB/
  );
  assert.equal(kvsMap.has('lockbox_templates:PUB'), false, 'blocked IDOR must not write any template');

  // Same-project issue without BROWSE_PROJECTS permission on that issue is also refused.
  browseIssueAllowed = false;
  await assert.rejects(
    handler.saveLockBoxTemplate({
      payload: { projectKey: 'PUB', issueKey: 'PUB-1', name: 'Restricted Issue Template' },
      context: {}
    }),
    /BROWSE_PROJECTS/
  );

  // Legitimate save returns zoneCount, createdBy, createdAt; applyLockBoxTemplate initializes finite driftPct and boolean violated.
  browseIssueAllowed = true;
  const saved = await handler.saveLockBoxTemplate({
    payload: { projectKey: 'PUB', issueKey: 'PUB-1', name: 'Standard Footer' },
    context: {}
  });
  assert.equal(saved.template.zoneCount, 1);
  assert.equal(saved.template.createdBy, 'Template Admin');
  assert.ok(typeof saved.template.createdAt === 'string' && saved.template.createdAt.length > 0);

  const listed = await handler.listLockBoxTemplates({ payload: { projectKey: 'PUB' }, context: {} });
  assert.equal(listed.templates[0].zoneCount, 1);
  assert.equal(listed.templates[0].createdBy, 'Template Admin');
  assert.equal(listed.templates[0].createdAt, saved.template.createdAt);

  const applied = await handler.applyLockBoxTemplate({
    payload: { issueKey: 'PUB-2', templateId: saved.template.id },
    context: {}
  });
  assert.equal(applied.record.freezeZones.length, 1);
  assert.equal(applied.record.freezeZones[0].driftPct, 0, 'applied template zone must initialize driftPct to 0 (never undefined)');
  assert.equal(applied.record.freezeZones[0].violated, false, 'applied template zone must initialize violated to false');
  assert.equal(typeof applied.record.freezeZones[0].driftPct, 'number');
  assert.equal(Number.isFinite(applied.record.freezeZones[0].driftPct), true);
});

test('Wave 4A: seedGoldenDemo refuses to overwrite a tamperFrozen record even when confirmOverwrite is true', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const frozenRecord = {
    issueKey: 'FRZ-1',
    activeAttachmentId: 'att-1',
    tamperFrozen: true,
    freezeZones: [{ id: 'fz-1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }],
    pins: [],
    auditLog: [{ at: '2026-01-01T00:00:00.000Z', actor: 'Alice', action: 'UPLOAD', detail: 'forged', prevHash: 'GENESIS', entryHash: 'bad' }]
  };
  const kvsMap = new Map([['proof:FRZ-1', structuredClone(frozenRecord)]]);
  let uploads = 0;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url, { EDIT_ISSUES: true });
      if (String(url).endsWith('/attachments') && opts?.method === 'POST') {
        uploads += 1;
        return jsonRes(200, [{ id: 'bad-upload' }]);
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  await assert.rejects(
    handler.seedGoldenDemo({
      payload: { issueKey: 'FRZ-1', confirmOverwrite: true },
      context: { accountId: 'acct-attacker' }
    }),
    /tamper-frozen/i
  );
  assert.equal(uploads, 0, 'refused tamper-frozen seed must not upload attachments');
  assert.equal(kvsMap.get('proof:FRZ-1').tamperFrozen, true, 'tamperFrozen record must remain untouched in KVS');
});

test('Wave 4A: decodeHtmlEntities decodes &apos; and numeric entities and RETIRED_PRICE preserves decimal prices like $49.99 and .99', async (t) => {
  const { decodeHtmlEntities, fetchConfluenceBrandGuidelines, evaluateCopyBlocks } = await importWithForgeMocks(t, 'src/storage.js');

  assert.equal(decodeHtmlEntities('don&apos;t miss &#x27;this&#x27; at &#36;49.99'), "don't miss 'this' at $49.99");
  assert.equal(decodeHtmlEntities('&#x24;19.99/mo &amp; &#36;9.99'), '$19.99/mo & $9.99');
  assert.equal(decodeHtmlEntities('&amp;#36;'), '&#36;', 'single-pass decode never double-decodes entities');

  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async () => jsonRes(204),
    requestConfluence: async () => jsonRes(200, {
      results: [{
        id: 'pg-dec',
        title: 'Brand Compliance Guide',
        body: {
          storage: {
            value: [
              '<p><strong>RETIRED_PRICE:</strong> &#36;49.99/mo, .99, $19.99. Current tier is $59.00/mo.</p>',
              '<p><strong>BANNED:</strong> can&apos;t lose, &#x27;instant win&#x27;. Keep claims factual.</p>'
            ].join('')
          }
        }
      }]
    })
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const guide = await fetchConfluenceBrandGuidelines();
  const retiredRule = guide.rules.find((r) => r.id === 'rule-confluence-retired-price');
  assert.ok(retiredRule, 'retired price rule must be extracted');
  const retiredRx = new RegExp(retiredRule.pattern, 'i');
  assert.equal(retiredRx.test('Upgrade for $49.99/mo today'), true, '$49.99/mo must not truncate at decimal dot');
  assert.equal(retiredRx.test('Only .99 intro fee'), true, '.99 must not truncate at leading decimal dot');
  assert.equal(retiredRx.test('Special $19.99 offer'), true, '$19.99 must stay intact');
  assert.equal(retiredRx.test('Current tier is $59.00/mo'), false, 'must stop at sentence-ending period');

  const bannedRule = guide.rules.find((r) => r.id === 'rule-confluence-banned');
  assert.ok(bannedRule, 'banned rule must be extracted with &apos; and &#x27; decoded');
  const bannedRx = new RegExp(bannedRule.pattern, 'i');
  assert.equal(bannedRx.test("You can't lose"), true);
  assert.equal(bannedRx.test('Instant win promo'), true);
  assert.equal(bannedRx.test('Keep claims factual'), false);

  const findings = evaluateCopyBlocks([{ text: 'Get NovaCard for $49.99/mo!', xPct: 50, yPct: 50 }], guide);
  assert.ok(findings.some((f) => f.ruleId === 'rule-confluence-retired-price' && f.matchedText === '$49.99/mo'));
});

test('Wave 4A: verify-certificate.mjs enforces key pinning, algorithm/key-type, payload invariants, and fails cleanly on malformed keys', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const validAudit = appendHashedAuditEntry([], { actor: 'Uploader', action: 'PROOF_UPLOADED', detail: 'v1' });
  const proofBytes = 'certificate-security-test-bytes';
  const kvsMap = new Map([[
    'proof:SEC-1',
    {
      issueKey: 'SEC-1',
      baselineAttachmentId: '901',
      activeAttachmentId: '901',
      uploadedByAccountId: 'acct-up',
      freezeZones: [{ id: 'fz-1', label: 'FDIC', xPct: 4, yPct: 84, wPct: 90, hPct: 12, driftPct: 0, violated: false }],
      pins: [],
      auditLog: validAudit
    }
  ]]);
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      if (String(url) === '/rest/api/3/myself') return jsonRes(200, { displayName: 'Security Reviewer' });
      if (String(url).startsWith('/rest/api/3/issue/SEC-1?fields=attachment')) {
        return jsonRes(200, { fields: { attachment: [{ id: '901', filename: 'banner.png', mimeType: 'image/png', created: '2026-01-01T00:00:00Z' }] } });
      }
      if (String(url) === '/rest/api/3/attachment/content/901') {
        return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(proofBytes).buffer };
      }
      if (String(url).endsWith('/attachments') && opts?.method === 'POST') return jsonRes(200, [{ id: 'cert-sec' }]);
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const approval = await handler.attachCertificate({
    payload: { issueKey: 'SEC-1', dataUri: `data:image/png;base64,${PNG_B64}` },
    context: { accountId: 'acct-reviewer' }
  });
  const cert = approval.certificate;
  const verifierPath = path.join(REPO_ROOT, 'scripts/verify-certificate.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-verify-sec-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const certPath = path.join(tmp, 'cert.json');
  const proofPath = path.join(tmp, 'proof.png');
  const goodPemPath = path.join(tmp, 'good.pem');
  const otherPemPath = path.join(tmp, 'other.pem');
  fs.writeFileSync(certPath, JSON.stringify(cert));
  fs.writeFileSync(proofPath, proofBytes);
  fs.writeFileSync(goodPemPath, cert.signature.publicKeyPem);
  const otherPair = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(otherPemPath, otherPair.publicKey.export({ type: 'spki', format: 'pem' }));
  const goodSha256 = crypto.createHash('sha256').update(cert.signature.publicKeyPem).digest('hex');

  const runVerifier = (args) => {
    try {
      const stdout = execFileSync(process.execPath, [verifierPath, ...args], { encoding: 'utf8', stdio: 'pipe' });
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
    }
  };

  // 1. Unpinned run warns clearly and passes.
  const unpinned = runVerifier([certPath, proofPath]);
  assert.equal(unpinned.status, 0);
  assert.match(unpinned.stdout, /WARNING:/);
  assert.doesNotMatch(unpinned.stdout, /FAIL/);

  // 2. Pinned --public-key matching PEM passes without unpinned warning; wrong PEM fails with exit 1.
  const pinnedPemOk = runVerifier(['--public-key', goodPemPath, certPath, proofPath]);
  assert.equal(pinnedPemOk.status, 0);
  assert.match(pinnedPemOk.stdout, /PASS {2}Pinned public key matches signer/);
  assert.doesNotMatch(pinnedPemOk.stdout, /WARNING:/);

  const pinnedPemBad = runVerifier(['--public-key', otherPemPath, certPath, proofPath]);
  assert.equal(pinnedPemBad.status, 1);
  assert.match(pinnedPemBad.stdout, /FAIL {2}Pinned public key matches signer/);

  // 3. Pinned --public-key-sha256 matching hex passes; wrong hex fails with exit 1.
  const pinnedHashOk = runVerifier(['--public-key-sha256', goodSha256, certPath]);
  assert.equal(pinnedHashOk.status, 0);
  assert.match(pinnedHashOk.stdout, /PASS {2}Pinned public key SHA-256 matches signer/);

  const pinnedHashBad = runVerifier(['--public-key-sha256', '0'.repeat(64), certPath]);
  assert.equal(pinnedHashBad.status, 1);
  assert.match(pinnedHashBad.stdout, /FAIL {2}Pinned public key SHA-256 matches signer/);

  // 4. Malformed public key reports FAIL cleanly with exit 1 instead of crashing with an uncaught exception.
  const malformedCertPath = path.join(tmp, 'malformed-key.json');
  fs.writeFileSync(
    malformedCertPath,
    JSON.stringify({ ...cert, signature: { ...cert.signature, publicKeyPem: 'NOT-A-VALID-PEM-KEY' } })
  );
  const malformedRes = runVerifier([malformedCertPath]);
  assert.equal(malformedRes.status, 1);
  assert.match(malformedRes.stdout, /FAIL {2}Ed25519 signature/);
  assert.equal(malformedRes.stderr, '', 'malformed key must report FAIL cleanly without uncaught stack trace');

  // 5. Payload invariants: violated lockBox, open blocker pin, wrong format, or truncated auditTrail all FAIL even if re-signed.
  const resign = (mutatedPayload, mutatedTrail = cert.auditTrail) => {
    const pair = crypto.generateKeyPairSync('ed25519');
    const sig = crypto.sign(null, Buffer.from(canonicalJson(mutatedPayload), 'utf8'), pair.privateKey).toString('base64');
    return {
      payload: mutatedPayload,
      signature: {
        algorithm: 'Ed25519',
        publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }),
        value: sig
      },
      auditTrail: mutatedTrail
    };
  };

  const violatedCertPath = path.join(tmp, 'violated-zone.json');
  fs.writeFileSync(
    violatedCertPath,
    JSON.stringify(resign({ ...cert.payload, lockBoxResults: [{ id: 'fz-1', label: 'FDIC', driftPct: 4.5, tolerancePct: 1.5, violated: true }] }))
  );
  const violatedRes = runVerifier([violatedCertPath]);
  assert.equal(violatedRes.status, 1);
  assert.match(violatedRes.stdout, /FAIL {2}Lock Boxes all cleared/);

  const blockerCertPath = path.join(tmp, 'open-blocker.json');
  fs.writeFileSync(
    blockerCertPath,
    JSON.stringify(resign({ ...cert.payload, fingerprintInputs: { ...cert.payload.fingerprintInputs, openBlockerPinIds: ['pin-blocker-1'] } }))
  );
  const blockerRes = runVerifier([blockerCertPath]);
  assert.equal(blockerRes.status, 1);
  assert.match(blockerRes.stdout, /FAIL {2}Open blocker pins/);

  const wrongFormatPath = path.join(tmp, 'wrong-format.json');
  fs.writeFileSync(wrongFormatPath, JSON.stringify(resign({ ...cert.payload, format: 'prooflock-certificate/v99' })));
  const formatRes = runVerifier([wrongFormatPath]);
  assert.equal(formatRes.status, 1);
  assert.match(formatRes.stdout, /FAIL {2}Certificate format/);

  const truncatedTrailPath = path.join(tmp, 'truncated-trail.json');
  fs.writeFileSync(truncatedTrailPath, JSON.stringify(resign(cert.payload, cert.auditTrail.slice(0, 1))));
  const trailRes = runVerifier([truncatedTrailPath]);
  assert.equal(trailRes.status, 1);
  assert.match(trailRes.stdout, /FAIL {2}Audit chain/);
});

test('Wave 4A: getContextInfo moduleKey/moduleType, per-project Compliance Radar meanRevisions + auditPack, Guideline Impact labels, and TWG contract alignment', async (t) => {
  const { handler } = await importWithForgeMocks(t, 'src/index.js');
  const kvsMap = new Map([
    ['project_index:ALPHA', { 'ALPHA-1': {} }],
    ['project_index:BETA', { 'BETA-1': {}, 'BETA-2': {} }],
    ['proof:ALPHA-1', { issueKey: 'ALPHA-1', activeAttachmentId: 'a4', ingestedAttachmentIds: ['a1', 'a2', 'a3', 'a4'], freezeZones: [], pins: [] }],
    ['proof:BETA-1', { issueKey: 'BETA-1', activeAttachmentId: 'b1', ingestedAttachmentIds: ['b1'], freezeZones: [], pins: [] }],
    ['proof:BETA-2', { issueKey: 'BETA-2', activeAttachmentId: 'b2', ingestedAttachmentIds: ['b2'], freezeZones: [], pins: [] }],
    ['copy:BETA-1:b1', { blocks: [{ text: 'Guaranteed forever returns', xPct: 50, yPct: 50 }] }]
  ]);

  let twgMethodCalled = null;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) return permResponse(url);
      if (String(url).startsWith('/rest/api/3/project/search')) return jsonRes(200, { values: [{ key: 'ALPHA' }, { key: 'BETA' }] });
      if (String(url).startsWith('/rest/api/3/search/jql')) {
        return jsonRes(200, { issues: [{ key: 'BETA-1', fields: { summary: 'Spring Promo Banner' } }] });
      }
      if (String(url).startsWith('/rest/api/3/issue/ALPHA-1?fields=summary,parent,issuelinks,project')) {
        return jsonRes(200, {
          id: '20001',
          fields: {
            summary: 'Hero Banner',
            assignee: { displayName: 'Jordan Legal' },
            parent: { key: 'ALPHA-100', fields: { summary: 'Q2 Campaign', status: { name: 'In Progress' } } },
            issuelinks: []
          }
        });
      }
      if (String(url) === '/rest/api/3/issue/ALPHA-1/remotelink') return jsonRes(200, []);
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404),
    requestTeamworkGraph: async () => {
      twgMethodCalled = 'requestTeamworkGraph';
      return { ok: false, status: 503, json: async () => { throw new Error('must not parse JSON on !res.ok'); } };
    }
  };
  t.after(() => { delete globalThis.__forgeMock; });

  // 1. getContextInfo returns moduleKey and moduleType for dashboardGadget.
  const ctxInfo = await handler.getContextInfo({
    payload: {},
    context: { moduleKey: 'prooflock-compliance-radar', moduleType: 'jira:dashboardGadget', accountId: 'acct-1' }
  });
  assert.equal(ctxInfo.moduleKey, 'prooflock-compliance-radar');
  assert.equal(ctxInfo.moduleType, 'jira:dashboardGadget');

  // 2. getComplianceRadar computes distinct per-project meanRevisions and attaches auditPack per project.
  const radar = await handler.getComplianceRadar({ payload: {}, context: {} });
  const alphaRow = radar.projects.find((p) => p.projectKey === 'ALPHA');
  const betaRow = radar.projects.find((p) => p.projectKey === 'BETA');
  assert.equal(alphaRow.meanRevisions, 4, 'ALPHA has 1 proof with 4 revisions');
  assert.equal(betaRow.meanRevisions, 1, 'BETA has 2 proofs with 1 revision each');
  assert.equal(radar.meanRevisions, 2, 'global average is (4+1+1)/3 = 2');
  assert.equal(alphaRow.auditPack.projectKey, 'ALPHA');
  assert.equal(alphaRow.auditPack.totals.totalProofs, 1);
  assert.equal(alphaRow.auditPack.issues.length, 1);
  assert.equal(alphaRow.auditPack.issues[0].issueKey, 'ALPHA-1');

  // 3. getGuidelineImpact returns real Jira summary and does not return "Blocked" next to gateAllowed: true.
  const impact = await handler.getGuidelineImpact({ payload: { projectKey: 'BETA' }, context: {} });
  assert.equal(impact.affected.length, 1);
  assert.equal(impact.affected[0].summary, 'Spring Promo Banner');
  assert.equal(impact.affected[0].gateAllowed, true);
  assert.equal(impact.affected[0].status, 'Needs re-audit');

  // 4. getCampaignContext tries requestTeamworkGraph, checks res.ok before json(), and returns CampaignContext fields.
  const campDegraded = await handler.getCampaignContext({ payload: { issueKey: 'ALPHA-1' }, context: { cloudId: 'cloud-1' } });
  assert.equal(twgMethodCalled, 'requestTeamworkGraph');
  assert.equal(campDegraded.status, 'degraded');
  assert.equal(campDegraded.twgStatus, 'degraded');
  assert.equal(campDegraded.epic.key, 'ALPHA-100');
  assert.deepEqual(campDegraded.reviewers, ['Jordan Legal']);
  assert.match(campDegraded.reason, /503/);
});

test('Wave 5: syncIssuePropertyLabel gives crisp sidebar badge labels and saveProofRecord writes them to the prooflock issue property', async (t) => {
  const { syncIssuePropertyLabel } = await importWithForgeMocks(t, 'src/jql.js');
  assert.deepEqual(syncIssuePropertyLabel({ allowed: true }), { statusLabel: 'Cleared', statusType: 'success' });
  assert.deepEqual(
    syncIssuePropertyLabel({ allowed: false, violationCount: 1, blockerPinCount: 0 }),
    { statusLabel: 'Blocked - 1 Lock Box', statusType: 'removed' }
  );
  assert.equal(
    syncIssuePropertyLabel({ allowed: false, violationCount: 2, blockerPinCount: 1, pendingVerification: true }).statusLabel,
    'Blocked - 2 Lock Boxes, 1 Blocker Pin, Pending Verification'
  );
  assert.equal(syncIssuePropertyLabel({ allowed: false }).statusLabel, 'Blocked');
  assert.deepEqual(
    syncIssuePropertyLabel({ allowed: false, tamperFrozen: true, violationCount: 1 }),
    { statusLabel: 'Tampered - Gate Frozen', statusType: 'removed' }
  );

  const { saveProofRecord } = await importWithForgeMocks(t, 'src/storage.js');
  const puts = [];
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async (url, opts) => {
      if (opts?.method === 'PUT') puts.push({ url: String(url), body: JSON.parse(opts.body) });
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });
  await saveProofRecord('PRP-1', {
    issueKey: 'PRP-1',
    freezeZones: [{ id: 'fz-1', label: 'FDIC', violated: true, driftPct: 3 }],
    pins: [],
    auditLog: []
  });
  assert.equal(puts.length, 1);
  assert.equal(puts[0].url, '/rest/api/3/issue/PRP-1/properties/prooflock');
  assert.equal(puts[0].body.statusLabel, 'Blocked - 1 Lock Box');
  assert.equal(puts[0].body.statusType, 'removed');
  assert.equal(puts[0].body.allowed, false);
});

test('Wave 5: getIssueContextProperties returns a lozenge badge from the prooflock issue property', async (t) => {
  const { getIssueContextProperties } = await importWithForgeMocks(t, 'src/jql.js');
  const properties = new Map([
    ['/rest/api/3/issue/DYN-1/properties/prooflock', { key: 'prooflock', value: { allowed: false, statusLabel: 'Blocked - 1 Lock Box', statusType: 'removed' } }],
    ['/rest/api/3/issue/DYN-2/properties/prooflock', { key: 'prooflock', value: { allowed: true } }]
  ]);
  globalThis.__forgeMock = {
    kvs: new Map(),
    requestJira: async (url) => (properties.has(String(url)) ? jsonRes(200, properties.get(String(url))) : jsonRes(404)),
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });

  const blocked = await getIssueContextProperties({ extension: { issue: { key: 'DYN-1' } } });
  assert.deepEqual(blocked.status, { type: 'lozenge', value: { label: 'Blocked - 1 Lock Box', type: 'removed' } });
  const legacy = await getIssueContextProperties({ context: { extension: { issue: { key: 'DYN-2' } } } });
  assert.deepEqual(legacy.status.value, { label: 'Cleared', type: 'success' }, 'a property written before statusLabel existed still gets a badge');
  const ungated = await getIssueContextProperties({ extension: { issue: { key: 'DYN-3' } } });
  assert.equal(ungated.status, undefined, 'an issue with no gate property shows no badge');
});

test('Wave 5: prooflockBlocked() and prooflockTampered() JQL functions return only visible issues in browsable projects', async (t) => {
  const { prooflockBlockedJql, prooflockTamperedJql } = await importWithForgeMocks(t, 'src/jql.js');
  const brokenChain = appendHashedAuditEntry(appendHashedAuditEntry([], { actor: 'A', action: 'UPLOAD', detail: 'v1' }), { actor: 'B', action: 'UPLOAD', detail: 'v2' });
  brokenChain[1] = { ...brokenChain[1], detail: 'forged' };
  const kvsMap = new Map([
    ['project_index:JQA', { 'JQA-1': {}, 'JQA-2': {}, 'JQA-3': {}, 'JQA-4': {} }],
    ['project_index:SECRET', { 'SECRET-1': {} }],
    ['proof:JQA-1', { issueKey: 'JQA-1', freezeZones: [{ id: 'fz', label: 'FDIC', violated: true, driftPct: 4 }], pins: [] }],
    ['proof:JQA-2', { issueKey: 'JQA-2', freezeZones: [], pins: [] }],
    ['proof:JQA-3', { issueKey: 'JQA-3', tamperFrozen: true, freezeZones: [], pins: [] }],
    ['proof:JQA-4', { issueKey: 'JQA-4', freezeZones: [], pins: [], auditLog: brokenChain }],
    ['proof:SECRET-1', { issueKey: 'SECRET-1', tamperFrozen: true, freezeZones: [], pins: [] }]
  ]);
  const hiddenIssues = new Set();
  const bulkFetches = [];
  let projectSearchStatus = 200;
  globalThis.__forgeMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      if (String(url).startsWith('/rest/api/3/project/search')) {
        return jsonRes(projectSearchStatus, { values: [{ key: 'JQA' }] });
      }
      if (String(url) === '/rest/api/3/issue/bulkfetch') {
        const requested = JSON.parse(opts.body).issueIdsOrKeys;
        bulkFetches.push(requested);
        return jsonRes(200, { issues: requested.filter((k) => !hiddenIssues.has(k)).map((key) => ({ key })) });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__forgeMock; });
  const clause = (operator, args = []) => ({ clause: { field: 'issue', operator, arguments: args } });

  // Happy path: blocked covers Lock Box violations, tamper freezes, and broken chains; SECRET is not browsable.
  assert.deepEqual(await prooflockBlockedJql(clause('in')), { jql: 'key in (JQA-1, JQA-3, JQA-4)' });
  assert.deepEqual(await prooflockTamperedJql(clause('in')), { jql: 'key in (JQA-3, JQA-4)' });
  assert.deepEqual(await prooflockTamperedJql(clause('not in')), { jql: 'key not in (JQA-3, JQA-4)' });
  assert.ok(bulkFetches.every((keys) => !keys.includes('SECRET-1')), 'a project the user cannot browse is never scanned');

  // Permission filtering: an issue hidden by issue security is dropped.
  hiddenIssues.add('JQA-3');
  assert.deepEqual(await prooflockTamperedJql(clause('in')), { jql: 'key in (JQA-4)' });

  // Empty result.
  hiddenIssues.add('JQA-4');
  assert.deepEqual(await prooflockTamperedJql(clause('in')), { jql: 'key is EMPTY' });
  assert.deepEqual(await prooflockTamperedJql(clause('not in')), { jql: 'key is not EMPTY' });

  // Invalid arguments and operators return a clean { error }.
  assert.match((await prooflockBlockedJql(clause('in', ['MKT']))).error, /takes no arguments/);
  assert.match((await prooflockBlockedJql(clause('='))).error, /"in" and "not in"/);
  assert.match((await prooflockBlockedJql({})).error, /no JQL clause/);

  // Jira failure is a clean { error }, never a throw.
  projectSearchStatus = 500;
  assert.match((await prooflockBlockedJql(clause('in'))).error, /could not read the PROOFLOCK gate state/);
});

test('Wave 5: manifest wires dynamicProperties and both JQL functions to src/jql.js and stays zero-egress', () => {
  const manifest = fs.readFileSync(path.join(REPO_ROOT, 'manifest.yml'), 'utf8');
  assert.match(manifest, /key: prooflock-context[\s\S]*?dynamicProperties:\s*\n\s*function: issueContextPropsFn/);
  assert.match(manifest, /jira:jqlFunction:/);
  assert.match(manifest, /name: prooflockBlocked\n[\s\S]*?function: jqlBlockedFn/);
  assert.match(manifest, /name: prooflockTampered\n[\s\S]*?function: jqlTamperedFn/);
  assert.match(manifest, /key: jqlBlockedFn\n\s*handler: jql\.prooflockBlockedJql/);
  assert.match(manifest, /key: jqlTamperedFn\n\s*handler: jql\.prooflockTamperedJql/);
  assert.match(manifest, /key: issueContextPropsFn\n\s*handler: jql\.getIssueContextProperties/);
  assert.doesNotMatch(manifest, /^\s*external:/m, 'manifest must declare zero permissions.external entries');
});
