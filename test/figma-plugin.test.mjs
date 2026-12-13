// Integration tests for the Figma plugin bridge (figma-plugin/).
// The REAL figma-plugin/code.js and figma-plugin/ui.html script run inside Node `vm` sandboxes
// with mocked Figma / DOM / fetch APIs, and payloads are validated by src/proofHelpers.js.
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
const TRIGGER_URL = 'https://1a2b3c.hello.atlassian-dev.net/x1/AbCdEf';
const FIGMA_MIXED = Symbol('figma.mixed');

// The frame sits at absolute canvas position (100, 200), like a frame that is not at the origin.
const FRAME = { x: 100, y: 200, width: 960, height: 540 };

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
async function loadPlugin({ selection = [], savedConfig, storageOverride } = {}) {
  const posted = [];
  const warnings = [];
  const storage = new Map(savedConfig ? [['prooflock_ingest_config_v1', savedConfig]] : []);
  const handlers = {};
  const figma = {
    mixed: FIGMA_MIXED,
    currentPage: { selection },
    showUI(html, opts) { figma._showUI = { html, opts }; },
    ui: { postMessage: (msg) => posted.push(msg), onmessage: null },
    on(event, fn) { handlers[event] = fn; },
    notify(message, opts) { figma._notified = { message, opts }; },
    clientStorage: storageOverride || {
      getAsync: async (key) => storage.get(key),
      setAsync: async (key, value) => { storage.set(key, value); }
    }
  };
  const sandboxConsole = { warn: (...args) => warnings.push(args) };
  vm.runInNewContext(codeJs, { figma, console: sandboxConsole, __html__: '<html>ui</html>' }, { filename: 'figma-plugin/code.js' });
  // init() awaits clientStorage; let its microtasks settle.
  await new Promise((resolve) => setImmediate(resolve));
  return {
    figma,
    posted,
    warnings,
    storage,
    handlers,
    send: (msg) => figma.ui.onmessage(msg)
  };
}

// Runs the real <script> block from figma-plugin/ui.html inside a vm sandbox with mocked DOM + fetch.
function loadUi({ fetchImpl, btoaImpl } = {}) {
  const match = uiHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'ui.html must contain an inline <script> block');
  const scriptSrc = match[1];

  const els = {};
  const getElementById = (id) => {
    if (!els[id]) {
      const listeners = {};
      els[id] = {
        id,
        type: id === 'ingestToken' ? 'password' : 'text',
        value: '',
        textContent: '',
        className: '',
        disabled: false,
        listeners,
        addEventListener(ev, fn) {
          if (!listeners[ev]) listeners[ev] = [];
          listeners[ev].push(fn);
        },
        dispatch(ev) {
          for (const fn of listeners[ev] || []) fn();
        }
      };
    }
    return els[id];
  };

  const parentMessages = [];
  const windowObj = { onmessage: null };
  const sandbox = {
    document: { getElementById },
    parent: { postMessage: (msg, origin) => parentMessages.push({ msg, origin }) },
    window: windowObj,
    fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
    btoa: btoaImpl || ((s) => Buffer.from(s, 'binary').toString('base64')),
    Uint8Array,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    console
  };

  vm.runInNewContext(scriptSrc, sandbox, { filename: 'figma-plugin/ui.html' });

  async function receivePluginMessage(pluginMessage) {
    assert.equal(typeof windowObj.onmessage, 'function', 'ui.html must register window.onmessage');
    windowObj.onmessage({ data: { pluginMessage } });
    // Flush async promise chain inside postProofToForge.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return { els, parentMessages, receivePluginMessage };
}

test('code.js boots: opens the UI, loads saved config, and reports the current selection', async () => {
  const { frame } = buildFrame();
  const saved = { url: TRIGGER_URL, issueKey: 'MKT-7', token: 'a'.repeat(48) };
  const plugin = await loadPlugin({ selection: [frame], savedConfig: saved });

  assert.equal(plugin.figma._showUI.html, '<html>ui</html>');
  assert.equal(plugin.figma._showUI.opts.width, 380);
  assert.equal(typeof plugin.figma.ui.onmessage, 'function');
  assert.equal(typeof plugin.handlers.selectionchange, 'function');

  const config = plugin.posted.find((m) => m.type === 'config-loaded');
  assert.deepEqual(JSON.parse(JSON.stringify(config.config)), saved);
  const sel = plugin.posted.find((m) => m.type === 'selection-changed');
  assert.deepEqual(JSON.parse(JSON.stringify(sel.selection)), { name: frame.name, type: 'FRAME', width: 960, height: 540 });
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
  assert.deepEqual(JSON.parse(JSON.stringify(exportCalls)), [{ format: 'PNG', constraint: { type: 'SCALE', value: 1 } }], '960px frame exports at 1x');
  assert.equal(msg.bytes, PNG_BYTES, 'PNG bytes are passed through untouched');
  assert.equal(Buffer.from(msg.bytes.subarray(1, 4)).toString('latin1'), 'PNG');
  assert.equal(msg.filename, 'novacard_pro_hero_banner_v2.png');
  assert.equal('width' in msg, false, 'unused width field should not be posted in export-ready');
  assert.equal('height' in msg, false, 'unused height field should not be posted in export-ready');

  const blocks = JSON.parse(JSON.stringify(msg.copyBlocks));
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

test('export-selection: wide frames use WIDTH constraint, tall frames use HEIGHT constraint, prior extension stripped', async () => {
  const { frame: wideFrame, exportCalls: wideCalls } = buildFrame();
  wideFrame.name = 'Hero Banner.jpg';
  wideFrame.width = 1920;
  wideFrame.height = 1080;
  wideFrame.absoluteBoundingBox = { x: 0, y: 0, width: 1920, height: 1080 };
  const widePlugin = await loadPlugin({ selection: [wideFrame] });
  await widePlugin.send({ type: 'export-selection' });
  assert.deepEqual(JSON.parse(JSON.stringify(wideCalls)), [{ format: 'PNG', constraint: { type: 'WIDTH', value: 960 } }]);
  assert.equal(widePlugin.posted.at(-1).filename, 'hero_banner.png');

  const { frame: tallFrame, exportCalls: tallCalls } = buildFrame();
  tallFrame.name = '.hidden';
  tallFrame.width = 400;
  tallFrame.height = 1920;
  tallFrame.absoluteBoundingBox = { x: 0, y: 0, width: 400, height: 1920 };
  const tallPlugin = await loadPlugin({ selection: [tallFrame] });
  await tallPlugin.send({ type: 'export-selection' });
  assert.deepEqual(JSON.parse(JSON.stringify(tallCalls)), [{ format: 'PNG', constraint: { type: 'HEIGHT', value: 960 } }]);
  assert.equal(tallPlugin.posted.at(-1).filename, 'hidden.png', 'leading dot must be stripped');

  const { frame: dotFrame } = buildFrame();
  dotFrame.name = 'banner.';
  const dotPlugin = await loadPlugin({ selection: [dotFrame] });
  await dotPlugin.send({ type: 'export-selection' });
  assert.equal(dotPlugin.posted.at(-1).filename, 'banner.png', 'trailing dot must be stripped');
});

test('export-selection: resolves figma.mixed fontSize using minimum positive styled text segment', async () => {
  const { frame } = buildFrame();
  frame.children = [
    textNode(
      'Mixed Disclaimer',
      'Promo terms *Subject to approval',
      FIGMA_MIXED,
      { x: 148, y: 700, width: 384, height: 12 },
      {
        getStyledTextSegments(fields) {
          assert.deepEqual(Array.from(fields), ['fontSize']);
          return [{ fontSize: 14 }, { fontSize: 0 }, { fontSize: 8.5 }, { fontSize: 12 }];
        }
      }
    )
  ];
  const plugin = await loadPlugin({ selection: [frame] });
  plugin.posted.length = 0;
  await plugin.send({ type: 'export-selection' });
  const blocks = JSON.parse(JSON.stringify(plugin.posted[0].copyBlocks));
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].fontSize, 8.5);
});

test('export-selection: rejects hidden root selection, empty PNG, and >3 MB PNG with export-error', async () => {
  const { frame: hiddenFrame } = buildFrame();
  hiddenFrame.visible = false;
  const pHidden = await loadPlugin({ selection: [hiddenFrame] });
  pHidden.posted.length = 0;
  await pHidden.send({ type: 'export-selection' });
  assert.equal(pHidden.posted[0].type, 'export-error');
  assert.match(pHidden.posted[0].error, /hidden/i);

  const { frame: emptyFrame } = buildFrame();
  emptyFrame.exportAsync = async () => new Uint8Array(0);
  const pEmpty = await loadPlugin({ selection: [emptyFrame] });
  pEmpty.posted.length = 0;
  await pEmpty.send({ type: 'export-selection' });
  assert.equal(pEmpty.posted[0].type, 'export-error');
  assert.match(pEmpty.posted[0].error, /empty PNG/i);

  const { frame: bigFrame } = buildFrame();
  bigFrame.exportAsync = async () => new Uint8Array(3 * 1024 * 1024 + 1);
  const pBig = await loadPlugin({ selection: [bigFrame] });
  pBig.posted.length = 0;
  await pBig.send({ type: 'export-selection' });
  assert.equal(pBig.posted[0].type, 'export-error');
  assert.match(pBig.posted[0].error, /3 MB/);
});

test('export-selection with an empty selection or exportAsync throw posts a clean export-error', async () => {
  const plugin = await loadPlugin({ selection: [] });
  assert.equal(plugin.posted.find((m) => m.type === 'selection-changed').selection, null);
  plugin.posted.length = 0;

  await assert.doesNotReject(() => plugin.send({ type: 'export-selection' }));
  assert.equal(plugin.posted.length, 1);
  assert.equal(plugin.posted[0].type, 'export-error');
  assert.equal(plugin.posted[0].error, 'Select a Frame, Component, or Group on the Figma canvas first.');

  const { frame } = buildFrame();
  frame.exportAsync = async () => { throw new Error('Node is too large to export'); };
  const pErr = await loadPlugin({ selection: [frame] });
  pErr.posted.length = 0;
  await pErr.send({ type: 'export-selection' });
  assert.deepEqual(JSON.parse(JSON.stringify(pErr.posted[0])), { type: 'export-error', error: 'Node is too large to export' });
});

test('save-config trims and upper-cases values; clientStorage failures warn; junk messages are ignored', async () => {
  const plugin = await loadPlugin({ selection: [] });
  await plugin.send({ type: 'save-config', config: { url: `  ${TRIGGER_URL} `, issueKey: ' mkt-12 ', token: ' t0k ' } });
  assert.deepEqual(JSON.parse(JSON.stringify(plugin.storage.get('prooflock_ingest_config_v1'))), { url: TRIGGER_URL, issueKey: 'MKT-12', token: 't0k' });
  const before = plugin.posted.length;
  await plugin.send(null);
  await plugin.send('export-selection');
  assert.equal(plugin.posted.length, before);

  const failing = await loadPlugin({
    selection: [],
    storageOverride: {
      getAsync: async () => { throw new Error('storage read blocked'); },
      setAsync: async () => { throw new Error('storage write blocked'); }
    }
  });
  await failing.send({ type: 'save-config', config: { url: TRIGGER_URL, issueKey: 'MKT-1', token: 't' } });
  assert.equal(failing.warnings.length, 2, 'clientStorage read and write errors must be logged with console.warn');
});

test('ui.html runtime: rejects http://, non-Atlassian hosts, userinfo, and non-default ports', () => {
  const ui = loadUi();
  ui.els.issueKey.value = 'MKT-7';
  ui.els.ingestToken.value = 'f'.repeat(48);

  const badUrls = [
    '',
    'not a url',
    'http://1a2b3c.hello.atlassian-dev.net/x1/AbCdEf',
    'https://evil.example.com/x1/AbCdEf',
    'https://atlassian-dev.net.evil.com/x1/AbCdEf',
    'https://user:pass@1a2b3c.hello.atlassian-dev.net/x1/AbCdEf',
    'https://1a2b3c.hello.atlassian-dev.net:8443/x1/AbCdEf'
  ];

  for (const url of badUrls) {
    ui.parentMessages.length = 0;
    ui.els.webhookUrl.value = url;
    ui.els.sendBtn.dispatch('click');
    assert.equal(ui.els.gateBadge.textContent, 'ERROR', `expected ERROR for ${url}`);
    assert.equal(ui.els.sendBtn.disabled, false, `button must stay enabled for ${url}`);
    assert.equal(ui.parentMessages.length, 0, `must not trigger export for ${url}`);
  }
});

test('ui.html runtime: happy path snapshots credentials at click time, validates payload, and renders violation/blocker counts', async () => {
  const { frame } = buildFrame();
  const plugin = await loadPlugin({ selection: [frame] });
  await plugin.send({ type: 'export-selection' });
  const exportMsg = plugin.posted.find((m) => m.type === 'export-ready');

  const fetchCalls = [];
  const ui = loadUi({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          issueKey: 'MKT-7',
          attachmentId: '4042',
          copyBlockCount: 5,
          gate: { allowed: false, violationCount: 2, blockerPinCount: 1, summary: 'Blocked: 2 Lock Box violation(s).' }
        })
      };
    }
  });

  ui.els.webhookUrl.value = TRIGGER_URL;
  ui.els.issueKey.value = 'mkt-7';
  ui.els.ingestToken.value = 'f'.repeat(48);
  ui.els.sendBtn.dispatch('click');

  // Mutate DOM inputs while export is in flight; postProofToForge must still use snapshotted credentials.
  ui.els.webhookUrl.value = 'https://evil.example.com/hijack';
  ui.els.issueKey.value = 'EVIL-999';
  ui.els.ingestToken.value = 'wrong-token';

  await ui.receivePluginMessage(exportMsg);

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, TRIGGER_URL);
  assert.ok(fetchCalls[0].init.signal, 'fetch must include an AbortController signal');

  const result = validateIngestPayload(fetchCalls[0].init.body, undefined);
  assert.equal(result.ok, true, `validateIngestPayload rejected the Figma payload: ${result.error}`);
  assert.equal(result.value.issueKey, 'MKT-7');
  assert.equal(result.value.mimeType, 'image/png');
  assert.equal(result.value.source, 'Figma Plugin');
  assert.equal(result.value.filename, 'novacard_pro_hero_banner_v2.png');
  assert.equal(result.value.sizeBytes, PNG_BYTES.length);
  assert.ok(result.value.buffer.equals(Buffer.from(PNG_BYTES)));
  assert.equal(result.value.copyBlocks.length, 5);

  const findings = findUndersizedDisclaimers(result.value.copyBlocks);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, 'rule-min-disclaimer-font-size');
  assert.equal(findings[0].severity, 'blocker');
  assert.match(findings[0].matchedText, /8\.5px/);

  assert.equal(ui.els.statusBox.className, 'status-box visible blocked');
  assert.equal(ui.els.gateBadge.textContent, 'BLOCKED');
  assert.match(ui.els.statusMeta.textContent, /2 drift violation\(s\)/);
  assert.match(ui.els.statusMeta.textContent, /1 blocker pin\(s\)/);
  assert.equal(ui.els.sendBtn.disabled, false);
});

test('ui.html runtime: recovers busy state when uint8ToBase64 throws or bytes are empty', async () => {
  const uiThrow = loadUi({
    btoaImpl: () => { throw new Error('btoa failed'); }
  });
  uiThrow.els.webhookUrl.value = TRIGGER_URL;
  uiThrow.els.issueKey.value = 'MKT-7';
  uiThrow.els.ingestToken.value = 'tok';
  uiThrow.els.sendBtn.dispatch('click');
  assert.equal(uiThrow.els.sendBtn.disabled, true);

  await uiThrow.receivePluginMessage({ type: 'export-ready', filename: 'a.png', bytes: PNG_BYTES, copyBlocks: [] });
  assert.equal(uiThrow.els.sendBtn.disabled, false, 'busy state must reset when uint8ToBase64 throws');
  assert.equal(uiThrow.els.gateBadge.textContent, 'ERROR');
  assert.equal(uiThrow.els.statusDetail.textContent, 'btoa failed');

  const uiEmpty = loadUi();
  uiEmpty.els.webhookUrl.value = TRIGGER_URL;
  uiEmpty.els.issueKey.value = 'MKT-7';
  uiEmpty.els.ingestToken.value = 'tok';
  uiEmpty.els.sendBtn.dispatch('click');
  await uiEmpty.receivePluginMessage({ type: 'export-ready', filename: 'a.png', bytes: new Uint8Array(0), copyBlocks: [] });
  assert.equal(uiEmpty.els.sendBtn.disabled, false);
  assert.equal(uiEmpty.els.gateBadge.textContent, 'ERROR');
  assert.match(uiEmpty.els.statusDetail.textContent, /empty/i);
});

test('ui.html runtime: handles fetch timeout, network error, JSON null response, and Clear credentials', async () => {
  // Timeout (AbortError)
  const uiTimeout = loadUi({
    fetchImpl: async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
  });
  uiTimeout.els.webhookUrl.value = TRIGGER_URL;
  uiTimeout.els.issueKey.value = 'MKT-7';
  uiTimeout.els.ingestToken.value = 'tok';
  uiTimeout.els.sendBtn.dispatch('click');
  await uiTimeout.receivePluginMessage({ type: 'export-ready', filename: 'a.png', bytes: PNG_BYTES, copyBlocks: [] });
  assert.equal(uiTimeout.els.gateBadge.textContent, 'ERROR');
  assert.match(uiTimeout.els.statusDetail.textContent, /timed out/i);
  assert.equal(uiTimeout.els.sendBtn.disabled, false);

  // JSON null response
  const uiNull = loadUi({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => null })
  });
  uiNull.els.webhookUrl.value = TRIGGER_URL;
  uiNull.els.issueKey.value = 'MKT-7';
  uiNull.els.ingestToken.value = 'tok';
  uiNull.els.sendBtn.dispatch('click');
  await uiNull.receivePluginMessage({ type: 'export-ready', filename: 'a.png', bytes: PNG_BYTES, copyBlocks: [] });
  assert.equal(uiNull.els.gateBadge.textContent, 'ERROR');
  assert.match(uiNull.els.statusDetail.textContent, /Upload failed with HTTP 200/);
  assert.equal(uiNull.els.sendBtn.disabled, false);

  // Network error
  const uiNetErr = loadUi({
    fetchImpl: async () => { throw new Error('ECONNRESET'); }
  });
  uiNetErr.els.webhookUrl.value = TRIGGER_URL;
  uiNetErr.els.issueKey.value = 'MKT-7';
  uiNetErr.els.ingestToken.value = 'tok';
  uiNetErr.els.sendBtn.dispatch('click');
  await uiNetErr.receivePluginMessage({ type: 'export-ready', filename: 'a.png', bytes: PNG_BYTES, copyBlocks: [] });
  assert.equal(uiNetErr.els.gateBadge.textContent, 'ERROR');
  assert.equal(uiNetErr.els.statusDetail.textContent, 'ECONNRESET');
  assert.equal(uiNetErr.els.sendBtn.disabled, false);

  // Clear credentials + only change listener (no duplicate blur listener)
  assert.equal((uiNull.els.webhookUrl.listeners.change || []).length, 1);
  assert.equal((uiNull.els.webhookUrl.listeners.blur || []).length, 0);
  // Reveal token first, then verify Clear re-masks it and resets toggle label.
  uiNull.els.toggleTokenBtn.dispatch('click');
  assert.equal(uiNull.els.ingestToken.type, 'text');
  assert.equal(uiNull.els.toggleTokenBtn.textContent, 'Hide');
  uiNull.parentMessages.length = 0;
  uiNull.els.clearBtn.dispatch('click');
  assert.equal(uiNull.els.webhookUrl.value, '');
  assert.equal(uiNull.els.issueKey.value, '');
  assert.equal(uiNull.els.ingestToken.value, '');
  assert.equal(uiNull.els.ingestToken.type, 'password');
  assert.equal(uiNull.els.toggleTokenBtn.textContent, 'Show');
  assert.deepEqual(JSON.parse(JSON.stringify(uiNull.parentMessages.at(-1).msg.pluginMessage)), {
    type: 'save-config',
    config: { url: '', issueKey: '', token: '' }
  });
});

test('ui.html runtime: AbortError during res.json() reports timeout and clearBtn is disabled while busy', async () => {
  let resolveJson;
  const ui = loadUi({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: () => new Promise((_, reject) => {
        resolveJson = () => {
          const err = new Error('body read aborted');
          err.name = 'AbortError';
          reject(err);
        };
      })
    })
  });
  ui.els.webhookUrl.value = TRIGGER_URL;
  ui.els.issueKey.value = 'MKT-7';
  ui.els.ingestToken.value = 'tok';

  ui.els.sendBtn.dispatch('click');
  assert.equal(ui.els.sendBtn.disabled, true);
  assert.equal(ui.els.clearBtn.disabled, true, 'clearBtn must be disabled while busy');
  // Clicking clearBtn while busy must not wipe credentials.
  ui.els.clearBtn.dispatch('click');
  assert.equal(ui.els.webhookUrl.value, TRIGGER_URL);

  const inFlight = ui.receivePluginMessage({ type: 'export-ready', filename: 'a.png', bytes: PNG_BYTES, copyBlocks: [] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ui.els.clearBtn.disabled, true, 'clearBtn must stay disabled during upload');
  resolveJson();
  await inFlight;
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(ui.els.gateBadge.textContent, 'ERROR');
  assert.match(ui.els.statusDetail.textContent, /timed out/i, 'AbortError during res.json() must report timeout');
  assert.doesNotMatch(ui.els.statusDetail.textContent, /Invalid JSON/i);
  assert.equal(ui.els.sendBtn.disabled, false);
  assert.equal(ui.els.clearBtn.disabled, false, 'clearBtn must re-enable after upload settles');
});

test('ui.html markup defines every element ID queried by its inline script', () => {
  const match = uiHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'ui.html must contain an inline <script> block');
  const scriptSrc = match[1];
  const markupOnly = uiHtml.replace(/<script>[\s\S]*?<\/script>/, '');
  const queriedIds = Array.from(scriptSrc.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g), (m) => m[1]);
  assert.ok(queriedIds.length > 0, 'script must query DOM elements');
  for (const id of new Set(queriedIds)) {
    assert.ok(markupOnly.includes(`id="${id}"`), `ui.html markup is missing id="${id}"`);
  }
});

test('figma-plugin/manifest.json enforces strict https://*.atlassian-dev.net domains with reasoning and no em/en dashes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.main, 'code.js');
  assert.equal(manifest.ui, 'ui.html');
  const domains = manifest.networkAccess?.allowedDomains;
  assert.ok(Array.isArray(domains) && domains.length > 0, 'networkAccess.allowedDomains must be a non-empty array');
  assert.ok(domains.includes('https://*.atlassian-dev.net'));
  assert.ok(!domains.includes('*'), 'allowedDomains must not contain the "*" wildcard');
  assert.equal(typeof manifest.networkAccess.reasoning, 'string');
  assert.ok(manifest.networkAccess.reasoning.trim().length > 0, 'networkAccess.reasoning must be non-empty');
  for (const d of domains) assert.match(d, /^https:\/\//, `allowedDomains entry must be https: ${d}`);

  for (const file of ['manifest.json', 'code.js', 'ui.html']) {
    const src = fs.readFileSync(path.join(pluginDir, file), 'utf8');
    assert.ok(!src.includes('\u2014'), `${file} must not contain em dashes`);
    assert.ok(!src.includes('\u2013'), `${file} must not contain en dashes`);
  }
});
