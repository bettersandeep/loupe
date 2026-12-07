figma.showUI(__html__, { width: 380, height: 560, themeColors: true });

const STORAGE_KEY = 'prooflock_ingest_config_v1';

function pickExportableNode() {
  const selection = figma.currentPage.selection || [];
  if (selection.length === 0) return null;
  const preferredTypes = ['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'GROUP', 'SECTION'];
  const preferred = selection.find((n) => preferredTypes.indexOf(n.type) !== -1);
  return preferred || selection[0];
}

function summarizeNode(node) {
  if (!node) return null;
  const box = node.absoluteBoundingBox || {
    width: typeof node.width === 'number' ? node.width : 0,
    height: typeof node.height === 'number' ? node.height : 0
  };
  return {
    name: node.name || 'Untitled Frame',
    type: node.type,
    width: Math.round(box.width || 0),
    height: Math.round(box.height || 0)
  };
}

function sanitizeFilename(name) {
  const stem = String(name || 'figma_frame')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 100);
  const base = stem || 'figma_frame';
  return base.endsWith('.png') ? base : `${base}.png`;
}

function collectTextBlocks(rootNode, rootBox) {
  const blocks = [];

  function walk(node) {
    if (!node || node.visible === false) return;

    if (node.type === 'TEXT') {
      const text = String(node.characters || '').trim();
      if (text.length > 0) {
        const tb = node.absoluteBoundingBox;
        let xPct = 50;
        let yPct = 50;
        if (tb && rootBox && rootBox.width > 0 && rootBox.height > 0) {
          const cx = tb.x + tb.width / 2;
          const cy = tb.y + tb.height / 2;
          xPct = Math.max(0, Math.min(100, Number((((cx - rootBox.x) / rootBox.width) * 100).toFixed(1))));
          yPct = Math.max(0, Math.min(100, Number((((cy - rootBox.y) / rootBox.height) * 100).toFixed(1))));
        }
        const fontSize = typeof node.fontSize === 'number' ? node.fontSize : null;
        blocks.push({ text, fontSize, xPct, yPct });
      }
    }

    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  walk(rootNode);
  return blocks;
}

function sendSelectionUpdate() {
  const node = pickExportableNode();
  figma.ui.postMessage({
    type: 'selection-changed',
    selection: summarizeNode(node)
  });
}

figma.on('selectionchange', sendSelectionUpdate);

async function init() {
  try {
    const saved = await figma.clientStorage.getAsync(STORAGE_KEY);
    figma.ui.postMessage({
      type: 'config-loaded',
      config: saved || { url: '', issueKey: '', token: '' }
    });
  } catch (err) {
    figma.ui.postMessage({
      type: 'config-loaded',
      config: { url: '', issueKey: '', token: '' }
    });
  }
  sendSelectionUpdate();
}

init();

figma.ui.onmessage = async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'save-config') {
    try {
      // Plain property access (no optional chaining) keeps this compatible with older Figma sandboxes.
      const config = msg.config || {};
      await figma.clientStorage.setAsync(STORAGE_KEY, {
        url: String(config.url || '').trim(),
        issueKey: String(config.issueKey || '').trim().toUpperCase(),
        token: String(config.token || '').trim()
      });
    } catch (err) {
      // Ignore clientStorage failures in restricted environments
    }
    return;
  }

  if (msg.type === 'notify') {
    figma.notify(String(msg.message || ''), { error: Boolean(msg.error) });
    return;
  }

  if (msg.type === 'export-selection') {
    const node = pickExportableNode();
    if (!node || typeof node.exportAsync !== 'function') {
      figma.ui.postMessage({
        type: 'export-error',
        error: 'Select a Frame, Component, or Group on the Figma canvas first.'
      });
      return;
    }

    try {
      const box = node.absoluteBoundingBox || {
        x: 0,
        y: 0,
        width: typeof node.width === 'number' ? node.width : 960,
        height: typeof node.height === 'number' ? node.height : 540
      };

      const constraint =
        box.width > 960
          ? { type: 'WIDTH', value: 960 }
          : { type: 'SCALE', value: 1 };

      const bytes = await node.exportAsync({ format: 'PNG', constraint });
      const copyBlocks = collectTextBlocks(node, box);
      const filename = sanitizeFilename(node.name);

      figma.ui.postMessage({
        type: 'export-ready',
        filename,
        bytes,
        width: Math.round(box.width || 0),
        height: Math.round(box.height || 0),
        copyBlocks
      });
    } catch (err) {
      figma.ui.postMessage({
        type: 'export-error',
        error: err && err.message ? err.message : 'Failed to export selected Figma frame.'
      });
    }
  }
};
