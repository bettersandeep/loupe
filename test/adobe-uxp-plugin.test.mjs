// Integration tests for the Adobe Photoshop UXP plugin (adobe-uxp-plugin/).
// The REAL adobe-uxp-plugin/main.js runs inside a Node `vm` sandbox with mocked `photoshop` and `uxp`
// modules, and its payload is fed through the REAL ingest validators in src/proofHelpers.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DEMO_BANNERS } from '../src/demoAssets.js';
import { validateIngestPayload, findUndersizedDisclaimers } from '../src/proofHelpers.js';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../adobe-uxp-plugin');
const mainJs = fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(pluginDir, 'index.html'), 'utf8');

// A real 960x540 PNG stands in for what Photoshop's saveAs.png would write.
const PNG_BYTES = new Uint8Array(Buffer.from(DEMO_BANNERS['novacard_banner_v1.png'], 'base64'));
const TRIGGER_URL = 'https://1a2b3c.hello.atlassian-dev.net/x1/AbCdEf';

function textLayer(name, contents, size, [left, top, right, bottom], extra = {}) {
  return {
    name,
    kind: 'text',
    visible: true,
    bounds: { left, top, right, bottom },
    textItem: { contents, characterStyle: { size } },
    ...extra
  };
}

// Realistic layer tree. Bounds are picked so the expected center % values are exact.
function buildDocument({ width = 960, height = 540, name = 'NovaCard Pro / Hero Banner (v2).psd' } = {}) {
  const calls = { saveAs: [], duplicate: 0, resize: [], closed: 0 };
  const doc = {
    name,
    width,
    height,
    layers: [
      // center (288, 70) -> (30.0%, 13.0%)
      textLayer('Headline', 'NovaCard Pro', 48, [48, 40, 528, 100]),
      // center (336, 128) -> (35.0%, 23.7%)
      textLayer('Claim', 'Guaranteed 0% Forever', 32, [96, 108, 576, 148]),
      // Unit-wrapped size, as some Photoshop builds return. center (768, 50) -> (80.0%, 9.3%)
      textLayer('Price Badge', '$59/mo', { _unit: 'pointsUnit', _value: 24 }, [720, 30, 816, 70]),
      // center (240, 506) -> (25.0%, 93.7%)
      textLayer('FDIC Disclaimer', '*Subject to credit approval. Member FDIC.', 8.5, [48, 500, 432, 512]),
      // Hidden layer: must never reach Jira.
      textLayer('Draft Claim', 'Hidden draft: Lifetime 0% APR', 9, [48, 450, 348, 462], { visible: false }),
      // Hidden group: its visible child must be skipped too.
      {
        name: 'Old CTA',
        kind: 'group',
        visible: false,
        layers: [textLayer('Old CTA Label', 'Apply today, no credit check', 14, [500, 380, 700, 404])]
      },
      // Visible nested group: proves the walk is recursive.
      {
        name: 'CTA',
        kind: 'group',
        visible: true,
        layers: [
          {
            name: 'CTA Background',
            kind: 'pixel',
            visible: true,
            bounds: { left: 460, top: 390, right: 700, bottom: 434 },
            get textItem() { throw new Error('pixel layers have no textItem'); }
          },
          {
            name: 'CTA Inner',
            kind: 'group',
            visible: true,
            layers: [
              // boundsNoEffects wins over effect-inflated bounds. center (580, 412) -> (60.4%, 76.3%)
              textLayer('CTA Label', 'Apply in 60 seconds', 16, [470, 380, 720, 444], {
                boundsNoEffects: { left: 480, top: 400, right: 680, bottom: 424 }
              }),
              // Whitespace-only text is not real copy and must be dropped.
              textLayer('Spacer', '   ', 16, [480, 400, 490, 410])
            ]
          }
        ]
      }
    ],
    saveAs: {
      async png(entry, options, asCopy) {
        calls.saveAs.push({ entry: entry.name, options, asCopy, target: 'original' });
        entry.data = PNG_BYTES;
      }
    },
    async duplicate() {
      calls.duplicate += 1;
      return {
        async resizeImage(w, h) { calls.resize.push([w, h]); },
        saveAs: {
          async png(entry, options, asCopy) {
            calls.saveAs.push({ entry: entry.name, options, asCopy, target: 'copy' });
            entry.data = PNG_BYTES;
          }
        },
        async closeWithoutSaving() { calls.closed += 1; }
      };
    }
  };
  return { doc, calls };
}

function mockPhotoshop(doc) {
  const modal = [];
  const listeners = [];
  const removedListeners = [];
  const ps = {
    modal,
    inModal: false,
    listeners,
    removedListeners,
    app: { documents: doc ? [doc] : [], activeDocument: doc || null },
    core: {
      async executeAsModal(fn, opts) {
        modal.push(opts);
        ps.inModal = true;
        try {
          return await fn({});
        } finally {
          ps.inModal = false;
        }
      }
    },
    action: {
      addNotificationListener: (events, fn) => listeners.push({ events, fn }),
      removeNotificationListener: (events, fn) => removedListeners.push({ events, fn })
    }
  };
  return ps;
}

function mockUxp() {
  const created = [];
  return {
    created,
    storage: {
      formats: { binary: 'binary', utf8: 'utf8' },
      localFileSystem: {
        async getTemporaryFolder() {
          return {
            async createFile(name, opts) {
              const file = {
                name,
                opts,
                data: null,
                deleted: 0,
                async read({ format }) {
                  assert.equal(format, 'binary');
                  const d = file.data || new Uint8Array(0);
                  return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
                },
                async delete() {
                  file.deleted += 1;
                }
              };
              created.push(file);
              return file;
            }
          };
        }
      }
    }
  };
}

// Runs the real main.js in a fresh sandbox. Without `document`, the panel does not auto-boot.
function loadPlugin({ ps, uxp } = {}) {
  const module = { exports: {} };
  const required = [];
  const warnings = [];
  const sandbox = {
    module,
    console: { warn: (...args) => warnings.push(args) },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    require(name) {
      required.push(name);
      if (name === 'photoshop') return ps;
      if (name === 'uxp') return uxp;
      throw new Error(`unexpected require(${name})`);
    }
  };
  vm.runInNewContext(mainJs, sandbox, { filename: 'adobe-uxp-plugin/main.js' });
  return { api: module.exports, required, warnings };
}

const EXPECTED_BLOCKS = [
  { text: 'NovaCard Pro', fontSize: 48, xPct: 30, yPct: 13 },
  { text: 'Guaranteed 0% Forever', fontSize: 32, xPct: 35, yPct: 23.7 },
  { text: '$59/mo', fontSize: 24, xPct: 80, yPct: 9.3 },
  { text: '*Subject to credit approval. Member FDIC.', fontSize: 8.5, xPct: 25, yPct: 93.7 },
  { text: 'Apply in 60 seconds', fontSize: 16, xPct: 60.4, yPct: 76.3 }
];

test('manifest.json: UXP v5, Photoshop host, panel entrypoint, strict https://*.atlassian-dev.net domains, no em/en dashes', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 5);
  assert.equal(manifest.main, 'index.html');
  assert.deepEqual(manifest.host, [{ app: 'PS', minVersion: '24.0.0' }]);
  assert.equal(manifest.entrypoints.length, 1);
  assert.equal(manifest.entrypoints[0].type, 'panel');
  assert.equal(manifest.entrypoints[0].label.default, 'PROOFLOCK - Send to Jira');
  assert.deepEqual(manifest.requiredPermissions.network.domains, ['https://*.atlassian-dev.net']);
  assert.ok(!JSON.stringify(manifest.requiredPermissions).includes('"*"'), 'no "*" wildcard permission');
  assert.equal(manifest.requiredPermissions.localFileSystem, 'plugin');
  for (const file of ['manifest.json', 'main.js', 'index.html', 'README.md']) {
    const src = fs.readFileSync(path.join(pluginDir, file), 'utf8');
    assert.ok(!src.includes('\u2014'), `${file} must not contain em dashes`);
    assert.ok(!src.includes('\u2013'), `${file} must not contain en dashes`);
  }
});

test('index.html: wires every element main.js needs and uses the Jira Dark palette', () => {
  for (const id of [
    'webhookUrl',
    'issueKey',
    'ingestToken',
    'toggleTokenBtn',
    'clearBtn',
    'sendBtn',
    'refreshBtn',
    'docName',
    'docMeta',
    'statusBox',
    'statusTitle',
    'gateBadge',
    'statusDetail',
    'statusMeta'
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html is missing #${id}`);
  }
  const tokenInputTag = indexHtml.match(/<input\b[^>]*\bid="ingestToken"[^>]*>/);
  assert.ok(tokenInputTag, 'index.html must contain an <input> with id="ingestToken"');
  assert.match(tokenInputTag[0], /\btype="password"/, '#ingestToken must be type="password"');
  assert.ok(!/<div class="brand-title"[^>]*style=/.test(indexHtml), '.brand-title should not use inline style');
  assert.match(indexHtml, /Send Active Document to Jira/);
  assert.match(indexHtml, /<script src="main\.js"><\/script>/);
  for (const color of ['#1d2125', '#22272b', '#579dff']) assert.ok(indexHtml.toLowerCase().includes(color));
  assert.ok(!/gradient/i.test(indexHtml), 'no gradients');
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(indexHtml), 'no emojis');
});

test('main.js loads in a sandbox without a DOM: exports helpers and does not boot the panel', () => {
  const { api, required } = loadPlugin();
  for (const fn of ['extractPhotoshopTextLayers', 'exportActiveDocument', 'buildIngestRequest', 'startPanel']) {
    assert.equal(typeof api[fn], 'function', `${fn} must be exported`);
  }
  assert.deepEqual(required, [], 'photoshop/uxp are only required when the panel boots');
});

test('extractPhotoshopTextLayers: exact (xPct, yPct, fontSize), skips hidden layers/groups, guards textItem access', () => {
  const { api } = loadPlugin();
  const { doc } = buildDocument();
  const blocks = JSON.parse(JSON.stringify(api.extractPhotoshopTextLayers(doc)));
  assert.deepEqual(blocks, EXPECTED_BLOCKS);
  const allText = blocks.map((b) => b.text).join(' | ');
  assert.ok(!allText.includes('Hidden draft'), 'hidden text layer must be skipped');
  assert.ok(!allText.includes('no credit check'), 'children of a hidden group must be skipped');
});

test('extractPhotoshopTextLayers: safe fallbacks for missing size, missing bounds, throwing textItem, \\r line breaks, and empty docs', () => {
  const { api } = loadPlugin();
  const doc = {
    width: 1000,
    height: 500,
    layers: [
      { kind: 'text', visible: true, textItem: { contents: 'Line one\rLine two', size: 12 }, bounds: { left: 0, top: 0, right: 100, bottom: 50 } },
      { kind: 'text', textItem: { contents: 'No bounds', characterStyle: {} } },
      { kind: 'text', visible: true, get textItem() { throw new Error('broken textItem'); } },
      // No kind, but textItem.contents still marks a text layer.
      { visible: true, textItem: { contents: 'Edge', characterStyle: { size: -3 } }, bounds: { left: 990, top: 490, right: 1100, bottom: 600 } }
    ]
  };
  assert.deepEqual(JSON.parse(JSON.stringify(api.extractPhotoshopTextLayers(doc))), [
    { text: 'Line one\nLine two', fontSize: 12, xPct: 5, yPct: 5 },
    { text: 'No bounds', fontSize: null, xPct: 50, yPct: 50 },
    { text: 'Edge', fontSize: null, xPct: 100, yPct: 100 }
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(api.extractPhotoshopTextLayers({ width: 0, height: 0 }))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(api.extractPhotoshopTextLayers(null))), []);
});

test('extractPhotoshopTextLayers: degrades gracefully when characterStyle, size, contents, or boundsNoEffects getters throw', () => {
  const { api } = loadPlugin();
  const doc = {
    width: 1000,
    height: 500,
    layers: [
      {
        kind: 'text',
        visible: true,
        textItem: {
          contents: 'Throwing style and bounds',
          get characterStyle() { throw new Error('mixed style unavailable'); },
          get size() { throw new Error('legacy size unavailable'); }
        },
        get boundsNoEffects() { throw new Error('boundsNoEffects unavailable'); },
        get bounds() { throw new Error('bounds unavailable'); }
      },
      {
        kind: 'text',
        visible: true,
        textItem: {
          contents: 'Fallback to bounds and legacy size',
          get characterStyle() { throw new Error('mixed style unavailable'); },
          size: 14
        },
        get boundsNoEffects() { throw new Error('boundsNoEffects unavailable'); },
        bounds: { left: 0, top: 0, right: 200, bottom: 100 }
      },
      {
        kind: 'text',
        visible: true,
        textItem: {
          get contents() { throw new Error('contents unavailable'); }
        }
      }
    ]
  };
  assert.deepEqual(JSON.parse(JSON.stringify(api.extractPhotoshopTextLayers(doc))), [
    { text: 'Throwing style and bounds', fontSize: null, xPct: 50, yPct: 50 },
    { text: 'Fallback to bounds and legacy size', fontSize: 14, xPct: 10, yPct: 10 }
  ]);
});

test('sanitizeFilename: strips leading and trailing dots, underscores, and hyphens', () => {
  const { api } = loadPlugin();
  assert.equal(api.sanitizeFilename('.hidden'), 'hidden.png');
  assert.equal(api.sanitizeFilename('banner.'), 'banner.png');
  assert.equal(api.sanitizeFilename('..'), 'photoshop_document.png');
  assert.equal(api.sanitizeFilename('---my_banner.psd'), 'my_banner.png');
});

test('exportActiveDocument: runs extractPhotoshopTextLayers inside executeAsModal and warns when file.delete() fails', async () => {
  const { doc } = buildDocument();
  const ps = mockPhotoshop(doc);
  let layersReadInModal = false;
  const origLayers = doc.layers;
  Object.defineProperty(doc, 'layers', {
    get() {
      layersReadInModal = ps.inModal;
      assert.equal(ps.inModal, true, 'extractPhotoshopTextLayers must read doc.layers inside executeAsModal');
      return origLayers;
    }
  });
  const uxp = mockUxp();
  const origGetTemp = uxp.storage.localFileSystem.getTemporaryFolder;
  uxp.storage.localFileSystem.getTemporaryFolder = async () => {
    const folder = await origGetTemp();
    const origCreate = folder.createFile;
    folder.createFile = async (name, opts) => {
      const file = await origCreate(name, opts);
      file.delete = async () => { throw new Error('file locked'); };
      return file;
    };
    return folder;
  };
  const { api, warnings } = loadPlugin();

  const out = await api.exportActiveDocument(ps, uxp);
  assert.equal(layersReadInModal, true);
  assert.equal(ps.inModal, false);
  assert.equal(out.copyBlocks.length, 5);
  assert.equal(warnings.length, 1, 'file.delete() failure must be logged via console.warn');
  assert.match(String(warnings[0][0]), /delete temporary PNG/i);
});

test('exportActiveDocument: saves PNG inside executeAsModal, returns bytes + text layers, and deletes temp file', async () => {
  const { doc, calls } = buildDocument();
  const ps = mockPhotoshop(doc);
  const uxp = mockUxp();
  const { api } = loadPlugin();

  const out = await api.exportActiveDocument(ps, uxp);

  assert.equal(ps.modal.length, 1, 'saveAs must run inside executeAsModal');
  assert.equal(calls.duplicate, 0, '960px documents are exported directly');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.saveAs)), [{ entry: 'novacard_pro_hero_banner_v2.png', options: { compression: 6 }, asCopy: true, target: 'original' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(uxp.created[0].opts)), { overwrite: true });
  assert.equal(uxp.created[0].deleted, 1, 'temp PNG file must be deleted after export');
  assert.equal(out.filename, 'novacard_pro_hero_banner_v2.png');
  assert.equal(out.width, 960);
  assert.equal(out.height, 540);
  assert.ok(Buffer.from(out.bytes).equals(Buffer.from(PNG_BYTES)), 'bytes must be the exported PNG');
  assert.equal(Buffer.from(out.bytes.subarray(1, 4)).toString('latin1'), 'PNG');
  assert.deepEqual(JSON.parse(JSON.stringify(out.copyBlocks)), EXPECTED_BLOCKS);
});

test('exportActiveDocument: scales wide/tall documents by max dimension and clamps 10000x4 to resizeImage(960, 1)', async () => {
  const { api } = loadPlugin();

  const wide = buildDocument({ width: 1920, height: 1080 });
  const outWide = await api.exportActiveDocument(mockPhotoshop(wide.doc), mockUxp());
  assert.equal(wide.calls.duplicate, 1);
  assert.deepEqual(wide.calls.resize, [[960, 540]]);
  assert.equal(wide.calls.saveAs[0].target, 'copy');
  assert.equal(wide.calls.closed, 1);
  assert.equal(outWide.width, 1920, 'reported size is the original document size');
  assert.equal(outWide.copyBlocks[0].xPct, 15);

  const tall = buildDocument({ width: 400, height: 1920 });
  await api.exportActiveDocument(mockPhotoshop(tall.doc), mockUxp());
  assert.deepEqual(tall.calls.resize, [[200, 960]]);
  assert.equal(tall.calls.closed, 1);

  const ribbon = buildDocument({ width: 10000, height: 4 });
  await api.exportActiveDocument(mockPhotoshop(ribbon.doc), mockUxp());
  assert.deepEqual(ribbon.calls.resize, [[960, 1]], 'resized height must clamp to at least 1px');
  assert.equal(ribbon.calls.closed, 1);
});

test('exportActiveDocument: deletes temp PNG on failure (saveAs throw, empty PNG, oversized PNG)', async () => {
  const { api } = loadPlugin();

  const { doc: failDoc } = buildDocument();
  failDoc.saveAs.png = async () => { throw new Error('disk full'); };
  const uxpFail = mockUxp();
  await assert.rejects(() => api.exportActiveDocument(mockPhotoshop(failDoc), uxpFail), { message: 'disk full' });
  assert.equal(uxpFail.created[0].deleted, 1, 'temp file must be deleted when saveAs throws');

  const { doc: emptyDoc } = buildDocument();
  emptyDoc.saveAs.png = async (entry) => { entry.data = new Uint8Array(0); };
  const uxpEmpty = mockUxp();
  await assert.rejects(() => api.exportActiveDocument(mockPhotoshop(emptyDoc), uxpEmpty), { message: 'Photoshop exported an empty PNG.' });
  assert.equal(uxpEmpty.created[0].deleted, 1, 'temp file must be deleted on empty PNG');

  const { doc: bigDoc } = buildDocument();
  bigDoc.saveAs.png = async (entry) => { entry.data = new Uint8Array(3 * 1024 * 1024 + 1); };
  const uxpBig = mockUxp();
  await assert.rejects(() => api.exportActiveDocument(mockPhotoshop(bigDoc), uxpBig), { message: 'Exported PNG exceeds the 3 MB PROOFLOCK limit.' });
  assert.equal(uxpBig.created[0].deleted, 1, 'temp file must be deleted on oversized PNG');
});

test('exportActiveDocument: clean error when no document is open in Photoshop', async () => {
  const { api } = loadPlugin();
  const message = 'No document is open in Photoshop. Open a document and try again.';
  await assert.rejects(() => api.exportActiveDocument(mockPhotoshop(null), mockUxp()), { message });

  // Some Photoshop builds throw from the activeDocument getter instead of returning null.
  const throwing = mockPhotoshop(null);
  throwing.app = { get activeDocument() { throw new Error('The object "current document" is not currently available.'); } };
  await assert.rejects(() => api.exportActiveDocument(throwing, mockUxp()), { message });
});

test('buildIngestRequest payload passes validateIngestPayload and triggers findUndersizedDisclaimers (8.5px < 11px)', async () => {
  const { doc } = buildDocument();
  const { api } = loadPlugin();
  const exported = await api.exportActiveDocument(mockPhotoshop(doc), mockUxp());
  const req = api.buildIngestRequest({ url: TRIGGER_URL, issueKey: ' mkt-7 ', token: 'f'.repeat(48), ...exported });

  assert.equal(req.url, TRIGGER_URL);
  assert.equal(req.method, 'POST');
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(typeof req.body, 'string');
  assert.deepEqual(Object.keys(JSON.parse(req.body)), ['issueKey', 'token', 'filename', 'mimeType', 'base64Data', 'source', 'copyBlocks']);

  const result = validateIngestPayload(req.body, undefined);
  assert.equal(result.ok, true, `validateIngestPayload rejected the Photoshop payload: ${result.error}`);
  assert.equal(result.value.issueKey, 'MKT-7');
  assert.equal(result.value.mimeType, 'image/png');
  assert.equal(result.value.source, 'adobe-photoshop');
  assert.equal(result.value.filename, 'novacard_pro_hero_banner_v2.png');
  assert.equal(result.value.sizeBytes, PNG_BYTES.length);
  assert.ok(result.value.buffer.equals(Buffer.from(PNG_BYTES)), 'decoded attachment must be byte-identical to the export');
  assert.deepEqual(result.value.copyBlocks, EXPECTED_BLOCKS);

  const findings = findUndersizedDisclaimers(result.value.copyBlocks);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, 'rule-min-disclaimer-font-size');
  assert.equal(findings[0].severity, 'blocker');
  assert.equal(findings[0].fullBlockText, '*Subject to credit approval. Member FDIC.');
  assert.match(findings[0].matchedText, /8\.5px/);
  assert.equal(findings[0].xPct, 25);
  assert.equal(findings[0].yPct, 93.7);
});

test('buildIngestRequest rejects URLs outside allowlist (including userinfo and non-default ports), bad issue keys, and empty tokens/bytes', () => {
  const { api } = loadPlugin();
  const base = { url: TRIGGER_URL, issueKey: 'MKT-7', token: 't0k', filename: 'a.png', bytes: new Uint8Array([1]), copyBlocks: [] };
  const badUrls = [
    '',
    'not a url',
    'http://1a2b3c.hello.atlassian-dev.net/x1/a',
    'https://evil.example.com/x1',
    'https://atlassian-dev.net.evil.com/x1',
    'https://user:pass@1a2b3c.hello.atlassian-dev.net/x1/a',
    'https://1a2b3c.hello.atlassian-dev.net:8443/x1/a'
  ];
  for (const url of badUrls) {
    assert.throws(() => api.buildIngestRequest({ ...base, url }), /Web Trigger URL/, url);
  }
  assert.throws(() => api.buildIngestRequest({ ...base, issueKey: 'mkt' }), /issue key/);
  assert.throws(() => api.buildIngestRequest({ ...base, token: '  ' }), /Ingest Token/);
  assert.throws(() => api.buildIngestRequest({ ...base, bytes: new Uint8Array(0) }), /empty/);
  assert.equal(JSON.parse(api.buildIngestRequest({ ...base, copyBlocks: undefined }).body).copyBlocks.length, 0);
});

test('uint8ToBase64 matches Node base64 for every padding length', () => {
  const { api } = loadPlugin();
  for (let n = 0; n <= 7; n += 1) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 97 + 255) & 255);
    assert.equal(api.uint8ToBase64(bytes), Buffer.from(bytes).toString('base64'), `length ${n}`);
  }
});

// Minimal DOM for the panel controller.
function fakeDocument() {
  const els = {};
  const el = (id) => {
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
          let last;
          for (const fn of listeners[ev] || []) last = fn();
          return last;
        }
      };
    }
    return els[id];
  };
  return { els, getElementById: el };
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

test('panel: restores config, shows active document, sends, renders BLOCKED, and disposes notification listener', async () => {
  const { api } = loadPlugin();
  const { doc } = buildDocument();
  const ps = mockPhotoshop(doc);
  const document = fakeDocument();
  const localStorage = fakeStorage({
    [api.STORAGE_KEY]: JSON.stringify({ url: TRIGGER_URL, issueKey: 'mkt-7', token: 'f'.repeat(48) })
  });
  const fetchCalls = [];
  const fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        issueKey: 'MKT-7',
        attachmentId: '10042',
        copyBlockCount: 5,
        gate: { allowed: false, violationCount: 2, blockerPinCount: 1, summary: 'Blocked: 2 Lock Box violation(s).' }
      })
    };
  };

  const panel = api.startPanel({ document, localStorage, fetch, ps, uxp: mockUxp() });
  const { els } = document;
  assert.equal(els.webhookUrl.value, TRIGGER_URL);
  assert.equal(els.ingestToken.value, 'f'.repeat(48));
  assert.equal(els.docName.textContent, 'NovaCard Pro / Hero Banner (v2).psd');
  assert.equal(els.docMeta.textContent, '960 x 540 px');
  assert.deepEqual(JSON.parse(JSON.stringify(ps.listeners[0].events)), ['open', 'close', 'select', 'make']);

  await panel.send();

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, TRIGGER_URL);
  assert.ok(fetchCalls[0].init.signal, 'fetch must pass an AbortController signal');
  assert.equal(validateIngestPayload(fetchCalls[0].init.body).ok, true);
  assert.equal(els.issueKey.value, 'MKT-7', 'issue key is normalized');
  assert.equal(JSON.parse(localStorage.getItem(api.STORAGE_KEY)).issueKey, 'MKT-7', 'normalized config is persisted');
  assert.equal(els.statusBox.className, 'status-box visible blocked');
  assert.equal(els.gateBadge.textContent, 'BLOCKED');
  assert.equal(els.statusDetail.textContent, 'Blocked: 2 Lock Box violation(s).');
  assert.match(els.statusMeta.textContent, /2 drift violation\(s\)/);
  assert.match(els.statusMeta.textContent, /1 blocker pin\(s\)/);
  assert.match(els.statusMeta.textContent, /Attachment #10042/);
  assert.equal(els.sendBtn.disabled, false);
  assert.equal(els.sendBtn.textContent, 'Send Active Document to Jira');

  panel.dispose();
  assert.equal(ps.removedListeners.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(ps.removedListeners[0].events)), ['open', 'close', 'select', 'make']);
  assert.equal(ps.removedListeners[0].fn, ps.listeners[0].fn);
});

test('panel: validates URL/issueKey/token BEFORE exporting active document', async () => {
  const { api } = loadPlugin();
  const { doc } = buildDocument();
  const ps = mockPhotoshop(doc);
  const uxp = mockUxp();
  const document = fakeDocument();
  const panel = api.startPanel({ document, localStorage: fakeStorage(), fetch: async () => { throw new Error('must not fetch'); }, ps, uxp });
  const { els } = document;

  els.webhookUrl.value = 'https://evil.example.com/x1';
  els.issueKey.value = 'MKT-7';
  els.ingestToken.value = 'tok';
  await panel.send();
  assert.equal(els.gateBadge.textContent, 'ERROR');
  assert.equal(ps.modal.length, 0, 'executeAsModal must not run on invalid URL');
  assert.equal(uxp.created.length, 0, 'temp file must not be created on invalid URL');

  els.webhookUrl.value = TRIGGER_URL;
  els.ingestToken.value = '   ';
  await panel.send();
  assert.equal(els.gateBadge.textContent, 'ERROR');
  assert.equal(ps.modal.length, 0, 'executeAsModal must not run on empty token');
  assert.equal(uxp.created.length, 0, 'temp file must not be created on empty token');
});

test('panel: handles localStorage.setItem throw, JSON null response, timeout, Show/Hide toggle, and Clear credentials', async () => {
  const { api, warnings } = loadPlugin();
  const { doc } = buildDocument();
  const ps = mockPhotoshop(doc);
  const document = fakeDocument();
  const brokenStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('quota exceeded'); },
    removeItem: () => { throw new Error('storage locked'); }
  };

  let fetchImpl = async () => ({ ok: true, status: 200, json: async () => null });
  const panel = api.startPanel({ document, localStorage: brokenStorage, fetch: (...args) => fetchImpl(...args), ps, uxp: mockUxp() });
  const { els } = document;

  els.webhookUrl.value = TRIGGER_URL;
  els.issueKey.value = 'MKT-7';
  els.ingestToken.value = 'tok';

  // localStorage.setItem throw must not break change handler or send().
  els.webhookUrl.dispatch('change');
  assert.ok(warnings.length >= 1, 'localStorage.setItem failure must warn');

  // JSON null response must render clean error without TypeError.
  await panel.send();
  assert.equal(els.gateBadge.textContent, 'ERROR');
  assert.equal(els.statusDetail.textContent, 'Upload failed with HTTP 200');

  // Fetch timeout (AbortError)
  fetchImpl = async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };
  await panel.send();
  assert.equal(els.gateBadge.textContent, 'ERROR');
  assert.match(els.statusDetail.textContent, /timed out/i);

  // AbortError during res.json() body read + clearBtn disabled while busy
  let resolveBodyAbort;
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: () => new Promise((_, reject) => {
      resolveBodyAbort = () => {
        const err = new Error('body aborted');
        err.name = 'AbortError';
        reject(err);
      };
    })
  });
  const sendPromise = panel.send();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(els.sendBtn.disabled, true);
  assert.equal(els.clearBtn.disabled, true, 'clearBtn must be disabled while busy');
  els.clearBtn.dispatch('click');
  assert.equal(els.webhookUrl.value, TRIGGER_URL, 'Clear credentials must be ignored while busy');
  resolveBodyAbort();
  await sendPromise;
  assert.equal(els.gateBadge.textContent, 'ERROR');
  assert.match(els.statusDetail.textContent, /timed out/i);
  assert.equal(els.clearBtn.disabled, false);

  // Show/Hide toggle + Clear credentials re-masks token
  assert.equal(els.ingestToken.type, 'password');
  els.toggleTokenBtn.dispatch('click');
  assert.equal(els.ingestToken.type, 'text');
  assert.equal(els.toggleTokenBtn.textContent, 'Hide');

  els.clearBtn.dispatch('click');
  assert.equal(els.webhookUrl.value, '');
  assert.equal(els.issueKey.value, '');
  assert.equal(els.ingestToken.value, '');
  assert.equal(els.ingestToken.type, 'password', 'Clear credentials must re-mask token');
  assert.equal(els.toggleTokenBtn.textContent, 'Show', 'Clear credentials must reset toggle label');
  assert.equal(els.gateBadge.textContent, 'READY');
});

test('boot: wires panel.dispose() to window unload and UXP entrypoints.setup destroy hook', () => {
  const { doc } = buildDocument();
  const ps = mockPhotoshop(doc);
  let setupArg = null;
  const uxp = {
    ...mockUxp(),
    entrypoints: {
      setup(cfg) {
        setupArg = cfg;
      }
    }
  };
  const document = fakeDocument();
  const windowListeners = {};
  const win = {
    addEventListener(ev, fn) {
      if (!windowListeners[ev]) windowListeners[ev] = [];
      windowListeners[ev].push(fn);
    }
  };
  const module = { exports: {} };
  const sandbox = {
    module,
    document,
    window: win,
    localStorage: fakeStorage(),
    fetch: async () => { throw new Error('unexpected fetch'); },
    console: { warn() {} },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === 'photoshop') return ps;
      if (name === 'uxp') return uxp;
      throw new Error(`unexpected require(${name})`);
    }
  };
  vm.runInNewContext(mainJs, sandbox, { filename: 'adobe-uxp-plugin/main.js' });

  assert.equal(ps.listeners.length, 1);
  assert.equal((windowListeners.unload || []).length, 1, 'unload listener must be registered');
  assert.equal(typeof setupArg?.panels?.prooflockPanel?.destroy, 'function', 'UXP destroy hook must be registered');

  // Firing both destroy() and unload must dispose cleanly once (idempotent).
  setupArg.panels.prooflockPanel.destroy();
  windowListeners.unload[0]();
  assert.equal(ps.removedListeners.length, 1);
  assert.equal(ps.removedListeners[0].fn, ps.listeners[0].fn);
});

test('panel: CLEARED gate, config saved on change, and clean errors for no document and HTTP failures', async () => {
  const { api } = loadPlugin();
  const { doc } = buildDocument();
  const document = fakeDocument();
  const localStorage = fakeStorage({ [api.STORAGE_KEY]: '{corrupt' });
  let response = { ok: true, status: 200, json: async () => ({ ok: true, issueKey: 'MKT-7', attachmentId: '1', copyBlockCount: 5, gate: { allowed: true, violationCount: 0, blockerPinCount: 0, summary: 'Cleared: no active blocks.' } }) };
  const ps = mockPhotoshop(doc);
  const panel = api.startPanel({ document, localStorage, fetch: async () => response, ps, uxp: mockUxp() });
  const { els } = document;

  assert.equal(els.webhookUrl.value, '', 'corrupt config falls back to empty fields');
  els.webhookUrl.value = ` ${TRIGGER_URL} `;
  els.issueKey.value = 'mkt-7';
  els.ingestToken.value = 'tok';
  els.webhookUrl.dispatch('change');
  assert.deepEqual(JSON.parse(localStorage.getItem(api.STORAGE_KEY)), { url: TRIGGER_URL, issueKey: 'MKT-7', token: 'tok' });

  await els.sendBtn.dispatch('click');
  assert.equal(els.gateBadge.textContent, 'CLEARED');
  assert.equal(els.statusBox.className, 'status-box visible cleared');
  assert.match(els.statusMeta.textContent, /0 drift violation\(s\)/);

  response = { ok: false, status: 401, json: async () => ({ ok: false, error: 'Invalid or expired ingest token.' }) };
  await panel.send();
  assert.equal(els.gateBadge.textContent, 'ERROR');
  assert.equal(els.statusDetail.textContent, 'Invalid or expired ingest token.');

  response = { ok: false, status: 502, json: async () => { throw new Error('not json'); } };
  await panel.send();
  assert.equal(els.statusDetail.textContent, 'Invalid JSON response (HTTP 502)');

  ps.app.activeDocument = null;
  ps.app.documents = [];
  await panel.send();
  assert.equal(els.statusBox.className, 'status-box visible error');
  assert.equal(els.statusDetail.textContent, 'No document is open in Photoshop. Open a document and try again.');
  assert.equal(els.docName.textContent, 'No document open');
});
