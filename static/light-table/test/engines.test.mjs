import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const lightTableDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadProductionEngines() {
  const requireFromLightTable = createRequire(path.join(lightTableDir, 'package.json'));
  const esbuild = requireFromLightTable('esbuild');
  const bundle = await esbuild.build({
    stdin: {
      contents: `
        export { groupTokensIntoBlocks, decodeDataUriToUint8Array, getPdfWorker } from './pdfEngine.ts';
        export {
          analyzeImageVisualPreflight,
          clampDiffDimensions,
          pixelRgbaDiff,
          evaluateFreezeZonesFromBuffers,
          buildDiffHeatmapRgba,
          computeDataUriSha256,
          renderCertificatePng,
          MAX_DIFF_DIMENSION,
          PIXEL_DIFF_THRESHOLD
        } from './pixelDiff.ts';
        export { DEMO_BANNERS } from '../../../src/demoAssets.js';
      `,
      resolveDir: path.join(lightTableDir, 'src'),
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-pdfjs',
        setup(build) {
          build.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-pdfjs'
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub-pdfjs' }, () => ({
            contents: `
              export const GlobalWorkerOptions = { workerSrc: '' };
              export const PDFWorker = { create: () => ({}) };
              export const Util = { transform: () => [1, 0, 0, 1, 0, 0] };
              export const getDocument = () => { throw new Error('stub'); };
              export default '/stub-worker.mjs';
            `,
            loader: 'js'
          }));
        }
      }
    ]
  });

  const code = bundle.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

async function loadPlaygroundMcpServer() {
  const requireFromLightTable = createRequire(path.join(lightTableDir, 'package.json'));
  const esbuild = requireFromLightTable('esbuild');
  const bundle = await esbuild.build({
    stdin: {
      contents: `
        export { handleMcpJsonRpc } from './playground/browserMcpServer.ts';
        export { appendHashedAuditEntry } from './playground/browserAuditChain.ts';
      `,
      resolveDir: path.join(lightTableDir, 'src'),
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent'
  });
  const code = bundle.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

async function loadOcrEngine() {
  const requireFromLightTable = createRequire(path.join(lightTableDir, 'package.json'));
  const esbuild = requireFromLightTable('esbuild');
  const bundle = await esbuild.build({
    stdin: {
      contents: `export { normalizeOcrLinesToCopyBlocks, isRasterAttachment, OCR_MIN_CONFIDENCE } from './ocrEngine.ts';`,
      resolveDir: path.join(lightTableDir, 'src'),
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    // tesseract.js is loaded only inside runLocalRasterOcr, which these tests never call.
    external: ['tesseract.js']
  });
  const code = bundle.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

test('ocrEngine.normalizeOcrLinesToCopyBlocks converts line boxes to % centers and estimates fontSize', async () => {
  const { normalizeOcrLinesToCopyBlocks } = await loadOcrEngine();

  const blocks = normalizeOcrLinesToCopyBlocks(
    [
      { text: '  Get   $59/mo  ', confidence: 91, bbox: { x0: 100, y0: 50, x1: 300, y1: 90 } },
      { text: 'Member FDIC.', confidence: 78.4, bbox: { x0: 40, y0: 480, x1: 920, y1: 504 } }
    ],
    960,
    540
  );

  assert.deepEqual(blocks, [
    // center (200, 70) of 960x540, line height 40 px
    { text: 'Get $59/mo', xPct: 20.8, yPct: 13, fontSize: 40 },
    // center (480, 492) of 960x540, line height 24 px
    { text: 'Member FDIC.', xPct: 50, yPct: 91.1, fontSize: 24 }
  ]);
});

test('ocrEngine.normalizeOcrLinesToCopyBlocks drops low-confidence noise and empty lines', async () => {
  const { normalizeOcrLinesToCopyBlocks, OCR_MIN_CONFIDENCE } = await loadOcrEngine();
  assert.equal(OCR_MIN_CONFIDENCE, 35);

  const bbox = { x0: 10, y0: 10, x1: 50, y1: 30 };
  const blocks = normalizeOcrLinesToCopyBlocks(
    [
      { text: '~;:|', confidence: 12, bbox },
      { text: 'Just under', confidence: 34.9, bbox },
      { text: 'At threshold', confidence: 35, bbox },
      { text: '   ', confidence: 99, bbox },
      { text: '', confidence: 99, bbox },
      { text: 'No confidence', bbox },
      { text: 'NaN confidence', confidence: Number.NaN, bbox }
    ],
    100,
    100
  );
  assert.deepEqual(
    blocks.map((b) => b.text),
    ['At threshold']
  );

  assert.deepEqual(normalizeOcrLinesToCopyBlocks([{ text: 'x', confidence: 99, bbox }], 0, 100), []);
});

test('ocrEngine.normalizeOcrLinesToCopyBlocks clamps out-of-image bounding boxes to 0..100%', async () => {
  const { normalizeOcrLinesToCopyBlocks } = await loadOcrEngine();

  const [offLeftTop, offRightBottom] = normalizeOcrLinesToCopyBlocks(
    [
      { text: 'Off left/top', confidence: 90, bbox: { x0: -400, y0: -300, x1: -100, y1: -280 } },
      { text: 'Off right/bottom', confidence: 90, bbox: { x0: 1200, y0: 900, x1: 1500, y1: 960 } }
    ],
    1000,
    500
  );
  assert.equal(offLeftTop.xPct, 0);
  assert.equal(offLeftTop.yPct, 0);
  assert.equal(offLeftTop.fontSize, 20);
  assert.equal(offRightBottom.xPct, 100);
  assert.equal(offRightBottom.yPct, 100);
  assert.equal(offRightBottom.fontSize, 60);
});

test('ocrEngine.isRasterAttachment accepts PNG, JPEG, WebP, GIF and rejects PDF', async () => {
  const { isRasterAttachment } = await loadOcrEngine();

  for (const mimeType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    assert.equal(isRasterAttachment({ id: '1', filename: 'proof', mimeType, versionNumber: 1 }), true, mimeType);
  }
  assert.equal(
    isRasterAttachment({ id: '2', filename: 'proof.pdf', mimeType: 'application/pdf', versionNumber: 1 }),
    false
  );
  assert.equal(
    isRasterAttachment({ id: '3', filename: 'proof.png', mimeType: 'application/pdf', versionNumber: 1 }),
    false
  );
  assert.equal(
    isRasterAttachment({ id: '4', filename: 'export.png', mimeType: '', kind: 'pdf', versionNumber: 1 }),
    false
  );
  assert.equal(isRasterAttachment(null), false);
});

test('ocrEngine.ts contains zero external http/https URLs (zero-egress)', () => {
  const source = readFileSync(path.join(lightTableDir, 'src/ocrEngine.ts'), 'utf8');
  assert.doesNotMatch(source, /https?:\/\//i);
  assert.match(source, /'\.\/ocr\/worker\.min\.js'/);
  assert.match(source, /cacheMethod: 'none'/);
});

function callMcpTool(handleMcpJsonRpc, store, name, args) {
  return handleMcpJsonRpc({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } }, store);
}

test('playground prooflock-mcp serves all 6 tools, keeps project tools off the issue chain, and catches tampering', async () => {
  const { handleMcpJsonRpc, appendHashedAuditEntry } = await loadPlaygroundMcpServer();

  let saved = {
    auditLog: await appendHashedAuditEntry([], { actor: 'Seeder', action: 'SEEDED_DEMO', detail: 'seed' }),
    freezeZones: [],
    pins: [],
    gate: { allowed: false, summary: 'Blocked' },
    tamperFrozen: false
  };
  const store = {
    callerAccountId: 'judge',
    async loadRecord(issueKey) {
      return issueKey === 'MKT-101' ? structuredClone(saved) : null;
    },
    async saveRecord(_issueKey, record) {
      saved = structuredClone(record);
      return structuredClone(saved);
    },
    async runBrandAudit() {
      throw new Error('not used in this test');
    },
    assertSeparationOfDuties() {},
    async listOpenProofs(projectKey) {
      return { projectKey: projectKey || 'MKT', proofs: [{ issueKey: 'MKT-101', summary: 'Banner' }] };
    },
    async getGuidelineImpact() {
      return { ok: true, affected: [{ issueKey: 'MKT-101', summary: 'Banner' }], twgStatus: 'degraded' };
    }
  };

  const list = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, store);
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    [
      'check-freeze-zones',
      'audit-brand-guidelines',
      'approve-proof-cert',
      'list-open-proofs',
      'get-guideline-impact',
      'verify-audit-chain'
    ]
  );

  const open = await callMcpTool(handleMcpJsonRpc, store, 'list-open-proofs', { projectKey: 'mkt' });
  assert.equal(open.result.isError, false);
  assert.equal(open.result.structuredContent.projectKey, 'MKT');
  assert.equal(open.result.structuredContent.count, 1);
  assert.equal(saved.auditLog.length, 1, 'A project-scoped tool must not write to an issue audit chain');

  const badProject = await callMcpTool(handleMcpJsonRpc, store, 'list-open-proofs', { projectKey: 'MKT-1' });
  assert.equal(badProject.result.isError, true);

  const verified = await callMcpTool(handleMcpJsonRpc, store, 'verify-audit-chain', { issueKey: 'MKT-101' });
  assert.equal(verified.result.structuredContent.valid, true);
  assert.equal(verified.result.structuredContent.count, 1);
  assert.equal(saved.auditLog.length, 2);
  assert.equal(saved.auditLog[0].action, 'MCP_TOOL_INVOKED');

  // Edit the seed entry without re-hashing it. The chain must break exactly there.
  saved.auditLog[1] = { ...saved.auditLog[1], detail: 'forged' };
  const tampered = await callMcpTool(handleMcpJsonRpc, store, 'verify-audit-chain', { issueKey: 'MKT-101' });
  assert.equal(tampered.result.isError, false);
  assert.equal(tampered.result.structuredContent.valid, false);
  assert.equal(tampered.result.structuredContent.brokenIndex, 1);

  const impact = await callMcpTool(handleMcpJsonRpc, store, 'get-guideline-impact', { issueKey: 'MKT-101' });
  assert.equal(impact.result.isError, false);
  assert.equal(impact.result.structuredContent.affected.length, 1);
  assert.equal(impact.result.structuredContent.twgStatus, 'degraded');

  const inherited = await callMcpTool(handleMcpJsonRpc, store, '__proto__', { issueKey: 'MKT-101' });
  assert.equal(inherited.error.code, -32602);
});

test('pdfEngine.groupTokensIntoBlocks preserves strict reading order on skewed-Y tokens', async () => {
  const { groupTokensIntoBlocks } = await loadProductionEngines();

  // Adversarially shuffled tokens with slight vertical skew across two lines.
  // A non-transitive comparator (abs(a.y - b.y) <= tol) scrambles these under TimSort.
  const tokens = [
    { text: 'FDIC.', x: 250, endX: 295, y: 106, centerY: 100, fontHeight: 16 },
    { text: 'Equal', x: 10, endX: 58, y: 142, centerY: 136, fontHeight: 16 },
    { text: 'Subject', x: 10, endX: 72, y: 100, centerY: 94, fontHeight: 16 },
    { text: 'Lender.', x: 130, endX: 195, y: 145, centerY: 139, fontHeight: 16 },
    { text: 'Member', x: 180, endX: 242, y: 104, centerY: 98, fontHeight: 16 },
    { text: 'to', x: 80, endX: 98, y: 102, centerY: 96, fontHeight: 16 },
    { text: 'Housing', x: 64, endX: 124, y: 140, centerY: 134, fontHeight: 16 },
    { text: 'approval.', x: 104, endX: 174, y: 103, centerY: 97, fontHeight: 16 }
  ];

  const blocks = groupTokensIntoBlocks(tokens, 960, 540);
  assert.equal(blocks.length, 2, `Expected 2 lines, got ${JSON.stringify(blocks)}`);
  assert.equal(blocks[0].text, 'Subject to approval. Member FDIC.');
  assert.equal(blocks[1].text, 'Equal Housing Lender.');
  assert.ok(blocks[0].yPct < blocks[1].yPct, 'First line must appear above second line');
});

test('pdfEngine.decodeDataUriToUint8Array validates base64 input cleanly', async () => {
  const { decodeDataUriToUint8Array } = await loadProductionEngines();

  const valid = decodeDataUriToUint8Array('data:application/pdf;base64,JVBERi0=');
  assert.equal(Buffer.from(valid).toString('utf8'), '%PDF-');

  assert.throws(() => decodeDataUriToUint8Array(''), /Invalid base64 PDF payload/);
  assert.throws(() => decodeDataUriToUint8Array('data:application/pdf;base64,not!valid!base64'), /Invalid base64 PDF payload/);
});

test('pixelDiff evaluates 4-channel RGBA parity between freeze zones and heatmap', async () => {
  const {
    evaluateFreezeZonesFromBuffers,
    buildDiffHeatmapRgba,
    clampDiffDimensions,
    MAX_DIFF_DIMENSION
  } = await loadProductionEngines();

  const width = 10;
  const height = 10;
  const baseData = new Uint8ClampedArray(width * height * 4);
  const activeData = new Uint8ClampedArray(width * height * 4);

  // Fill both images with identical RGB (120, 120, 120, 255).
  for (let i = 0; i < baseData.length; i += 4) {
    baseData[i] = 120;
    baseData[i + 1] = 120;
    baseData[i + 2] = 120;
    baseData[i + 3] = 255;

    activeData[i] = 120;
    activeData[i + 1] = 120;
    activeData[i + 2] = 120;
    activeData[i + 3] = 255;
  }

  // Change ONLY the alpha channel (255 -> 180, delta = 75 > 36) in the top-left 5x5 quadrant.
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      const idx = (y * width + x) * 4;
      activeData[idx + 3] = 180;
    }
  }

  const zones = [
    {
      id: 'alpha-zone',
      label: 'Alpha region',
      owner: 'Legal',
      xPct: 0,
      yPct: 0,
      wPct: 50,
      hPct: 50,
      tolerancePct: 1.5,
      driftPct: 0,
      violated: false,
      baselineAttachmentId: 'v1'
    },
    {
      id: 'unchanged-zone',
      label: 'Clean region',
      owner: 'Brand',
      xPct: 50,
      yPct: 50,
      wPct: 50,
      hPct: 50,
      tolerancePct: 1.5,
      driftPct: 0,
      violated: false,
      baselineAttachmentId: 'v1'
    }
  ];

  const evaluated = evaluateFreezeZonesFromBuffers(baseData, activeData, width, height, zones);
  assert.equal(evaluated[0].driftPct, 100);
  assert.equal(evaluated[0].violated, true);
  assert.equal(evaluated[1].driftPct, 0);
  assert.equal(evaluated[1].violated, false);

  const heatmap = new Uint8ClampedArray(width * height * 4);
  buildDiffHeatmapRgba(baseData, activeData, heatmap);

  // Top-left pixel (alpha-only change) must be highlighted crimson (244, 63, 94) in heatmap too!
  assert.equal(heatmap[0], 244);
  assert.equal(heatmap[1], 63);
  assert.equal(heatmap[2], 94);
  assert.ok(heatmap[3] >= 185);

  // Bottom-right pixel (unchanged) must be dimmed grayscale (floor(120 * 0.35) = 42).
  const unchangedIdx = (9 * width + 9) * 4;
  assert.equal(heatmap[unchangedIdx], 42);
  assert.equal(heatmap[unchangedIdx + 1], 42);
  assert.equal(heatmap[unchangedIdx + 2], 42);
  assert.equal(heatmap[unchangedIdx + 3], 255);

  // Verify dimension clamp caps oversized images at MAX_DIFF_DIMENSION while keeping aspect ratio.
  const clamped = clampDiffDimensions(4096, 2048);
  assert.equal(clamped.width, MAX_DIFF_DIMENSION);
  assert.equal(clamped.height, MAX_DIFF_DIMENSION / 2);
});

test('pixelDiff fails closed on an out-of-bounds Freeze-Magnet (100% drift, violated)', async () => {
  const { evaluateFreezeZonesFromBuffers } = await loadProductionEngines();

  const width = 10;
  const height = 10;
  // Identical images: an in-bounds zone would report 0% drift.
  const baseData = new Uint8ClampedArray(width * height * 4).fill(200);
  const activeData = new Uint8ClampedArray(width * height * 4).fill(200);
  const outOfBoundsZone = {
    id: 'oob-zone',
    label: 'Off-canvas disclaimer',
    owner: 'Legal',
    xPct: 120,
    yPct: 120,
    wPct: 10,
    hPct: 10,
    tolerancePct: 1.5,
    driftPct: 0,
    violated: false,
    baselineAttachmentId: 'v1'
  };

  const [evaluated] = evaluateFreezeZonesFromBuffers(baseData, activeData, width, height, [outOfBoundsZone]);
  assert.equal(evaluated.driftPct, 100);
  assert.equal(evaluated.violated, true);
});

/**
 * Decodes an 8-bit RGB or RGBA, non-interlaced PNG (the demo banners) into RGBA bytes.
 * Node has no canvas, so this stands in for ctx.getImageData in the browser.
 */
function decodePngToRgba(base64) {
  const png = Buffer.from(base64, 'base64');
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'Only 8-bit PNGs are supported');
      assert.equal(data[12], 0, 'Interlaced PNGs are not supported');
      channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
      assert.ok(channels > 0, `Unsupported PNG color type ${data[9]}`);
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    offset += 12 + length;
  }

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? pixels[y * stride + i - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= channels ? pixels[(y - 1) * stride + i - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[y * stride + i] = (line[i] + predictor) & 0xff;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    rgba[p * 4] = pixels[p * channels];
    rgba[p * 4 + 1] = pixels[p * channels + 1];
    rgba[p * 4 + 2] = pixels[p * channels + 2];
    rgba[p * 4 + 3] = channels === 4 ? pixels[p * channels + 3] : 255;
  }
  return { width, height, rgba };
}

// Same Lock Boxes that the backend demo seed creates for the NovaCard Pro proof.
const NOVACARD_ZONES = [
  {
    id: 'fz-fdic-disclaimer',
    label: 'FDIC & APR Legal Disclaimer',
    owner: 'Legal Compliance',
    xPct: 4.3,
    yPct: 84.4,
    wPct: 91.4,
    hPct: 11.4,
    tolerancePct: 1.5,
    driftPct: 0,
    violated: false,
    baselineAttachmentId: 'v1'
  },
  {
    id: 'fz-price-badge',
    label: 'Approved $59/mo Price Badge',
    owner: 'Finance & Pricing',
    xPct: 5.2,
    yPct: 55.2,
    wPct: 21.8,
    hPct: 14.6,
    tolerancePct: 1.5,
    driftPct: 0,
    violated: false,
    baselineAttachmentId: 'v1'
  }
];

test('pixelDiff forgives a 1px shift of an identical banner inside a Lock Box (0.00% drift)', async () => {
  const { evaluateFreezeZonesFromBuffers } = await loadProductionEngines();

  // A sharp high-contrast banner: alternating 3px black and white stripes with a text-like block.
  const width = 120;
  const height = 60;
  const paintBanner = (shiftX, shiftY) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const sx = x - shiftX;
        const sy = y - shiftY;
        const stripe = Math.floor(sx / 3) % 2 === 0;
        const block = sx > 30 && sx < 90 && sy > 20 && sy < 40 && (sx + sy) % 5 < 2;
        const v = stripe !== block ? 255 : 0;
        const i = (y * width + x) * 4;
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v;
        data[i + 3] = 255;
      }
    }
    return data;
  };

  const baseData = paintBanner(0, 0);
  const shiftedData = paintBanner(1, 1);
  const zone = {
    ...NOVACARD_ZONES[0],
    xPct: 10,
    yPct: 10,
    wPct: 80,
    hPct: 80
  };

  const [evaluated] = evaluateFreezeZonesFromBuffers(baseData, shiftedData, width, height, [zone]);
  assert.equal(evaluated.driftPct, 0);
  assert.equal(evaluated.violated, false);
  assert.deepEqual(evaluated.bestShift, { dx: 1, dy: 1 });

  // Control: the same shift beyond the +/- 2px tolerance is still caught.
  const farData = paintBanner(3, 0);
  const [far] = evaluateFreezeZonesFromBuffers(baseData, farData, width, height, [zone]);
  assert.ok(far.driftPct > zone.tolerancePct, `Expected a 3px shift to drift, got ${far.driftPct}%`);
  assert.equal(far.violated, true);
});

test('pixelDiff still fails the real NovaCard Pro v2 FDIC tamper and keeps the $59/mo badge at 0.00%', async () => {
  const { evaluateFreezeZonesFromBuffers, DEMO_BANNERS } = await loadProductionEngines();

  const v1 = decodePngToRgba(DEMO_BANNERS['novacard_banner_v1.png']);
  const v2 = decodePngToRgba(DEMO_BANNERS['novacard_banner_v2_agency.png']);
  assert.equal(v1.width, v2.width);
  assert.equal(v1.height, v2.height);

  const [fdic, priceBadge] = evaluateFreezeZonesFromBuffers(
    v1.rgba,
    v2.rgba,
    v1.width,
    v1.height,
    NOVACARD_ZONES
  );

  assert.equal(fdic.violated, true, `FDIC disclaimer must fail, got ${fdic.driftPct}%`);
  assert.ok(
    fdic.driftPct > fdic.tolerancePct,
    `FDIC disclaimer drift must exceed ${fdic.tolerancePct}%, got ${fdic.driftPct}%`
  );
  assert.equal(priceBadge.driftPct, 0);
  assert.equal(priceBadge.violated, false);
});

test('pixelDiff.renderCertificatePng clamps tag X and footer maxWidth on narrow images and zeroes canvas', async () => {
  const { renderCertificatePng } = await loadProductionEngines();

  const fillRectCalls = [];
  const fillTextCalls = [];
  let createdCanvas = null;

  const mockCtx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    drawImage() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    measureText(text) {
      return { width: text.length * 8 };
    },
    fillRect(x, y, w, h) {
      fillRectCalls.push({ x, y, w, h });
    },
    fillText(text, x, y, maxWidth) {
      fillTextCalls.push({ text, x, y, maxWidth });
    }
  };

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      createdCanvas = {
        width: 0,
        height: 0,
        getContext() {
          return mockCtx;
        },
        toDataURL() {
          return 'data:image/png;base64,MOCK';
        }
      };
      return createdCanvas;
    }
  };

  try {
    const narrowWidth = 220;
    const narrowImg = { naturalWidth: narrowWidth, naturalHeight: 160 };
    const zones = [
      {
        id: 'fz-right',
        label: 'Very Long Compliance Disclaimer Label',
        owner: 'Legal',
        xPct: 82,
        yPct: 25,
        wPct: 16,
        hPct: 20,
        tolerancePct: 1.5,
        driftPct: 0,
        violated: false,
        baselineAttachmentId: 'v1'
      }
    ];

    const uri = renderCertificatePng(narrowImg, 'MKT-42', 'narrow_banner.png', zones, '2026-12-13T00:00:00.000Z');
    assert.equal(uri, 'data:image/png;base64,MOCK');

    // First fillRect is the zone tag background (second is the footer bar).
    const tagRect = fillRectCalls[0];
    assert.ok(tagRect.x >= 0, `tagX must be >= 0, got ${tagRect.x}`);
    assert.ok(tagRect.x + tagRect.w <= narrowWidth, `tag right edge ${tagRect.x + tagRect.w} must be <= ${narrowWidth}`);

    // All three fillText calls (zone tag + 2 footer lines) must pass a bounded maxWidth.
    assert.equal(fillTextCalls.length, 3);
    for (const call of fillTextCalls) {
      assert.equal(typeof call.maxWidth, 'number', `fillText("${call.text}") must pass maxWidth`);
      assert.ok(call.maxWidth > 0 && call.maxWidth <= narrowWidth, `maxWidth ${call.maxWidth} out of bounds`);
    }
    assert.equal(fillTextCalls[1].maxWidth, narrowWidth - 48);
    assert.equal(fillTextCalls[2].maxWidth, narrowWidth - 48);

    // Temp canvas dimensions must be zeroed in finally.
    assert.equal(createdCanvas.width, 0);
    assert.equal(createdCanvas.height, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('pixelDiff.renderCertificatePng clamps high-res proof dimensions to MAX_DIFF_DIMENSION', async () => {
  const { renderCertificatePng, MAX_DIFF_DIMENSION } = await loadProductionEngines();

  let maxAssignedWidth = 0;
  let maxAssignedHeight = 0;
  let drawImageArgs = null;
  let createdCanvas = null;

  const mockCtx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    drawImage(_img, x, y, w, h) {
      drawImageArgs = { x, y, w, h };
    },
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    measureText(text) {
      return { width: text.length * 8 };
    },
    fillRect() {},
    fillText() {}
  };

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      let width = 0;
      let height = 0;
      createdCanvas = {
        get width() {
          return width;
        },
        set width(v) {
          width = v;
          if (v > maxAssignedWidth) maxAssignedWidth = v;
        },
        get height() {
          return height;
        },
        set height(v) {
          height = v;
          if (v > maxAssignedHeight) maxAssignedHeight = v;
        },
        getContext() {
          return mockCtx;
        },
        toDataURL() {
          return 'data:image/png;base64,CLAMPED';
        }
      };
      return createdCanvas;
    }
  };

  try {
    const hiResImg = { naturalWidth: 6000, naturalHeight: 3000 };
    const uri = renderCertificatePng(hiResImg, 'MKT-99', 'print_4k.png', [], '2026-12-13T00:00:00.000Z');
    assert.equal(uri, 'data:image/png;base64,CLAMPED');

    // 6000x3000 must clamp to 2048x1024 + 74px certificate footer.
    assert.equal(maxAssignedWidth, MAX_DIFF_DIMENSION);
    assert.equal(maxAssignedHeight, MAX_DIFF_DIMENSION / 2 + 74);
    assert.deepEqual(drawImageArgs, { x: 0, y: 0, w: MAX_DIFF_DIMENSION, h: MAX_DIFF_DIMENSION / 2 });

    // Temp canvas must still be zeroed in finally.
    assert.equal(createdCanvas.width, 0);
    assert.equal(createdCanvas.height, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('pixelDiff.computeDataUriSha256 returns exact lowercase 64-char SHA-256 hex digest', async () => {
  const { computeDataUriSha256 } = await loadProductionEngines();

  // Known SHA-256 vector for ASCII "hello" (base64: aGVsbG8=)
  const helloHash = await computeDataUriSha256('data:text/plain;base64,aGVsbG8=');
  assert.equal(
    helloHash,
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
  );
  assert.equal(helloHash.length, 64);

  // Known SHA-256 vector for empty byte sequence
  const emptyHash = await computeDataUriSha256('data:application/octet-stream;base64,');
  assert.equal(
    emptyHash,
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
});

test('pixelDiff.renderCertificatePng stamps approverName and truncated SHA-256 with clamped maxWidth', async () => {
  const { renderCertificatePng } = await loadProductionEngines();

  const fillTextCalls = [];
  let maxAssignedHeight = 0;
  let createdCanvas = null;

  const mockCtx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    drawImage() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    measureText(text) {
      return { width: text.length * 8 };
    },
    fillRect() {},
    fillText(text, x, y, maxWidth) {
      fillTextCalls.push({ text, x, y, maxWidth });
    }
  };

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      let width = 0;
      let height = 0;
      createdCanvas = {
        get width() {
          return width;
        },
        set width(v) {
          width = v;
        },
        get height() {
          return height;
        },
        set height(v) {
          height = v;
          if (v > maxAssignedHeight) maxAssignedHeight = v;
        },
        getContext() {
          return mockCtx;
        },
        toDataURL() {
          return 'data:image/png;base64,CERT_SHA';
        }
      };
      return createdCanvas;
    }
  };

  try {
    const imgWidth = 260;
    const imgHeight = 140;
    const sampleSha = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
    const uri = renderCertificatePng(
      { naturalWidth: imgWidth, naturalHeight: imgHeight },
      'MKT-77',
      'campaign_final.png',
      [],
      '2026-12-14T00:00:00.000Z',
      { approverName: 'Alex Rivera', sha256: sampleSha }
    );

    assert.equal(uri, 'data:image/png;base64,CERT_SHA');
    assert.equal(maxAssignedHeight, imgHeight + 96);
    assert.equal(fillTextCalls.length, 3);

    const auditLine = fillTextCalls[2];
    assert.ok(auditLine.text.includes('Approved by: Alex Rivera'), `Expected approver in "${auditLine.text}"`);
    assert.ok(
      auditLine.text.includes('SHA-256: 2cf24dba5fb0a30e...'),
      `Expected truncated SHA-256 in "${auditLine.text}"`
    );

    for (const call of fillTextCalls) {
      assert.equal(call.maxWidth, imgWidth - 48);
    }

    assert.equal(createdCanvas.width, 0);
    assert.equal(createdCanvas.height, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('pdfEngine.getPdfWorker removes boot listeners and recovers via main-thread fallback after runtime worker error', async () => {
  const prevWorker = globalThis.Worker;
  const prevPdfjsWorker = globalThis.pdfjsWorker;
  const spawnedWorkers = [];

  class FakeWorker {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.terminated = false;
      this.listeners = new Map();
      spawnedWorkers.push(this);
      queueMicrotask(() => {
        this.emit('message', { data: { action: 'ready' } });
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, event = {}) {
      for (const fn of [...(this.listeners.get(type) || [])]) {
        fn(event);
      }
    }
    terminate() {
      this.terminated = true;
    }
  }

  globalThis.Worker = FakeWorker;
  delete globalThis.pdfjsWorker;

  try {
    const { getPdfWorker } = await loadProductionEngines();

    // First call boots a real worker and returns PDFWorker instance.
    const firstWorker = await getPdfWorker();
    assert.ok(firstWorker, 'Expected PDFWorker instance on initial boot');
    assert.equal(spawnedWorkers.length, 1);

    const port = spawnedWorkers[0];
    // Boot message listener must be removed, and only ONE runtime error/messageerror listener remains.
    assert.equal(port.listeners.get('message')?.size || 0, 0);
    assert.equal(port.listeners.get('error')?.size || 0, 1);
    assert.equal(port.listeners.get('messageerror')?.size || 0, 1);
    assert.equal(port.terminated, false);

    // Simulate runtime worker crash.
    port.emit('error', new Event('error'));
    assert.equal(port.terminated, true, 'Broken worker must be terminated on runtime error');
    assert.equal(port.listeners.get('error')?.size || 0, 0);
    assert.equal(port.listeners.get('messageerror')?.size || 0, 0);

    // Subsequent call must recover cleanly via main-thread fallback (undefined + globalThis.pdfjsWorker set)
    // without spawning another broken worker.
    const recoveredWorker = await getPdfWorker();
    assert.equal(recoveredWorker, undefined);
    assert.ok(globalThis.pdfjsWorker, 'Main-thread fallback must populate globalThis.pdfjsWorker');
    assert.equal(spawnedWorkers.length, 1, 'Recovery must not re-spawn a broken worker');
  } finally {
    globalThis.Worker = prevWorker;
    if (prevPdfjsWorker === undefined) {
      delete globalThis.pdfjsWorker;
    } else {
      globalThis.pdfjsWorker = prevPdfjsWorker;
    }
  }
});

test('pixelDiff.analyzeImageVisualPreflight passes WCAG AA on high-contrast black-on-white image', async () => {
  const { analyzeImageVisualPreflight } = await loadProductionEngines();

  const prevDocument = globalThis.document;
  let createdCanvas = null;

  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      let width = 0;
      let height = 0;
      createdCanvas = {
        get width() {
          return width;
        },
        set width(v) {
          width = v;
        },
        get height() {
          return height;
        },
        set height(v) {
          height = v;
        },
        getContext() {
          return {
            drawImage() {},
            getImageData(_x, _y, w, h) {
              const data = new Uint8ClampedArray(w * h * 4);
              const half = Math.floor((w * h) / 2);
              for (let p = 0; p < w * h; p++) {
                const offset = p * 4;
                const val = p < half ? 255 : 0;
                data[offset] = val;
                data[offset + 1] = val;
                data[offset + 2] = val;
                data[offset + 3] = 255;
              }
              return { data };
            }
          };
        }
      };
      return createdCanvas;
    }
  };

  try {
    const result = analyzeImageVisualPreflight({ naturalWidth: 1200, naturalHeight: 600 });
    assert.equal(result.width, 1200);
    assert.equal(result.height, 600);
    assert.ok(result.dominantHexes.includes('#ffffff'), `Expected #ffffff in ${JSON.stringify(result.dominantHexes)}`);
    assert.ok(result.dominantHexes.includes('#000000'), `Expected #000000 in ${JSON.stringify(result.dominantHexes)}`);
    assert.ok(result.contrastRatio >= 4.5, `Expected contrast >= 4.5, got ${result.contrastRatio}`);
    assert.equal(result.wcagAaPass, true);
    assert.equal(createdCanvas.width, 0);
    assert.equal(createdCanvas.height, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('pixelDiff.analyzeImageVisualPreflight fails WCAG AA on low-contrast gray-on-gray image', async () => {
  const { analyzeImageVisualPreflight } = await loadProductionEngines();

  const prevDocument = globalThis.document;
  let createdCanvas = null;

  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      let width = 0;
      let height = 0;
      createdCanvas = {
        get width() {
          return width;
        },
        set width(v) {
          width = v;
        },
        get height() {
          return height;
        },
        set height(v) {
          height = v;
        },
        getContext() {
          return {
            drawImage() {},
            getImageData(_x, _y, w, h) {
              const data = new Uint8ClampedArray(w * h * 4);
              const half = Math.floor((w * h) / 2);
              for (let p = 0; p < w * h; p++) {
                const offset = p * 4;
                const val = p < half ? 128 : 160;
                data[offset] = val;
                data[offset + 1] = val;
                data[offset + 2] = val;
                data[offset + 3] = 255;
              }
              return { data };
            }
          };
        }
      };
      return createdCanvas;
    }
  };

  try {
    const result = analyzeImageVisualPreflight({ naturalWidth: 800, naturalHeight: 400 });
    assert.equal(result.width, 800);
    assert.equal(result.height, 400);
    assert.equal(result.dominantHexes.length, 2);
    assert.ok(result.contrastRatio < 4.5, `Expected contrast < 4.5, got ${result.contrastRatio}`);
    assert.equal(result.wcagAaPass, false);
    assert.equal(createdCanvas.width, 0);
    assert.equal(createdCanvas.height, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});
