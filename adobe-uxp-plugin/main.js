// PROOFLOCK - Send to Jira (Adobe Photoshop UXP panel).
// Pure helpers at the top are exported for Node tests; the panel controller boots only inside UXP.

const STORAGE_KEY = 'prooflock_ingest_config_v1';
const MAX_EXPORT_DIM = 960;
const MAX_INGEST_BYTES = 3 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30000;
const ISSUE_KEY_RX = /^[A-Z][A-Z0-9_]*-\d+$/;
const NOTIFICATION_EVENTS = ['open', 'close', 'select', 'make'];

function toNumber(value) {
  // Photoshop returns plain numbers, but some builds wrap units as { _value } or { value }.
  if (value && typeof value === 'object') value = value._value !== undefined ? value._value : value.value;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sanitizeFilename(name) {
  const stem = String(name || 'photoshop_document')
    .trim()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 100)
    .replace(/[._-]+$/g, '');
  return `${stem || 'photoshop_document'}.png`;
}

function readFontSize(textItem) {
  if (!textItem) return null;
  try {
    const style = textItem.characterStyle;
    const size = toNumber(style && style.size);
    if (size !== null && size > 0) return size;
  } catch (err) {
    // Some Photoshop builds throw on characterStyle for mixed-range or corrupted text layers.
  }
  try {
    const legacy = toNumber(textItem.size);
    return legacy !== null && legacy > 0 ? legacy : null;
  } catch (err) {
    return null;
  }
}

function extractPhotoshopTextLayers(doc) {
  const blocks = [];
  const docW = toNumber(doc && doc.width) || 0;
  const docH = toNumber(doc && doc.height) || 0;

  function walk(layers) {
    for (const layer of layers || []) {
      // A hidden group hides all of its children, so skip the whole subtree.
      if (!layer || layer.visible === false) continue;

      let textItem = null;
      if (layer.kind === 'text' || layer.kind === undefined) {
        try {
          textItem = layer.textItem;
        } catch (err) {
          textItem = null;
        }
      }
      let rawContents = '';
      if (textItem) {
        try {
          rawContents = textItem.contents;
        } catch (err) {
          rawContents = '';
        }
      }
      const isText = layer.kind === 'text' || Boolean(rawContents);
      if (isText) {
        // Photoshop uses \r for line breaks inside text layers.
        const text = String(rawContents || '').replace(/\r\n?/g, '\n').trim();
        if (text) {
          let b = null;
          try {
            b = layer.boundsNoEffects;
          } catch (err) {
            b = null;
          }
          if (!b) {
            try {
              b = layer.bounds;
            } catch (err) {
              b = null;
            }
          }
          let xPct = 50;
          let yPct = 50;
          if (b && docW > 0 && docH > 0) {
            try {
              const left = toNumber(b.left);
              const top = toNumber(b.top);
              const right = toNumber(b.right);
              const bottom = toNumber(b.bottom);
              if ([left, top, right, bottom].every((v) => v !== null)) {
                xPct = Math.max(0, Math.min(100, Number(((((left + right) / 2) / docW) * 100).toFixed(1))));
                yPct = Math.max(0, Math.min(100, Number(((((top + bottom) / 2) / docH) * 100).toFixed(1))));
              }
            } catch (err) {
              xPct = 50;
              yPct = 50;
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

  try {
    let copyBlocks = [];
    // Document changes, layer inspection, and saveAs run inside a modal scope. Large documents
    // are downscaled on a throwaway duplicate (960px max side) to stay under the 3 MB limit.
    await ps.core.executeAsModal(
      async () => {
        copyBlocks = extractPhotoshopTextLayers(doc);
        const maxDim = Math.max(width, height);
        if (maxDim > MAX_EXPORT_DIM && typeof doc.duplicate === 'function') {
          const scale = MAX_EXPORT_DIM / maxDim;
          const targetW = Math.max(1, Math.round(width * scale));
          const targetH = Math.max(1, Math.round(height * scale));
          const copy = await doc.duplicate();
          try {
            await copy.resizeImage(targetW, targetH);
            await copy.saveAs.png(file, { compression: 6 }, true);
          } finally {
            try {
              await copy.closeWithoutSaving();
            } catch (closeErr) {
              console.warn('PROOFLOCK: failed to close temporary document copy:', closeErr);
            }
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

    return { bytes, filename, copyBlocks, width, height };
  } finally {
    if (file && typeof file.delete === 'function') {
      await Promise.resolve()
        .then(() => file.delete())
        .catch((deleteErr) => {
          console.warn('PROOFLOCK: failed to delete temporary PNG:', deleteErr);
        });
    }
  }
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
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname.endsWith('.atlassian-dev.net') ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    return null;
  }
  return parsed.href;
}

function validateIngestConfig({ url, issueKey, token }) {
  const href = validateTriggerUrl(url);
  if (!href) throw new Error('Paste the PROOFLOCK Web Trigger URL (https://...atlassian-dev.net/...).');
  const key = String(issueKey || '').trim().toUpperCase();
  if (!ISSUE_KEY_RX.test(key)) throw new Error('Enter a valid Jira issue key, for example MKT-12.');
  const secret = String(token || '').trim();
  if (!secret) throw new Error('Paste the per-issue Ingest Token from PROOFLOCK in Jira.');
  return { url: href, issueKey: key, token: secret };
}

// Returns the fetch request for PROOFLOCK's prooflock-ingest-hook. `body` is the exact JSON string.
function buildIngestRequest({ url, issueKey, token, filename, bytes, copyBlocks }) {
  const config = validateIngestConfig({ url, issueKey, token });
  if (!bytes || bytes.length === 0) throw new Error('Nothing to send: the exported PNG is empty.');

  const body = JSON.stringify({
    issueKey: config.issueKey,
    token: config.token,
    filename,
    mimeType: 'image/png',
    base64Data: uint8ToBase64(bytes),
    source: 'adobe-photoshop',
    copyBlocks: Array.isArray(copyBlocks) ? copyBlocks : []
  });
  return { url: config.url, method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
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
  const urlInput = document.getElementById('webhookUrl');
  const issueInput = document.getElementById('issueKey');
  const tokenInput = document.getElementById('ingestToken');
  const toggleTokenBtn = document.getElementById('toggleTokenBtn');
  const clearBtn = document.getElementById('clearBtn');
  const sendBtn = document.getElementById('sendBtn');
  const refreshBtn = document.getElementById('refreshBtn');
  const docName = document.getElementById('docName');
  const docMeta = document.getElementById('docMeta');
  const statusBox = document.getElementById('statusBox');
  const statusTitle = document.getElementById('statusTitle');
  const gateBadge = document.getElementById('gateBadge');
  const statusDetail = document.getElementById('statusDetail');
  const statusMeta = document.getElementById('statusMeta');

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
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          url: urlInput.value.trim(),
          issueKey: issueInput.value.trim().toUpperCase(),
          token: tokenInput.value.trim()
        })
      );
    } catch (err) {
      console.warn('PROOFLOCK: failed to save config to localStorage:', err);
    }
  }

  function setStatus(kind, title, badge, detail, meta) {
    statusBox.className = `status-box visible ${kind}`;
    statusTitle.textContent = title;
    gateBadge.textContent = badge;
    statusDetail.textContent = detail || '';
    statusMeta.textContent = meta || '';
  }

  function clearCredentials() {
    if (busy) return;
    urlInput.value = '';
    issueInput.value = '';
    tokenInput.value = '';
    tokenInput.type = 'password';
    if (toggleTokenBtn) toggleTokenBtn.textContent = 'Show';
    try {
      if (typeof localStorage.removeItem === 'function') {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, '{}');
      }
    } catch (err) {
      console.warn('PROOFLOCK: failed to clear config from localStorage:', err);
    }
    statusBox.className = 'status-box';
    statusTitle.textContent = 'Status';
    gateBadge.textContent = 'READY';
    statusDetail.textContent = '';
    statusMeta.textContent = '';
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
    if (clearBtn) clearBtn.disabled = true;
    try {
      const config = validateIngestConfig({
        url: urlInput.value,
        issueKey: issueInput.value,
        token: tokenInput.value
      });
      issueInput.value = config.issueKey;
      saveConfig();

      sendBtn.textContent = 'Exporting PNG and text layers...';
      const exported = await exportActiveDocument(ps, uxp);
      const req = buildIngestRequest({ ...config, ...exported });

      sendBtn.textContent = 'Uploading proof to Jira...';
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
      let res;
      let data;
      try {
        res = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          signal: controller ? controller.signal : undefined
        });
        data = await res.json().catch((jsonErr) => {
          if (jsonErr && jsonErr.name === 'AbortError') throw jsonErr;
          return { ok: false, error: `Invalid JSON response (HTTP ${res.status})` };
        });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw new Error('Request timed out after 30s. Check your network and try again.');
        }
        throw err;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }

      if (!res.ok || !data || !data.ok) {
        throw new Error((data && data.error) || `Upload failed with HTTP ${res.status}`);
      }
      const r = describeIngestResult(data);
      setStatus(r.kind, 'Sent to PROOFLOCK', r.badge, r.detail, r.meta);
    } catch (err) {
      setStatus('error', 'Send failed', 'ERROR', (err && err.message) || 'Network error sending proof to Jira.', '');
    } finally {
      busy = false;
      sendBtn.disabled = false;
      if (clearBtn) clearBtn.disabled = false;
      sendBtn.textContent = 'Send Active Document to Jira';
      refreshDocument();
    }
  }

  [urlInput, issueInput, tokenInput].forEach((el) => el.addEventListener('change', saveConfig));
  if (toggleTokenBtn) {
    toggleTokenBtn.addEventListener('click', () => {
      const isPassword = tokenInput.type === 'password';
      tokenInput.type = isPassword ? 'text' : 'password';
      toggleTokenBtn.textContent = isPassword ? 'Hide' : 'Show';
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', clearCredentials);
  }
  sendBtn.addEventListener('click', send);
  refreshBtn.addEventListener('click', refreshDocument);
  if (ps.action && typeof ps.action.addNotificationListener === 'function') {
    ps.action.addNotificationListener(NOTIFICATION_EVENTS, refreshDocument);
  }
  refreshDocument();

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (ps.action && typeof ps.action.removeNotificationListener === 'function') {
      ps.action.removeNotificationListener(NOTIFICATION_EVENTS, refreshDocument);
    }
  }

  return { send, refreshDocument, clearCredentials, dispose };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    STORAGE_KEY,
    sanitizeFilename,
    validateTriggerUrl,
    extractPhotoshopTextLayers,
    exportActiveDocument,
    uint8ToBase64,
    buildIngestRequest,
    describeIngestResult,
    startPanel
  };
}

if (typeof document !== 'undefined' && typeof require === 'function') {
  const uxp = require('uxp');
  const panel = startPanel({ document, localStorage, fetch: (...args) => fetch(...args), ps: require('photoshop'), uxp });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('unload', () => panel.dispose());
  }
  if (uxp && uxp.entrypoints && typeof uxp.entrypoints.setup === 'function') {
    try {
      uxp.entrypoints.setup({
        panels: {
          prooflockPanel: {
            destroy() {
              panel.dispose();
            }
          }
        }
      });
    } catch (err) {
      console.warn('PROOFLOCK: failed to register UXP panel destroy hook:', err);
    }
  }
}
