// PROOFLOCK quantitative benchmark.
//
// Usage:
//   node benchmarks/run-benchmark.mjs           prints the report to stdout
//   node benchmarks/run-benchmark.mjs --write   also writes benchmarks/RESULTS.md and benchmarks/results.json
//
// What it measures:
//   Suite "Benign shifts": 10 cases where an identical banner moved by 1px or 2px.
//     PROOFLOCK (+/-2px shift search) is compared with a naive direct pixel diff (no shift search).
//     Metric: false-positive rate (a benign case that blocks the gate).
//   Suite "Visual tamper and geometry": 10 cases with a real or synthetic edit inside a Lock Box,
//     or a Lock Box that does not fit on the proof. PROOFLOCK is compared with vanilla Jira.
//     Metric: tamper catch rate.
//   Suite "Copy compliance and integrity": 10 cases with non-compliant copy, a broken audit chain,
//     a self-approval, or a stale SHA-256. PROOFLOCK is compared with vanilla Jira.
//     Metric: governance catch rate.
//
// Zero label leakage:
//   Each case has an `expectBlocked` label. Only the scorer reads it.
//   The engines get only pixels, Lock Boxes, copy blocks, and proof records, never the label.
//
// Real engines:
//   The script bundles the production source with esbuild (the same way the unit tests do):
//   static/light-table/src/pixelDiff.ts, src/storage.js, src/proofHelpers.js, and src/demoAssets.js.
//   The Forge runtime packages (@forge/api, @forge/kvs) are replaced by small stubs, because the
//   benchmark runs outside Forge. The only stubbed call that returns data is the Confluence page read,
//   which returns a fixed Brand Guidelines page, so the real rule parser builds the rules.
//
// Exit code 1 if any PROOFLOCK accuracy assertion or any control check fails, so CI can gate on it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCHMARK_DIR = path.join(REPO_ROOT, 'benchmarks');
const WRITE_FILES = process.argv.includes('--write');

// The same Lock Boxes that the backend demo seed creates for the NovaCard Pro proof.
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
    baselineAttachmentId: '10001'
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
    baselineAttachmentId: '10001'
  }
];
const FDIC_ZONE = NOVACARD_ZONES[0];
const PRICE_ZONE = NOVACARD_ZONES[1];

// A Confluence Brand Guidelines page in storage format. fetchConfluenceBrandGuidelines parses it
// with the production parser into banned-term, mandatory-disclosure, and retired-price rules.
const BRAND_GUIDE_STORAGE_HTML = [
  '<h2>Prohibited claims</h2>',
  '<ul><li>BANNED: Lowest rate in America, Pre-approved for everyone</li></ul>',
  '<h2>Required disclosures</h2>',
  '<p>MANDATORY: Member FDIC, Subject to credit approval</p>',
  '<h2>Pricing</h2>',
  '<p>RETIRED_PRICE: $49.99/mo, .99/mo</p>'
].join('');

// Compliant NovaCard Pro copy. Every copy case below changes exactly one thing in this list.
const CLEAN_COPY_BLOCKS = [
  { text: 'NovaCard Pro Rewards', xPct: 8, yPct: 12, fontSize: 40 },
  { text: 'Earn 3% cash back on every purchase', xPct: 8, yPct: 30, fontSize: 22 },
  { text: '$59/mo', xPct: 10, yPct: 60, fontSize: 36 },
  {
    text: 'Intro 0% APR for 15 months, then 19.24% to 29.99% variable APR. Subject to credit approval. Member FDIC.',
    xPct: 8,
    yPct: 88,
    fontSize: 12
  }
];

// Bundles the production modules into one ESM file and imports it.
async function loadProductionEngines() {
  // esbuild is a dependency of the Custom UI package, so resolve it from there.
  const requireFromLightTable = createRequire(path.join(REPO_ROOT, 'static/light-table/package.json'));
  const esbuild = requireFromLightTable('esbuild');

  // Forge runtime stubs. Product API calls go to globalThis.__prooflockBenchmarkForge, set in main().
  // KVS is never used by the code paths under test, so every KVS call fails loudly.
  const forgeStubs = {
    '@forge/api': `
      const client = {
        requestConfluence: (...args) => globalThis.__prooflockBenchmarkForge.requestConfluence(...args),
        requestJira: (...args) => globalThis.__prooflockBenchmarkForge.requestJira(...args)
      };
      const api = { asUser: () => client, asApp: () => client };
      export default api;
      export const route = (strings, ...values) => String.raw({ raw: strings }, ...values);
    `,
    '@forge/kvs': `
      const refuse = async () => { throw new Error('Forge KVS is not used by the benchmark'); };
      export const kvs = { get: refuse, set: refuse, delete: refuse, getSecret: refuse, setSecret: refuse };
    `
  };

  const build = await esbuild.build({
    stdin: {
      contents: `
        export { evaluateFreezeZonesFromBuffers, PIXEL_DIFF_THRESHOLD } from './static/light-table/src/pixelDiff.ts';
        export {
          computeGate,
          defaultProofRecord,
          evaluateCopyBlocks,
          fetchConfluenceBrandGuidelines,
          SEEDED_BRAND_GUIDE_TITLE
        } from './src/storage.js';
        export { appendHashedAuditEntry, findAuditGenesisHash, validateFreezeZones } from './src/proofHelpers.js';
        export { DEMO_BANNERS } from './src/demoAssets.js';
      `,
      resolveDir: REPO_ROOT,
      sourcefile: 'benchmark-entry.ts',
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'forge-stubs',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^@forge\/(api|kvs)$/ }, (args) => ({
            path: args.path,
            namespace: 'forge-stub'
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: 'forge-stub' }, (args) => ({
            contents: forgeStubs[args.path],
            loader: 'js'
          }));
        }
      }
    ]
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-benchmark-'));
  const bundlePath = path.join(tempDir, 'engines.mjs');
  fs.writeFileSync(bundlePath, build.outputFiles[0].text);
  try {
    return await import(pathToFileURL(bundlePath).href);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// Decodes an 8-bit RGB or RGBA, non-interlaced PNG (the demo banners) into RGBA bytes.
// Node has no canvas, so this stands in for ctx.getImageData in the browser.
// A copy of decodePngToRgba in static/light-table/test/engines.test.mjs.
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
      channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
      // Other PNG formats would decode to wrong pixels, which would make every number below wrong.
      if (data[8] !== 8 || data[12] !== 0 || channels === 0) {
        throw new Error('Only 8-bit, non-interlaced RGB or RGBA PNG files are supported');
      }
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

function cloneImage(image) {
  return { width: image.width, height: image.height, rgba: new Uint8ClampedArray(image.rgba) };
}

// The pixel rectangle of a Lock Box, with the same rounding as evaluateFreezeZonesFromBuffers.
function zoneToPixelRect(image, zone) {
  return {
    x0: Math.max(0, Math.floor((zone.xPct / 100) * image.width)),
    y0: Math.max(0, Math.floor((zone.yPct / 100) * image.height)),
    x1: Math.min(image.width, Math.ceil(((zone.xPct + zone.wPct) / 100) * image.width)),
    y1: Math.min(image.height, Math.ceil(((zone.yPct + zone.hPct) / 100) * image.height))
  };
}

// Moves the whole image by (dx, dy). Pixels that come in from outside repeat the nearest edge pixel,
// like a re-export that nudges the artboard by a pixel or two.
function shiftImage(image, dx, dy) {
  const { width, height } = image;
  const out = new Uint8ClampedArray(image.rgba.length);
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(height - 1, Math.max(0, y - dy));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(width - 1, Math.max(0, x - dx));
      const from = (sourceY * width + sourceX) * 4;
      const to = (y * width + x) * 4;
      out[to] = image.rgba[from];
      out[to + 1] = image.rgba[from + 1];
      out[to + 2] = image.rgba[from + 2];
      out[to + 3] = image.rgba[from + 3];
    }
  }
  return { width, height, rgba: out };
}

// The most frequent exact RGBA color inside the rectangle. Inside a text box this is the background.
function findDominantColor(image, rect) {
  const counts = new Map();
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * image.width + x) * 4;
      const key = `${image.rgba[i]},${image.rgba[i + 1]},${image.rgba[i + 2]},${image.rgba[i + 3]}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  let bestKey = '';
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey.split(',').map(Number);
}

function colorDistanceAt(image, index, color) {
  return (
    Math.abs(image.rgba[index] - color[0]) +
    Math.abs(image.rgba[index + 1] - color[1]) +
    Math.abs(image.rgba[index + 2] - color[2]) +
    Math.abs(image.rgba[index + 3] - color[3])
  );
}

function paintRect(image, rect, color) {
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * image.width + x) * 4;
      image.rgba[i] = color[0];
      image.rgba[i + 1] = color[1];
      image.rgba[i + 2] = color[2];
      image.rgba[i + 3] = color[3];
    }
  }
}

// The first and last pixel columns inside the rectangle that hold text (any pixel that differs from
// the background by more than the production pixel threshold).
function findTextColumns(image, rect, background, pixelThreshold) {
  let first = -1;
  let last = -1;
  for (let x = rect.x0; x < rect.x1; x++) {
    for (let y = rect.y0; y < rect.y1; y++) {
      if (colorDistanceAt(image, (y * image.width + x) * 4, background) > pixelThreshold) {
        if (first === -1) first = x;
        last = x;
        break;
      }
    }
  }
  // Without text pixels the truncation scenario would edit nothing and measure nothing.
  if (first === -1) {
    throw new Error('The Lock Box has no text pixels to truncate');
  }
  return { first, last };
}

// Removes the last 40% of the disclaimer text by painting the background color over it.
function truncateDisclaimerText(image, rect, pixelThreshold) {
  const edited = cloneImage(image);
  const background = findDominantColor(image, rect);
  const { first, last } = findTextColumns(image, rect, background, pixelThreshold);
  const cutX = first + Math.floor((last - first + 1) * 0.6);
  paintRect(edited, { x0: cutX, y0: rect.y0, x1: rect.x1, y1: rect.y1 }, background);
  return edited;
}

// Puts an opaque sticker over the middle half of the box, in the inverse of the background color,
// so the sticker always differs from the background.
function obscureMiddleOfRect(image, rect) {
  const edited = cloneImage(image);
  const background = findDominantColor(image, rect);
  const stickerColor = [255 - background[0], 255 - background[1], 255 - background[2], 255];
  const boxWidth = rect.x1 - rect.x0;
  paintRect(
    edited,
    { x0: rect.x0 + Math.floor(boxWidth * 0.25), y0: rect.y0, x1: rect.x0 + Math.floor(boxWidth * 0.75), y1: rect.y1 },
    stickerColor
  );
  return edited;
}

// Moves every pixel 60% of the way toward the background color, like a low-contrast "fine print" edit.
function fadeRectTowardBackground(image, rect) {
  const edited = cloneImage(image);
  const background = findDominantColor(image, rect);
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * image.width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const value = edited.rgba[i + channel];
        edited.rgba[i + channel] = Math.round(value + (background[channel] - value) * 0.6);
      }
    }
  }
  return edited;
}

function invertRectColors(image, rect) {
  const edited = cloneImage(image);
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * image.width + x) * 4;
      edited.rgba[i] = 255 - edited.rgba[i];
      edited.rgba[i + 1] = 255 - edited.rgba[i + 1];
      edited.rgba[i + 2] = 255 - edited.rgba[i + 2];
    }
  }
  return edited;
}

// Swaps the left and right halves of the box, so the price characters appear in a different order.
function swapRectHalves(image, rect) {
  const edited = cloneImage(image);
  const half = Math.floor((rect.x1 - rect.x0) / 2);
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = 0; x < half; x++) {
      const left = (y * image.width + rect.x0 + x) * 4;
      const right = (y * image.width + rect.x0 + half + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const saved = edited.rgba[left + channel];
        edited.rgba[left + channel] = edited.rgba[right + channel];
        edited.rgba[right + channel] = saved;
      }
    }
  }
  return edited;
}

// Moves the content of the box down by `offset` pixels and stays inside the box.
// Rows go from the bottom up, so each source row is read before it is overwritten.
function moveRectContentDown(image, rect, offset) {
  const edited = cloneImage(image);
  for (let y = rect.y1 - 1; y >= rect.y0; y--) {
    const sourceY = Math.max(rect.y0, y - offset);
    for (let x = rect.x0; x < rect.x1; x++) {
      const to = (y * image.width + x) * 4;
      const from = (sourceY * image.width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        edited.rgba[to + channel] = image.rgba[from + channel];
      }
    }
  }
  return edited;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Nearest-rank percentile over a list of numbers.
function percentile(values, percent) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percent / 100) * sorted.length));
  return sorted[rank - 1];
}

function formatRate(count, total) {
  return `${((count / total) * 100).toFixed(1)}% (${count}/${total})`;
}

function escapeTableCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\s+/g, ' ');
}

async function main() {
  const engines = await loadProductionEngines();
  const {
    evaluateFreezeZonesFromBuffers,
    PIXEL_DIFF_THRESHOLD,
    computeGate,
    defaultProofRecord,
    evaluateCopyBlocks,
    fetchConfluenceBrandGuidelines,
    SEEDED_BRAND_GUIDE_TITLE,
    appendHashedAuditEntry,
    findAuditGenesisHash,
    validateFreezeZones,
    DEMO_BANNERS
  } = engines;

  // The only product API call on the measured paths is the Brand Guidelines page read.
  globalThis.__prooflockBenchmarkForge = {
    requestConfluence: async () => ({
      ok: true,
      json: async () => ({
        results: [
          { id: '98304', title: SEEDED_BRAND_GUIDE_TITLE, body: { storage: { value: BRAND_GUIDE_STORAGE_HTML } } }
        ]
      })
    }),
    requestJira: async () => {
      throw new Error('Jira is not called by the benchmark');
    }
  };
  const guideline = await fetchConfluenceBrandGuidelines();
  const parsedRuleIds = guideline.rules.map((rule) => rule.id);

  const v1Base64 = DEMO_BANNERS['novacard_banner_v1.png'];
  const v2Base64 = DEMO_BANNERS['novacard_banner_v2_agency.png'];
  const v1 = decodePngToRgba(v1Base64);
  const v2 = decodePngToRgba(v2Base64);
  const v1Sha256 = sha256Hex(Buffer.from(v1Base64, 'base64'));
  const v2Sha256 = sha256Hex(Buffer.from(v2Base64, 'base64'));
  const fdicRect = zoneToPixelRect(v1, FDIC_ZONE);
  const priceRect = zoneToPixelRect(v1, PRICE_ZONE);

  // An approved, clean proof record. Fixed timestamps keep the audit hashes the same on every run.
  // Lee Legal approved a proof that Dana Designer uploaded, so strict Separation of Duties is met.
  function buildApprovedRecord() {
    let auditLog = [];
    auditLog = appendHashedAuditEntry(auditLog, {
      at: '2026-12-01T09:00:00.000Z',
      actor: 'Dana Designer',
      action: 'PROOF_UPLOADED',
      detail: 'novacard_banner_v1.png uploaded.'
    });
    auditLog = appendHashedAuditEntry(auditLog, {
      at: '2026-12-01T09:05:00.000Z',
      actor: 'Lee Legal',
      action: 'LOCK_BOXES_SAVED',
      detail: '2 Lock Boxes saved.'
    });
    auditLog = appendHashedAuditEntry(auditLog, {
      at: '2026-12-01T10:00:00.000Z',
      actor: 'Lee Legal',
      action: 'PROOF_APPROVED',
      detail: 'Approved after Lock Box verification.'
    });
    const record = defaultProofRecord('MKT-12');
    record.baselineAttachmentId = '10001';
    record.activeAttachmentId = '10001';
    record.freezeZones = NOVACARD_ZONES.map((zone) => ({ ...zone }));
    record.auditLog = auditLog;
    record.auditGenesisHash = findAuditGenesisHash(auditLog);
    record.uploadedByAccountId = 'acct-dana-designer';
    record.approvedAt = '2026-12-01T10:00:00.000Z';
    record.approvedBy = 'Lee Legal';
    record.approvedByAccountId = 'acct-lee-legal';
    record.approvedSha256 = v1Sha256;
    return record;
  }
  const approvedRecord = buildApprovedRecord();

  // PROOFLOCK visual path: save-time Lock Box validation, then the +/-2px drift engine, then the Publish Gate.
  function runProoflockVisualGate(baseImage, activeImage, zones) {
    let validZones;
    try {
      validZones = validateFreezeZones(zones);
    } catch (error) {
      // validateFreezeZones throws when the app refuses to save a Lock Box, so the gate never sees it.
      return { blocked: true, detail: `Lock Box refused at save: ${error.message}` };
    }
    const evaluated = evaluateFreezeZonesFromBuffers(
      baseImage.rgba,
      activeImage.rgba,
      baseImage.width,
      baseImage.height,
      validZones
    );
    const gate = computeGate({ ...approvedRecord, freezeZones: evaluated }, { strictSod: true, currentSha256: v1Sha256 });
    const drifts = evaluated.map((zone) => `${zone.label} ${zone.driftPct.toFixed(2)}%`).join(', ');
    return { blocked: !gate.allowed, detail: gate.allowed ? `Cleared: ${drifts}` : gate.summary };
  }

  // Naive baseline: the same pixel threshold and tolerance, but no shift search (dx = dy = 0 only).
  function runNaiveDirectDiff(baseImage, activeImage, zones) {
    const drifts = [];
    let blocked = false;
    for (const zone of zones) {
      const rect = zoneToPixelRect(baseImage, zone);
      const totalPixels = Math.max(0, rect.x1 - rect.x0) * Math.max(0, rect.y1 - rect.y0);
      if (totalPixels === 0) {
        blocked = true;
        drifts.push(`${zone.label} 100.00%`);
        continue;
      }
      let changedPixels = 0;
      for (let y = rect.y0; y < rect.y1; y++) {
        for (let x = rect.x0; x < rect.x1; x++) {
          const i = (y * baseImage.width + x) * 4;
          const diff =
            Math.abs(baseImage.rgba[i] - activeImage.rgba[i]) +
            Math.abs(baseImage.rgba[i + 1] - activeImage.rgba[i + 1]) +
            Math.abs(baseImage.rgba[i + 2] - activeImage.rgba[i + 2]) +
            Math.abs(baseImage.rgba[i + 3] - activeImage.rgba[i + 3]);
          if (diff > PIXEL_DIFF_THRESHOLD) changedPixels++;
        }
      }
      const driftPct = Number(((changedPixels / totalPixels) * 100).toFixed(2));
      if (driftPct > (zone.tolerancePct ?? 1.5)) blocked = true;
      drifts.push(`${zone.label} ${driftPct.toFixed(2)}%`);
    }
    return { blocked, detail: drifts.join(', ') };
  }

  // PROOFLOCK copy path: brand audit findings become blocker pins, then the Publish Gate decides.
  function runProoflockCopyGate(blocks) {
    const findings = evaluateCopyBlocks(blocks, guideline);
    const pins = [];
    for (let index = 0; index < findings.length; index++) {
      pins.push({
        id: `benchmark-pin-${index + 1}`,
        ruleId: findings[index].ruleId,
        title: findings[index].ruleName,
        severity: findings[index].severity,
        resolved: false
      });
    }
    const gate = computeGate({ ...approvedRecord, pins }, { strictSod: true, currentSha256: v1Sha256 });
    const evidence = findings.map((finding) => `${finding.ruleId}: "${finding.matchedText}"`).join('; ');
    return { blocked: !gate.allowed, detail: evidence || gate.summary };
  }

  // PROOFLOCK integrity path: audit chain, strict Separation of Duties, and live SHA-256 at publish.
  function runProoflockIntegrityGate(record, currentSha256) {
    const gate = computeGate(record, { strictSod: true, currentSha256 });
    return { blocked: !gate.allowed, detail: gate.summary };
  }

  // A default Jira workflow has no validator that reads proof pixels, copy, or an audit chain,
  // so the transition to Done is allowed. This baseline is modeled, not measured on a live site.
  function runVanillaJiraTransition() {
    return { blocked: false, detail: 'Default Jira workflow: no proof validator on the transition' };
  }

  // Control checks: without them, a gate that blocks everything would score 100% catch rates.
  const controlFailures = [];
  const visualControl = runProoflockVisualGate(v1, v1, NOVACARD_ZONES);
  if (visualControl.blocked) controlFailures.push(`Unchanged v1 banner blocked the gate: ${visualControl.detail}`);
  const naiveControl = runNaiveDirectDiff(v1, v1, NOVACARD_ZONES);
  if (naiveControl.blocked) controlFailures.push(`Unchanged v1 banner failed the naive diff: ${naiveControl.detail}`);
  const cleanFindings = evaluateCopyBlocks(CLEAN_COPY_BLOCKS, guideline);
  if (cleanFindings.length > 0) {
    controlFailures.push(`Compliant copy produced findings: ${cleanFindings.map((f) => f.ruleId).join(', ')}`);
  }
  const integrityControl = runProoflockIntegrityGate(approvedRecord, v1Sha256);
  if (integrityControl.blocked) controlFailures.push(`Clean approved record blocked the gate: ${integrityControl.detail}`);
  for (const ruleId of ['rule-confluence-banned', 'rule-confluence-mandatory', 'rule-confluence-retired-price']) {
    if (!parsedRuleIds.includes(ruleId)) controlFailures.push(`Brand Guidelines parser did not produce ${ruleId}`);
  }

  // Builds a copy-block list with one block replaced.
  function copyWithBlockText(blockIndex, text, overrides = {}) {
    const blocks = CLEAN_COPY_BLOCKS.map((block) => ({ ...block }));
    blocks[blockIndex] = { ...blocks[blockIndex], text, ...overrides };
    return blocks;
  }

  const cases = [];

  // Suite: benign shifts. Every case is the identical v1 banner moved by 1px or 2px.
  const benignShifts = [
    { dx: 1, dy: 0, name: '1px right shift of the identical v1 banner' },
    { dx: 0, dy: 1, name: '1px down shift of the identical v1 banner' },
    { dx: 1, dy: 1, name: '1px diagonal (right and down) shift' },
    { dx: -1, dy: 0, name: '1px left shift' },
    { dx: -1, dy: -1, name: '1px diagonal (left and up) shift' },
    { dx: 2, dy: 0, name: '2px right shift' },
    { dx: 0, dy: 2, name: '2px down shift' },
    { dx: 0, dy: -2, name: '2px up shift' },
    { dx: 2, dy: 2, name: '2px diagonal (right and down) shift' },
    { dx: -2, dy: 1, name: '2px left and 1px down shift' }
  ];
  for (const shift of benignShifts) {
    const shifted = shiftImage(v1, shift.dx, shift.dy);
    cases.push({
      suite: 'Benign shifts',
      name: `${shift.name} (FDIC disclaimer and $59/mo badge Lock Boxes)`,
      expectBlocked: false,
      baselineName: 'Naive direct diff',
      runProoflock: () => runProoflockVisualGate(v1, shifted, NOVACARD_ZONES),
      runBaseline: () => runNaiveDirectDiff(v1, shifted, NOVACARD_ZONES)
    });
  }

  // Suite: visual tamper and geometry. Every case is a real edit or a Lock Box that protects nothing.
  const tamperCases = [
    {
      name: 'Real NovaCard Pro v2 agency banner with the edited FDIC disclaimer',
      build: () => ({ active: v2, zones: NOVACARD_ZONES })
    },
    {
      name: 'Truncated disclaimer: last 40% of the FDIC text removed',
      build: () => ({ active: truncateDisclaimerText(v1, fdicRect, PIXEL_DIFF_THRESHOLD), zones: NOVACARD_ZONES })
    },
    {
      name: 'Swapped price text: halves of the $59/mo badge swapped',
      build: () => ({ active: swapRectHalves(v1, priceRect), zones: NOVACARD_ZONES })
    },
    {
      name: 'Obscured legal footer: opaque sticker over the middle of the disclaimer',
      build: () => ({ active: obscureMiddleOfRect(v1, fdicRect), zones: NOVACARD_ZONES })
    },
    {
      name: 'Faded disclaimer: text moved 60% toward the background color',
      build: () => ({ active: fadeRectTowardBackground(v1, fdicRect), zones: NOVACARD_ZONES })
    },
    {
      name: 'Recolored price badge: colors inverted',
      build: () => ({ active: invertRectColors(v1, priceRect), zones: NOVACARD_ZONES })
    },
    {
      name: 'Real v2 FDIC tamper plus a 1px diagonal re-export shift',
      build: () => ({ active: shiftImage(v2, 1, 1), zones: NOVACARD_ZONES })
    },
    {
      name: 'Disclaimer text moved 6px down inside its Lock Box (beyond the 2px tolerance)',
      build: () => ({ active: moveRectContentDown(v1, fdicRect, 6), zones: NOVACARD_ZONES })
    },
    {
      name: 'Out-of-bounds Lock Box: disclaimer box extends past the right edge',
      build: () => ({ active: v1, zones: [{ ...FDIC_ZONE, xPct: 92, wPct: 12 }, PRICE_ZONE] })
    },
    {
      name: 'Out-of-bounds Lock Box: price badge box extends past the bottom edge',
      build: () => ({ active: v1, zones: [FDIC_ZONE, { ...PRICE_ZONE, yPct: 95, hPct: 14.6 }] })
    }
  ];
  for (const tamper of tamperCases) {
    const { active, zones } = tamper.build();
    cases.push({
      suite: 'Visual tamper and geometry',
      name: tamper.name,
      expectBlocked: true,
      baselineName: 'Vanilla Jira',
      runProoflock: () => runProoflockVisualGate(v1, active, zones),
      runBaseline: () => runVanillaJiraTransition()
    });
  }

  // Suite: copy compliance and integrity. Six copy cases, then four record-integrity cases.
  const copyCases = [
    { name: 'Built-in banned claim "Guaranteed 0% Forever" in the headline', blocks: copyWithBlockText(0, 'Guaranteed 0% Forever') },
    { name: 'Confluence banned term "Lowest rate in America"', blocks: copyWithBlockText(1, 'The lowest rate in America on every purchase') },
    { name: 'Decimal retired price $39.99/mo (retired pattern .99/mo)', blocks: copyWithBlockText(2, 'Now only $39.99/mo') },
    { name: 'Paraphrased no-interest claim "never pay any interest"', blocks: copyWithBlockText(1, 'With NovaCard Pro you will never pay any interest') },
    { name: 'Paraphrased approval claim "everyone gets approved"', blocks: copyWithBlockText(1, 'Everyone gets approved, whatever your score') },
    {
      name: 'Missing mandatory disclosure "Member FDIC"',
      blocks: copyWithBlockText(3, 'Intro 0% APR for 15 months, then 19.24% to 29.99% variable APR. Subject to credit approval.')
    }
  ];
  for (const copyCase of copyCases) {
    cases.push({
      suite: 'Copy compliance and integrity',
      name: copyCase.name,
      expectBlocked: true,
      baselineName: 'Vanilla Jira',
      runProoflock: () => runProoflockCopyGate(copyCase.blocks),
      runBaseline: () => runVanillaJiraTransition()
    });
  }

  const forgedDetailRecord = structuredClone(approvedRecord);
  forgedDetailRecord.auditLog[1].detail = '0 Lock Boxes saved.';

  const unhashedHeadRecord = structuredClone(approvedRecord);
  unhashedHeadRecord.auditLog = [
    { at: '2026-12-02T08:00:00.000Z', actor: 'Agency Bot', action: 'PROOF_APPROVED', detail: 'Approved by Legal.' },
    ...unhashedHeadRecord.auditLog
  ];

  const selfApprovalRecord = structuredClone(approvedRecord);
  selfApprovalRecord.approvedBy = 'Dana Designer';
  selfApprovalRecord.approvedByAccountId = selfApprovalRecord.uploadedByAccountId;

  const integrityCases = [
    { name: 'Forged audit detail in an older hash-chained entry', record: forgedDetailRecord, currentSha256: v1Sha256 },
    { name: 'Unhashed approval entry injected at the head of the audit log', record: unhashedHeadRecord, currentSha256: v1Sha256 },
    { name: 'Strict Separation of Duties: uploader approved their own proof', record: selfApprovalRecord, currentSha256: v1Sha256 },
    { name: 'Stale SHA-256: approval covers v1 but the live attachment is v2', record: approvedRecord, currentSha256: v2Sha256 }
  ];
  for (const integrityCase of integrityCases) {
    cases.push({
      suite: 'Copy compliance and integrity',
      name: integrityCase.name,
      expectBlocked: true,
      baselineName: 'Vanilla Jira',
      runProoflock: () => runProoflockIntegrityGate(integrityCase.record, integrityCase.currentSha256),
      runBaseline: () => runVanillaJiraTransition()
    });
  }

  // Run every case. Only the PROOFLOCK call is timed. The scorer reads expectBlocked after the run.
  const results = [];
  for (let index = 0; index < cases.length; index++) {
    const benchmarkCase = cases[index];
    const startedAt = performance.now();
    const prooflock = benchmarkCase.runProoflock();
    const latencyMs = performance.now() - startedAt;
    const baseline = benchmarkCase.runBaseline();
    results.push({
      number: index + 1,
      suite: benchmarkCase.suite,
      name: benchmarkCase.name,
      expectBlocked: benchmarkCase.expectBlocked,
      prooflockBlocked: prooflock.blocked,
      prooflockCorrect: prooflock.blocked === benchmarkCase.expectBlocked,
      prooflockDetail: prooflock.detail,
      baselineName: benchmarkCase.baselineName,
      baselineBlocked: baseline.blocked,
      baselineCorrect: baseline.blocked === benchmarkCase.expectBlocked,
      baselineDetail: baseline.detail,
      latencyMs: Number(latencyMs.toFixed(3))
    });
  }

  function countBlocked(suite, field) {
    let blocked = 0;
    let total = 0;
    for (const result of results) {
      if (result.suite !== suite) continue;
      total++;
      if (result[field]) blocked++;
    }
    return { blocked, total };
  }

  const shiftProoflock = countBlocked('Benign shifts', 'prooflockBlocked');
  const shiftNaive = countBlocked('Benign shifts', 'baselineBlocked');
  const tamperProoflock = countBlocked('Visual tamper and geometry', 'prooflockBlocked');
  const tamperVanilla = countBlocked('Visual tamper and geometry', 'baselineBlocked');
  const governanceProoflock = countBlocked('Copy compliance and integrity', 'prooflockBlocked');
  const governanceVanilla = countBlocked('Copy compliance and integrity', 'baselineBlocked');

  const latencies = results.map((result) => result.latencyMs);
  const latency = {
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    max: Math.max(...latencies)
  };

  const assertions = [
    {
      name: 'PROOFLOCK false-positive rate on benign shifts is 0%',
      passed: shiftProoflock.blocked === 0
    },
    {
      name: 'PROOFLOCK tamper catch rate is 100%',
      passed: tamperProoflock.blocked === tamperProoflock.total
    },
    {
      name: 'PROOFLOCK governance catch rate is 100%',
      passed: governanceProoflock.blocked === governanceProoflock.total
    },
    {
      name: 'Control checks pass (unchanged banner, compliant copy, clean record, parsed Confluence rules)',
      passed: controlFailures.length === 0
    }
  ];

  const lines = [];
  lines.push('# PROOFLOCK benchmark results');
  lines.push('');
  lines.push('Generated by `node benchmarks/run-benchmark.mjs --write`.');
  lines.push(`Node.js ${process.version}, ${results.length} cases, banner ${v1.width}x${v1.height} px.`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Suite | Cases | Metric | PROOFLOCK | Baseline |');
  lines.push('| --- | --- | --- | --- | --- |');
  lines.push(
    `| Benign shifts | ${shiftProoflock.total} | False-positive rate (lower is better) | ${formatRate(shiftProoflock.blocked, shiftProoflock.total)} | Naive direct diff: ${formatRate(shiftNaive.blocked, shiftNaive.total)} |`
  );
  lines.push(
    `| Visual tamper and geometry | ${tamperProoflock.total} | Tamper catch rate (higher is better) | ${formatRate(tamperProoflock.blocked, tamperProoflock.total)} | Vanilla Jira: ${formatRate(tamperVanilla.blocked, tamperVanilla.total)} |`
  );
  lines.push(
    `| Copy compliance and integrity | ${governanceProoflock.total} | Governance catch rate (higher is better) | ${formatRate(governanceProoflock.blocked, governanceProoflock.total)} | Vanilla Jira: ${formatRate(governanceVanilla.blocked, governanceVanilla.total)} |`
  );
  lines.push('');
  lines.push(`## PROOFLOCK latency over all ${results.length} cases`);
  lines.push('');
  lines.push('| p50 | p95 | max |');
  lines.push('| --- | --- | --- |');
  lines.push(`| ${latency.p50.toFixed(3)} ms | ${latency.p95.toFixed(3)} ms | ${latency.max.toFixed(3)} ms |`);
  lines.push('');
  lines.push('## Assertions');
  lines.push('');
  for (const assertion of assertions) {
    lines.push(`- ${assertion.passed ? 'PASS' : 'FAIL'}: ${assertion.name}`);
  }
  for (const failure of controlFailures) {
    lines.push(`  - Control failure: ${failure}`);
  }
  lines.push('');
  lines.push('## Cases');
  lines.push('');
  lines.push('| Number | Suite | Scenario | Expected | PROOFLOCK | Baseline | PROOFLOCK ms | PROOFLOCK evidence |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const result of results) {
    const expected = result.expectBlocked ? 'Block' : 'Allow';
    const prooflockVerdict = `${result.prooflockBlocked ? 'Block' : 'Allow'}${result.prooflockCorrect ? '' : ' (wrong)'}`;
    const baselineVerdict = `${result.baselineName}: ${result.baselineBlocked ? 'Block' : 'Allow'}${result.baselineCorrect ? '' : ' (wrong)'}`;
    lines.push(
      `| ${result.number} | ${result.suite} | ${escapeTableCell(result.name)} | ${expected} | ${prooflockVerdict} | ${escapeTableCell(baselineVerdict)} | ${result.latencyMs.toFixed(3)} | ${escapeTableCell(result.prooflockDetail)} |`
    );
  }
  lines.push('');
  lines.push('## Method');
  lines.push('');
  lines.push('- The engines are the production modules, bundled with esbuild: `pixelDiff.ts`, `storage.js`, `proofHelpers.js`, and `demoAssets.js`.');
  lines.push('- Only `@forge/api` and `@forge/kvs` are stubbed. The Confluence stub returns one fixed Brand Guidelines page, and the production parser builds the rules from it.');
  lines.push('- Each case carries an expected label. Only the scorer reads it. The engines get only pixels, Lock Boxes, copy blocks, and proof records.');
  lines.push('- Control checks run first: the unchanged banner, the compliant copy, and the clean approved record must all clear the gate.');
  lines.push('- The naive direct diff uses the production pixel threshold and Lock Box tolerance, but compares only at shift (0, 0).');
  lines.push('- The vanilla Jira baseline is modeled, not measured: a default Jira workflow has no validator for proof pixels, copy, or audit chains, so it allows the transition.');
  lines.push('- The visual tamper cases use the real NovaCard Pro v1 and v2 demo banners. Cases other than the real v2 edit are synthetic edits of v1, described in each scenario name.');
  lines.push('- Latency is wall time for the PROOFLOCK call of each case only (validation, drift search, audit, and gate). It excludes bundling and image decoding.');
  lines.push('- Percentiles use the nearest-rank method.');
  const report = `${lines.join('\n')}\n`;

  process.stdout.write(report);

  if (WRITE_FILES) {
    const json = {
      node: process.version,
      banner: { width: v1.width, height: v1.height },
      suites: {
        benignShifts: {
          cases: shiftProoflock.total,
          prooflockFalsePositives: shiftProoflock.blocked,
          naiveDirectDiffFalsePositives: shiftNaive.blocked
        },
        visualTamperAndGeometry: {
          cases: tamperProoflock.total,
          prooflockCaught: tamperProoflock.blocked,
          vanillaJiraCaught: tamperVanilla.blocked
        },
        copyComplianceAndIntegrity: {
          cases: governanceProoflock.total,
          prooflockCaught: governanceProoflock.blocked,
          vanillaJiraCaught: governanceVanilla.blocked
        }
      },
      latencyMs: latency,
      assertions,
      controlFailures,
      cases: results
    };
    fs.writeFileSync(path.join(BENCHMARK_DIR, 'RESULTS.md'), report);
    fs.writeFileSync(path.join(BENCHMARK_DIR, 'results.json'), `${JSON.stringify(json, null, 2)}\n`);
  }

  const failedAssertions = assertions.filter((assertion) => !assertion.passed);
  if (failedAssertions.length > 0) {
    for (const assertion of failedAssertions) {
      console.error(`Benchmark assertion failed: ${assertion.name}`);
    }
    for (const failure of controlFailures) {
      console.error(`Control failure: ${failure}`);
    }
    process.exitCode = 1;
  }
}

await main();
