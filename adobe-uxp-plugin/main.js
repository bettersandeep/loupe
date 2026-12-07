// PROOFLOCK - Send to Jira (Adobe Photoshop UXP panel).
// Pure helpers at the top are exported for Node tests; the panel controller boots only inside UXP.

const STORAGE_KEY = 'prooflock_ingest_config_v1';
const MAX_EXPORT_WIDTH = 960;
const MAX_INGEST_BYTES = 3 * 1024 * 1024;
const ISSUE_KEY_RX = /^[A-Z][A-Z0-9_]*-\d+$/;

function toNumber(value) {
  // Photoshop returns plain numbers, but some builds wrap units as { _value } or { value }.
  if (value && typeof value === 'object') value = value._value !== undefined ? value._value : value.value;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toPct(value, total) {
  return Math.max(0, Math.min(100, Number(((value / total) * 100).toFixed(1))));
}

function sanitizeFilename(name) {
  const stem = String(name || 'photoshop_document')
    .trim()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 100);
  return `${stem || 'photoshop_document'}.png`;
}

function readFontSize(textItem) {
  const style = textItem && textItem.characterStyle;
  const size = toNumber(style && style.size);
  if (size !== null && size > 0) return size;
  const legacy = toNumber(textItem && textItem.size);
  return legacy !== null && legacy > 0 ? legacy : null;
}

function extractPhotoshopTextLayers(doc) {
  const blocks = [];
  const docW = toNumber(doc && doc.width) || 0;
  const docH = toNumber(doc && doc.height) || 0;

  function walk(layers) {
    for (const layer of layers || []) {
      // A hidden group hides all of its children, so skip the whole subtree.
      if (!layer || layer.visible === false) continue;

      const textItem = layer.textItem;
      const isText = layer.kind === 'text' || Boolean(textItem && textItem.contents);
      if (isText) {
        // Photoshop uses \r for line breaks inside text layers.
        const text = String((textItem && textItem.contents) || '').replace(/\r\n?/g, '\n').trim();
        if (text) {
          const b = layer.boundsNoEffects || layer.bounds;
          let xPct = 50;
          let yPct = 50;
          if (b && docW > 0 && docH > 0) {
            const left = toNumber(b.left);
            const top = toNumber(b.top);
            const right = toNumber(b.right);
            const bottom = toNumber(b.bottom);
            if ([left, top, right, bottom].every((v) => v !== null)) {
              xPct = toPct((left + right) / 2, docW);
              yPct = toPct((top + bottom) / 2, docH);
            }
          }
          blocks.push({ text, fontSize: readFontSize(textItem), xPct, yPct });
        }
      }

      if (Array.isArray(layer.layers)) walk(layer.layers);
    }
  }

  walk(doc && doc.layers);
  return blocks;
}

function getActiveDocument(ps) {
  try {
    const app = ps && ps.app;
    if (!app || (app.documents && app.documents.length === 0)) return null;
    return app.activeDocument || null;
  } catch (err) {
    // Photoshop throws when no document is open on some builds.
    return null;
  }
}

async function exportActiveDocument(ps, uxp) {
  const doc = getActiveDocument(ps);
  if (!doc) throw new Error('No document is open in Photoshop. Open a document and try again.');

  const width = Math.round(toNumber(doc.width) || 0);
  const height = Math.round(toNumber(doc.height) || 0);
  const filename = sanitizeFilename(doc.name);
  const folder = await uxp.storage.localFileSystem.getTemporaryFolder();
  const file = await folder.createFile(filename, { overwrite: true });

  // Document changes and saveAs must run inside a modal scope. Large documents are downscaled
  // on a throwaway duplicate (same 960px cap as the Figma plugin) to stay under the 3 MB limit.
  await ps.core.executeAsModal(
    async () => {
      if (width > MAX_EXPORT_WIDTH && typeof doc.duplicate === 'function') {
        const copy = await doc.duplicate();
        try {
          await copy.resizeImage(MAX_EXPORT_WIDTH, Math.round((height * MAX_EXPORT_WIDTH) / width));
          await copy.saveAs.png(file, { compression: 6 }, true);
        } finally {
          await copy.closeWithoutSaving();
        }
      } else {
        await doc.saveAs.png(file, { compression: 6 }, true);
      }
    },
    { commandName: 'PROOFLOCK: Export PNG' }
  );

  const buffer = await file.read({ format: uxp.storage.formats.binary });
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) throw new Error('Photoshop exported an empty PNG.');
  if (bytes.length > MAX_INGEST_BYTES) throw new Error('Exported PNG exceeds the 3 MB PROOFLOCK limit.');

  return { bytes, filename, copyBlocks: extractPhotoshopTextLayers(doc), width, height };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function uint8ToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[n & 63] : '=';
  }
  return out;
}

function validateTriggerUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch (err) {
    return null;
  }
  // Mirrors manifest.json requiredPermissions.network.domains.
  if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.atlassian-dev.net')) return null;
  return parsed.href;
}

// Returns the fetch request for PROOFLOCK's prooflock-ingest-hook. `body` is the exact JSON string.
function buildIngestRequest({ url, issueKey, token, filename, bytes, copyBlocks }) {
  const href = validateTriggerUrl(url);
  if (!href) throw new Error('Paste the PROOFLOCK Web Trigger URL (https://...atlassian-dev.net/...).');
  const key = String(issueKey || '').trim().toUpperCase();
  if (!ISSUE_KEY_RX.test(key)) throw new Error('Enter a valid Jira issue key, for example MKT-12.');
  const secret = String(token || '').trim();
  if (!secret) throw new Error('Paste the per-issue Ingest Token from PROOFLOCK in Jira.');
  if (!bytes || bytes.length === 0) throw new Error('Nothing to send: the exported PNG is empty.');

  const body = JSON.stringify({
    issueKey: key,
    token: secret,
    filename,
    mimeType: 'image/png',
    base64Data: uint8ToBase64(bytes),
    source: 'adobe-photoshop',
    copyBlocks: Array.isArray(copyBlocks) ? copyBlocks : []
  });
  return { url: href, method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
}

// Turns the PROOFLOCK ingest response into banner content.
function describeIngestResult(data) {
  const gate = (data && data.gate) || {};
  const allowed = Boolean(gate.allowed);
  const drift = Number(gate.violationCount) || 0;
  const blockers = Number(gate.blockerPinCount) || 0;
  return {
    kind: allowed ? 'cleared' : 'blocked',
    badge: allowed ? 'CLEARED' : 'BLOCKED',
    detail: gate.summary || 'Proof ingested into Jira.',
    meta: `Issue ${data.issueKey} - Attachment #${data.attachmentId} - ${drift} drift violation(s) - ${blockers} blocker pin(s) - ${data.copyBlockCount || 0} text layer(s)`
  };
}

function startPanel({ document, localStorage, fetch, ps, uxp }) {
  const $ = (id) => document.getElementById(id);
  const urlInput = $('webhookUrl');
  const issueInput = $('issueKey');
  const tokenInput = $('ingestToken');
  const sendBtn = $('sendBtn');
  const docName = $('docName');
  const docMeta = $('docMeta');
  const statusBox = $('statusBox');

  let busy = false;

  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    urlInput.value = saved.url || '';
    issueInput.value = saved.issueKey || '';
    tokenInput.value = saved.token || '';
  } catch (err) {
    // Corrupt config: start with empty fields.
  }

  function saveConfig() {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        url: urlInput.value.trim(),
        issueKey: issueInput.value.trim().toUpperCase(),
        token: tokenInput.value.trim()
      })
    );
  }

  function setStatus(kind, title, badge, detail, meta) {
    statusBox.className = `status-box visible ${kind}`;
    $('statusTitle').textContent = title;
    $('gateBadge').textContent = badge;
    $('statusDetail').textContent = detail || '';
    $('statusMeta').textContent = meta || '';
  }

  function refreshDocument() {
    const doc = getActiveDocument(ps);
    if (doc) {
      docName.textContent = doc.name || 'Untitled';
      docMeta.textContent = `${Math.round(toNumber(doc.width) || 0)} x ${Math.round(toNumber(doc.height) || 0)} px`;
    } else {
      docName.textContent = 'No document open';
      docMeta.textContent = 'Open a document';
    }
  }

  async function send() {
    if (busy) return;
    busy = true;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Exporting PNG and text layers...';
    try {
      issueInput.value = issueInput.value.trim().toUpperCase();
      saveConfig();
      const exported = await exportActiveDocument(ps, uxp);
      const req = buildIngestRequest({
        url: urlInput.value,
        issueKey: issueInput.value,
        token: tokenInput.value,
        ...exported
      });
      sendBtn.textContent = 'Uploading proof to Jira...';
      const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
      const data = await res.json().catch(() => ({ ok: false, error: `Invalid JSON response (HTTP ${res.status})` }));
      if (!res.ok || !data.ok) throw new Error(data.error || `Upload failed with HTTP ${res.status}`);
      const r = describeIngestResult(data);
      setStatus(r.kind, 'Sent to PROOFLOCK', r.badge, r.detail, r.meta);
    } catch (err) {
      setStatus('error', 'Send failed', 'ERROR', (err && err.message) || 'Network error sending proof to Jira.', '');
    } finally {
      busy = false;
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send Active Document to Jira';
      refreshDocument();
    }
  }

  [urlInput, issueInput, tokenInput].forEach((el) => el.addEventListener('change', saveConfig));
  sendBtn.addEventListener('click', send);
  $('refreshBtn').addEventListener('click', refreshDocument);
  if (ps.action && typeof ps.action.addNotificationListener === 'function') {
    ps.action.addNotificationListener(['open', 'close', 'select', 'make'], refreshDocument);
  }
  refreshDocument();

  return { send, refreshDocument };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    STORAGE_KEY,
    sanitizeFilename,
    extractPhotoshopTextLayers,
    exportActiveDocument,
    uint8ToBase64,
    buildIngestRequest,
    describeIngestResult,
    startPanel
  };
}

if (typeof document !== 'undefined' && typeof require === 'function') {
  startPanel({ document, localStorage, fetch: (...args) => fetch(...args), ps: require('photoshop'), uxp: require('uxp') });
}
