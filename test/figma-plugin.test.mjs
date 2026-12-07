// Integration tests for the Figma plugin bridge (figma-plugin/).
// The REAL figma-plugin/code.js runs inside a Node `vm` sandbox with a mocked Figma Plugin API,
// and its export is fed through the REAL ingest validators in src/proofHelpers.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DEMO_BANNERS } from '../src/demoAssets.js';
import { validateIngestPayload, findUndersizedDisclaimers } from '../src/proofHelpers.js';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../figma-plugin');
const codeJs = fs.readFileSync(path.join(pluginDir, 'code.js'), 'utf8');
const uiHtml = fs.readFileSync(path.join(pluginDir, 'ui.html'), 'utf8');

// A real 960x540 PNG stands in for what Figma's exportAsync would return.
const PNG_BYTES = new Uint8Array(Buffer.from(DEMO_BANNERS['novacard_banner_v1.png'], 'base64'));

// The frame sits at absolute canvas position (100, 200), like a frame that is not at the origin.
const FRAME = { x: 100, y: 200, width: 960, height: 540 };

// Objects created inside the vm sandbox have another realm's prototypes; strip them before deepEqual.
const plain = (v) => JSON.parse(JSON.stringify(v));

function textNode(name, characters, fontSize, box, extra = {}) {
  return { type: 'TEXT', name, characters, fontSize, absoluteBoundingBox: box, visible: true, ...extra };
}

// Builds a realistic marketing frame. Boxes are picked so the expected center % values are exact.
function buildFrame() {
  const exportCalls = [];
  const frame = {
    type: 'FRAME',
    name: 'NovaCard Pro / Hero Banner (v2)',
    visible: true,
    width: FRAME.width,
    height: FRAME.height,
    absoluteBoundingBox: { ...FRAME },
    children: [
      // center (388, 270) -> (30.0%, 13.0%)
      textNode('Headline', 'NovaCard Pro', 48, { x: 148, y: 240, width: 480, height: 60 }),
      // center (436, 328) -> (35.0%, 23.7%)
      textNode('Claim', 'Guaranteed 0% Forever', 32, { x: 196, y: 308, width: 480, height: 40 }),
      // center (868, 250) -> (80.0%, 9.3%)
      textNode('Price Badge', '$59/mo', 24, { x: 820, y: 230, width: 96, height: 40 }),
      // center (340, 706) -> (25.0%, 93.7%)
      textNode('FDIC Disclaimer', '*Subject to credit approval. Member FDIC.', 8.5, { x: 148, y: 700, width: 384, height: 12 }),
      // Hidden layer: must never reach Jira.
      textNode('Draft Claim', 'Hidden draft: Lifetime 0% APR', 9, { x: 148, y: 650, width: 300, height: 12 }, { visible: false }),
      // Hidden group: its (visible) child must be skipped too.
      {
        type: 'GROUP',
        name: 'Old CTA',
        visible: false,
        absoluteBoundingBox: { x: 580, y: 560, width: 200, height: 24 },
        children: [textNode('Old CTA Label', 'Apply today, no credit check', 14, { x: 580, y: 560, width: 200, height: 24 })]
      },
      // Visible nested group: proves the walk is recursive. center (680, 612) -> (60.4%, 76.3%)
      {
        type: 'GROUP',
        name: 'CTA',
        visible: true,
        absoluteBoundingBox: { x: 560, y: 590, width: 240, height: 44 },
        children: [
          { type: 'RECTANGLE', name: 'CTA Background', visible: true, absoluteBoundingBox: { x: 560, y: 590, width: 240, height: 44 } },
          textNode('CTA Label', 'Apply in 60 seconds', 16, { x: 580, y: 600, width: 200, height: 24 }),
          // Whitespace-only text is not real copy and must be dropped.
          textNode('Spacer', '   ', 16, { x: 580, y: 600, width: 10, height: 10 })
        ]
      }
    ],
    async exportAsync(settings) {
      exportCalls.push(settings);
      return PNG_BYTES;
    }
  };
  return { frame, exportCalls };
}

// Runs the real code.js in a fresh sandbox. Returns handles to drive it like Figma would.
async function loadPlugin({ selection = [], savedConfig } = {}) {
  const posted = [];
  const storage = new Map(savedConfig ? [['prooflock_ingest_config_v1', savedConfig]] : []);
  const handlers = {};
  const figma = {
    currentPage: { selection },
    showUI(html, opts) { figma._showUI = { html, opts }; },
    ui: { postMessage: (msg) => posted.push(msg), onmessage: null },
    on(event, fn) { handlers[event] = fn; },
    notify(message, opts) { figma._notified = { message, opts }; },
    clientStorage: {
      getAsync: async (key) => storage.get(key),
      setAsync: async (key, value) => { storage.set(key, value); }
    }
  };
  vm.runInNewContext(codeJs, { figma, __html__: '<html>ui</html>' }, { filename: 'figma-plugin/code.js' });
  // init() awaits clientStorage; let its microtasks settle.
  await new Promise((resolve) => setImmediate(resolve));
  return {
    figma,
    posted,
    storage,
    handlers,
    send: (msg) => figma.ui.onmessage(msg)
  };
}

// Pulls the real uint8ToBase64 helper out of ui.html, so the payload is encoded exactly as the UI does.
function loadUiBase64Encoder() {
  const src = uiHtml.match(/function uint8ToBase64\(bytes\) \{[\s\S]*?\n {4}\}/);
  assert.ok(src, 'ui.html must define uint8ToBase64');
  const sandbox = { btoa: (s) => Buffer.from(s, 'binary').toString('base64'), Uint8Array };
  vm.runInNewContext(`${src[0]}; this.uint8ToBase64 = uint8ToBase64;`, sandbox);
  return sandbox.uint8ToBase64;
}

// Same object shape that postProofToForge() in ui.html sends to the Forge webtrigger.
function buildUiPayload(exportMsg, { issueKey, token }) {
  return {
    issueKey,
    token,
    filename: exportMsg.filename,
    mimeType: 'image/png',
    base64Data: loadUiBase64Encoder()(exportMsg.bytes),
    source: 'Figma Plugin',
    copyBlocks: exportMsg.copyBlocks || []
  };
}

test('code.js boots: opens the UI, loads saved config, and reports the current selection', async () => {
  const { frame } = buildFrame();
  const saved = { url: 'https://abc.hello.atlassian-dev.net/x1/xyz', issueKey: 'MKT-7', token: 'a'.repeat(48) };
  const plugin = await loadPlugin({ selection: [frame], savedConfig: saved });

  assert.equal(plugin.figma._showUI.html, '<html>ui</html>');
  assert.equal(plugin.figma._showUI.opts.width, 380);
  assert.equal(typeof plugin.figma.ui.onmessage, 'function');
  assert.equal(typeof plugin.handlers.selectionchange, 'function');

  const config = plugin.posted.find((m) => m.type === 'config-loaded');
  assert.deepEqual(plain(config.config), saved);
  const sel = plugin.posted.find((m) => m.type === 'selection-changed');
  assert.deepEqual(plain(sel.selection), { name: frame.name, type: 'FRAME', width: 960, height: 540 });
});

test('export-selection: exports PNG bytes, exact (xPct, yPct) + fontSize 8.5, skips hidden layers, walks nested groups', async () => {
  const { frame, exportCalls } = buildFrame();
  // A loose text layer is selected first; the FRAME must still be preferred for export.
  const plugin = await loadPlugin({ selection: [frame.children[0], frame] });
  plugin.posted.length = 0;

  await plugin.send({ type: 'export-selection' });

  assert.equal(plugin.posted.length, 1);
  const msg = plugin.posted[0];
  assert.equal(msg.type, 'export-ready', `unexpected message: ${JSON.stringify(msg)}`);
  assert.deepEqual(plain(exportCalls), [{ format: 'PNG', constraint: { type: 'SCALE', value: 1 } }], '960px frame exports at 1x');
  assert.equal(msg.bytes, PNG_BYTES, 'PNG bytes are passed through untouched');
  assert.equal(Buffer.from(msg.bytes.subarray(1, 4)).toString('latin1'), 'PNG');
  assert.equal(msg.filename, 'novacard_pro_hero_banner_v2.png');
  assert.equal(msg.width, 960);
  assert.equal(msg.height, 540);

  // vm objects come from another realm, so compare via JSON.
  const blocks = plain(msg.copyBlocks);
  console.log('Figma copyBlocks:', JSON.stringify(blocks));
  assert.deepEqual(blocks, [
    { text: 'NovaCard Pro', fontSize: 48, xPct: 30, yPct: 13 },
    { text: 'Guaranteed 0% Forever', fontSize: 32, xPct: 35, yPct: 23.7 },
    { text: '$59/mo', fontSize: 24, xPct: 80, yPct: 9.3 },
    { text: '*Subject to credit approval. Member FDIC.', fontSize: 8.5, xPct: 25, yPct: 93.7 },
    { text: 'Apply in 60 seconds', fontSize: 16, xPct: 60.4, yPct: 76.3 }
  ]);
  const allText = blocks.map((b) => b.text).join(' | ');
  assert.ok(!allText.includes('Hidden draft'), 'hidden TEXT node must be skipped');
  assert.ok(!allText.includes('no credit check'), 'children of a hidden GROUP must be skipped');
});

test('export-selection: frames wider than 960px are downscaled with a WIDTH constraint', async () => {
  const { frame, exportCalls } = buildFrame();
  frame.width = 1920;
  frame.height = 1080;
  frame.absoluteBoundingBox = { x: 0, y: 0, width: 1920, height: 1080 };
  const plugin = await loadPlugin({ selection: [frame] });
  await plugin.send({ type: 'export-selection' });
  assert.deepEqual(plain(exportCalls), [{ format: 'PNG', constraint: { type: 'WIDTH', value: 960 } }]);
  assert.equal(plugin.posted.at(-1).width, 1920);
});

test('export-selection with an empty selection posts a clean export-error instead of throwing', async () => {
  const plugin = await loadPlugin({ selection: [] });
  assert.equal(plugin.posted.find((m) => m.type === 'selection-changed').selection, null);
  plugin.posted.length = 0;

  await assert.doesNotReject(() => plugin.send({ type: 'export-selection' }));
  assert.equal(plugin.posted.length, 1);
  assert.equal(plugin.posted[0].type, 'export-error');
  assert.equal(plugin.posted[0].error, 'Select a Frame, Component, or Group on the Figma canvas first.');
});

test('export-selection reports exportAsync failures as export-error', async () => {
  const { frame } = buildFrame();
  frame.exportAsync = async () => { throw new Error('Node is too large to export'); };
  const plugin = await loadPlugin({ selection: [frame] });
  plugin.posted.length = 0;
  await plugin.send({ type: 'export-selection' });
  assert.deepEqual(plain(plugin.posted[0]), { type: 'export-error', error: 'Node is too large to export' });
});

test('save-config trims and upper-cases values; junk messages are ignored', async () => {
  const plugin = await loadPlugin({ selection: [] });
  await plugin.send({ type: 'save-config', config: { url: '  https://x.atlassian-dev.net/x1/a ', issueKey: ' mkt-12 ', token: ' t0k ' } });
  assert.deepEqual(plain(plugin.storage.get('prooflock_ingest_config_v1')), { url: 'https://x.atlassian-dev.net/x1/a', issueKey: 'MKT-12', token: 't0k' });
  const before = plugin.posted.length;
  await plugin.send(null);
  await plugin.send('export-selection');
  assert.equal(plugin.posted.length, before);
});

test('ui.html payload built from the real export passes validateIngestPayload and triggers findUndersizedDisclaimers (8.5px < 11px)', async () => {
  // Guard: the payload keys used here must match what ui.html really sends.
  for (const key of ['issueKey,', 'token,', 'filename: exportMsg.filename', "mimeType: 'image/png'", 'base64Data,', "source: 'Figma Plugin'", 'copyBlocks: exportMsg.copyBlocks || []']) {
    assert.ok(uiHtml.includes(key), `ui.html payload no longer contains "${key}"`);
  }

  const { frame } = buildFrame();
  const plugin = await loadPlugin({ selection: [frame] });
  await plugin.send({ type: 'export-selection' });
  const exportMsg = plugin.posted.find((m) => m.type === 'export-ready');

  const payload = buildUiPayload(exportMsg, { issueKey: 'MKT-7', token: 'f'.repeat(48) });
  // ui.html sends the JSON as a text/plain string body.
  const result = validateIngestPayload(JSON.stringify(payload), undefined);
  assert.equal(result.ok, true, `validateIngestPayload rejected the Figma payload: ${result.error}`);
  assert.equal(result.value.issueKey, 'MKT-7');
  assert.equal(result.value.mimeType, 'image/png');
  assert.equal(result.value.source, 'Figma Plugin');
  assert.equal(result.value.filename, 'novacard_pro_hero_banner_v2.png');
  assert.equal(result.value.sizeBytes, PNG_BYTES.length);
  assert.ok(result.value.buffer.equals(Buffer.from(PNG_BYTES)), 'decoded attachment must be byte-identical to the export');
  assert.equal(result.value.copyBlocks.length, 5);

  const findings = findUndersizedDisclaimers(result.value.copyBlocks);
  console.log('Undersized disclaimer findings:', JSON.stringify(findings.map(({ matchedText, xPct, yPct }) => ({ matchedText, xPct, yPct }))));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, 'rule-min-disclaimer-font-size');
  assert.equal(findings[0].severity, 'blocker');
  assert.equal(findings[0].fullBlockText, '*Subject to credit approval. Member FDIC.');
  assert.match(findings[0].matchedText, /8\.5px/);
  assert.equal(findings[0].xPct, 25);
  assert.equal(findings[0].yPct, 93.7);
});

test('figma-plugin/manifest.json only allows Forge webtrigger hosts (https://*.atlassian-dev.net), never "*"', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.main, 'code.js');
  assert.equal(manifest.ui, 'ui.html');
  const domains = manifest.networkAccess?.allowedDomains;
  assert.ok(Array.isArray(domains) && domains.length > 0, 'networkAccess.allowedDomains must be a non-empty array');
  assert.ok(domains.includes('https://*.atlassian-dev.net'));
  assert.ok(!domains.includes('*'), 'allowedDomains must not contain the "*" wildcard');
  for (const d of domains) assert.match(d, /^https:\/\//, `allowedDomains entry must be https: ${d}`);

  // Figma-style pattern match: "*" in a host stands for one or more subdomain labels.
  const allows = (url) => {
    const { protocol, hostname } = new URL(url);
    return domains.some((d) => {
      const p = new URL(d.replace('*.', 'wildcard.'));
      if (p.protocol !== protocol) return false;
      if (!d.includes('*.')) return p.hostname === hostname;
      return hostname.endsWith(`.${p.hostname.slice('wildcard.'.length)}`);
    });
  };
  assert.equal(allows('https://1a2b3c.hello.atlassian-dev.net/x1/AbCdEf'), true, 'a real Forge webtrigger URL must be allowed');
  assert.equal(allows('http://1a2b3c.hello.atlassian-dev.net/x1/AbCdEf'), false, 'plain http must be refused');
  assert.equal(allows('https://evil.example.com/x1/AbCdEf'), false);
  assert.equal(allows('https://atlassian-dev.net.evil.com/x1'), false);
});
