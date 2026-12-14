// Pure backend helpers (zero Forge runtime dependencies so they are directly unit-testable)
import crypto from 'node:crypto';

export const ISSUE_KEY_RX = /^[A-Z][A-Z0-9_]*-\d+$/;
export const PROJECT_KEY_RX = /^[A-Z][A-Z0-9_]*$/;

export const PROOF_EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf'
};

export const PROOF_MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf'
};

export const ALLOWED_PROOF_MIMES = new Set(Object.keys(PROOF_EXT_BY_MIME));

export function normalizeIssueKey(value) {
  const key = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return ISSUE_KEY_RX.test(key) ? key : '';
}

export function normalizeProjectKey(value) {
  const key = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return PROJECT_KEY_RX.test(key) ? key : '';
}

export function normalizeProofMime(contentType) {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  const mime = String(raw || '').split(';')[0].trim().toLowerCase();
  const normalized = mime === 'image/jpg' ? 'image/jpeg' : mime;
  return ALLOWED_PROOF_MIMES.has(normalized) ? normalized : '';
}

export function matchesMagicBytes(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  switch (mimeType) {
    case 'image/png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case 'image/jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
      );
    case 'image/gif': {
      if (buffer.length < 6) return false;
      const head = buffer.toString('ascii', 0, 6);
      return head === 'GIF87a' || head === 'GIF89a';
    }
    case 'application/pdf':
      return buffer.length >= 5 && buffer.toString('ascii', 0, 5) === '%PDF-';
    default:
      return false;
  }
}

export function isPdfAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  const mime = String(att.mimeType || '').toLowerCase();
  const name = String(att.filename || '').toLowerCase();
  return mime === 'application/pdf' || /\.pdf$/i.test(name);
}

export function isProofAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  const mime = String(att.mimeType || '').toLowerCase();
  const name = String(att.filename || '').toLowerCase();
  return (
    Boolean(normalizeProofMime(mime)) ||
    /\.(png|jpg|jpeg|webp|gif)$/i.test(name) ||
    isPdfAttachment(att)
  );
}

export function normalizeCopyBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks
    .filter((b) => b && typeof b.text === 'string' && b.text.trim().length > 0)
    .slice(0, 300)
    .map((b) => {
      const block = {
        text: b.text.trim().slice(0, 1000),
        xPct: clampPct(b.xPct),
        yPct: clampPct(b.yPct)
      };
      if (typeof b.fontSize === 'number' && Number.isFinite(b.fontSize) && b.fontSize > 0) {
        block.fontSize = Number(b.fontSize.toFixed(2));
      }
      return block;
    });
}

export const MIN_DISCLAIMER_FONT_PX = 11;
const DISCLAIMER_TEXT_RX = /disclaimer|terms|\bAPR\b|FDIC|subject\s+to\s+approval/i;

export function findUndersizedDisclaimers(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks
    .filter(
      (b) =>
        b &&
        typeof b.text === 'string' &&
        typeof b.fontSize === 'number' &&
        b.fontSize > 0 &&
        b.fontSize < MIN_DISCLAIMER_FONT_PX &&
        DISCLAIMER_TEXT_RX.test(b.text)
    )
    .map((b) => ({
      ruleId: 'rule-min-disclaimer-font-size',
      ruleName: `Minimum Legal Disclaimer Font Size (${MIN_DISCLAIMER_FONT_PX}px)`,
      severity: 'blocker',
      source: 'Disclaimer Legibility Rule',
      matchedText: `Disclaimer font size is ${b.fontSize}px, below the ${MIN_DISCLAIMER_FONT_PX}px minimum legibility rule`,
      fullBlockText: b.text,
      suggestion: `Increase the disclaimer text to at least ${MIN_DISCLAIMER_FONT_PX}px.`,
      xPct: b.xPct,
      yPct: b.yPct
    }));
}

function clampPct(value) {
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n)) return 50;
  return Number(Math.max(0, Math.min(100, n)).toFixed(1));
}

export function validateFreezeZones(zones) {
  if (!Array.isArray(zones)) {
    throw new Error('freezeZones must be an array');
  }
  if (zones.length > 100) {
    throw new Error('freezeZones exceeds maximum of 100 zones');
  }
  return zones.map((z, idx) => {
    if (!z || typeof z !== 'object' || Array.isArray(z)) {
      throw new Error(`Invalid freezeZone at index ${idx}`);
    }
    if (typeof z.id !== 'string' || z.id.trim().length === 0) {
      throw new Error(`freezeZone at index ${idx} requires a string id`);
    }
    if (typeof z.label !== 'string' || z.label.trim().length === 0) {
      throw new Error(`freezeZone at index ${idx} requires a string label`);
    }
    for (const field of ['xPct', 'yPct', 'wPct', 'hPct']) {
      if (z[field] !== undefined) {
        if (typeof z[field] !== 'number' || !Number.isFinite(z[field]) || z[field] < 0 || z[field] > 100) {
          throw new Error(`freezeZone ${z.id} has invalid ${field}`);
        }
      }
    }
    if (z.wPct !== undefined && z.wPct <= 0) {
      throw new Error(`freezeZone ${z.id} must have wPct > 0`);
    }
    if (z.hPct !== undefined && z.hPct <= 0) {
      throw new Error(`freezeZone ${z.id} must have hPct > 0`);
    }
    if (z.driftPct !== undefined && (typeof z.driftPct !== 'number' || !Number.isFinite(z.driftPct) || z.driftPct < 0)) {
      throw new Error(`freezeZone ${z.id} has invalid driftPct`);
    }
    if (z.tolerancePct !== undefined && (typeof z.tolerancePct !== 'number' || !Number.isFinite(z.tolerancePct) || z.tolerancePct < 0)) {
      throw new Error(`freezeZone ${z.id} has invalid tolerancePct`);
    }
    if (z.violated !== undefined && typeof z.violated !== 'boolean') {
      throw new Error(`freezeZone ${z.id} violated must be a boolean`);
    }
    if (z.evaluatedAttachmentId !== undefined && z.evaluatedAttachmentId !== null) {
      if (typeof z.evaluatedAttachmentId !== 'string' || z.evaluatedAttachmentId.trim().length === 0) {
        throw new Error(`freezeZone ${z.id} has invalid evaluatedAttachmentId`);
      }
    }
    let page = 1;
    if (z.page !== undefined) {
      if (typeof z.page !== 'number' || !Number.isInteger(z.page) || z.page < 1) {
        throw new Error(`freezeZone ${z.id} page must be a positive integer`);
      }
      page = z.page;
    }
    const normalized = {
      ...z,
      id: z.id.trim().slice(0, 120),
      label: z.label.trim().slice(0, 160),
      page
    };
    if (z.evaluatedAttachmentId !== undefined) {
      normalized.evaluatedAttachmentId =
        z.evaluatedAttachmentId === null ? null : z.evaluatedAttachmentId.trim().slice(0, 120);
    }
    return normalized;
  });
}

const VALID_PIN_SEVERITIES = new Set(['info', 'change', 'blocker', 'warning']);

export function validatePins(pins) {
  if (!Array.isArray(pins)) {
    throw new Error('pins must be an array');
  }
  if (pins.length > 500) {
    throw new Error('pins exceeds maximum of 500 pins');
  }
  return pins.map((p, idx) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      throw new Error(`Invalid pin at index ${idx}`);
    }
    if (typeof p.id !== 'string' || p.id.trim().length === 0) {
      throw new Error(`pin at index ${idx} requires a string id`);
    }
    if (p.severity !== undefined && !VALID_PIN_SEVERITIES.has(p.severity)) {
      throw new Error(`pin ${p.id} has invalid severity`);
    }
    if (p.resolved !== undefined && typeof p.resolved !== 'boolean') {
      throw new Error(`pin ${p.id} resolved must be a boolean`);
    }
    for (const field of ['xPct', 'yPct']) {
      if (p[field] !== undefined && (typeof p[field] !== 'number' || !Number.isFinite(p[field]) || p[field] < 0 || p[field] > 100)) {
        throw new Error(`pin ${p.id} has invalid ${field}`);
      }
    }
    return {
      ...p,
      id: p.id.trim().slice(0, 120),
      severity: p.severity || 'info'
    };
  });
}

export function extractAddedAttachments(changelogItems) {
  if (!Array.isArray(changelogItems)) return [];
  return changelogItems
    .filter(
      (item) =>
        item &&
        item.field === 'Attachment' &&
        typeof item.toString === 'string' &&
        item.toString.trim().length > 0
    )
    .map((item) => ({
      id: item.to != null ? String(item.to).trim() : null,
      name: item.toString.trim()
    }));
}

export function appendPinReply(pins, { pinId, text, author, now, id } = {}) {
  if (!pinId) {
    throw new Error('pinId is required');
  }
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!cleanText) {
    throw new Error('Reply text is required');
  }

  const createdAt = now || new Date().toISOString();
  const reply = {
    id: id || `reply-${crypto.randomUUID()}`,
    author: (typeof author === 'string' && author.trim()) || 'Reviewer',
    text: cleanText,
    createdAt
  };

  let found = false;
  const nextPins = (pins || []).map((pin) => {
    if (pin.id !== pinId) return pin;
    found = true;
    const existingReplies = Array.isArray(pin.replies) ? pin.replies : [];
    return {
      ...pin,
      replies: [...existingReplies, reply]
    };
  });

  if (!found) {
    throw new Error(`Pin ${pinId} not found`);
  }

  return { pins: nextPins, reply };
}

export function collectLinkedIssueKeys(record) {
  const keys = new Set();
  for (const pin of record?.pins || []) {
    if (typeof pin?.linkedIssueKey === 'string' && pin.linkedIssueKey.trim()) {
      keys.add(pin.linkedIssueKey.trim());
    }
  }
  for (const zone of record?.freezeZones || []) {
    if (typeof zone?.linkedIssueKey === 'string' && zone.linkedIssueKey.trim()) {
      keys.add(zone.linkedIssueKey.trim());
    }
  }
  return Array.from(keys);
}

export function mapLinkedIssuesResponse(issues) {
  const linkedIssues = {};
  for (const iss of issues || []) {
    if (!iss?.key) continue;
    linkedIssues[iss.key] = {
      key: iss.key,
      summary: iss.fields?.summary || iss.key,
      status: iss.fields?.status?.name || 'Unknown',
      statusCategory: iss.fields?.status?.statusCategory?.key || 'undefined',
      assignee: iss.fields?.assignee?.displayName || null
    };
  }
  return linkedIssues;
}

export function isGatedTransition({ transitionName = '', toName = '', toCategory = '' } = {}) {
  if (String(toCategory).toLowerCase() === 'done') return true;
  return /approve|publish|done|complete/i.test(`${transitionName} ${toName}`);
}

export function buildAdfDescription(lines) {
  const content = (lines || [])
    .filter((l) => typeof l === 'string' && l.trim().length > 0)
    .map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }]
    }));

  return {
    type: 'doc',
    version: 1,
    content:
      content.length > 0
        ? content
        : [{ type: 'paragraph', content: [{ type: 'text', text: 'Created from PROOFLOCK Studio.' }] }]
  };
}

// 3 MB raw becomes ~4 MB once base64-encoded, which stays inside Forge's 5 MB webtrigger ceiling.
export const MAX_INGEST_BYTES = 3 * 1024 * 1024;

function bearerToken(authHeader) {
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof rawAuth !== 'string') return '';
  const bearerMatch = rawAuth.trim().match(/^Bearer\s+(.+)$/i);
  return bearerMatch ? bearerMatch[1].trim() : '';
}

export function sanitizeFilename(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return raw
    .replace(/^.*[\\/]/, '')
    .replace(/["\r\n\0]/g, '_')
    .slice(0, 180);
}

export function verifyIngestToken(providedToken, expectedToken) {
  if (
    typeof providedToken !== 'string' ||
    typeof expectedToken !== 'string' ||
    providedToken.trim().length === 0 ||
    expectedToken.trim().length === 0
  ) {
    return false;
  }
  const a = crypto.createHash('sha256').update(providedToken.trim(), 'utf8').digest();
  const b = crypto.createHash('sha256').update(expectedToken.trim(), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// Step 1 of JSON ingest (runs BEFORE any file validation): parse the body and extract credentials.
export function parseIngestAuth(body, authHeader) {
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON request body.' };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  let token = bearerToken(authHeader);
  if (!token && typeof parsed.token === 'string') {
    token = parsed.token.trim();
  }
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Missing ingest token. Provide Authorization: Bearer <token> or token in body.'
    };
  }

  const rawIssueKey = normalizeIssueKey(parsed.issueKey);
  if (!rawIssueKey) {
    return {
      ok: false,
      status: 401,
      error: 'Invalid or missing issueKey (expected format e.g. MKT-12).'
    };
  }

  return { ok: true, value: { parsed, issueKey: rawIssueKey, token } };
}

// Step 2 of JSON ingest (call ONLY after the token is verified): validate file fields and magic bytes.
export function validateIngestFile(parsed) {
  const sanitizedFilename = sanitizeFilename(parsed.filename);
  if (!sanitizedFilename) {
    return { ok: false, status: 400, error: 'filename is required.' };
  }

  const extMatch = sanitizedFilename.toLowerCase().match(/\.([a-z0-9]+)$/);
  const extMime = extMatch ? PROOF_MIME_BY_EXT[extMatch[1]] || null : null;
  const rawMime = typeof parsed.mimeType === 'string' ? parsed.mimeType.trim().toLowerCase() : '';
  let resolvedMime = '';

  if (rawMime) {
    resolvedMime = normalizeProofMime(rawMime);
    if (!resolvedMime) {
      return {
        ok: false,
        status: 400,
        error: 'Unsupported mimeType. Allowed: image/png, image/jpeg, image/webp, image/gif, application/pdf.'
      };
    }
  } else if (extMime) {
    resolvedMime = extMime;
  } else {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported file type. Allowed extensions: .png, .jpg, .jpeg, .webp, .gif, .pdf.'
    };
  }

  if (extMime && resolvedMime !== extMime) {
    return {
      ok: false,
      status: 400,
      error: `filename extension (${extMime}) does not match mimeType (${resolvedMime}).`
    };
  }
  const resolvedExt = PROOF_EXT_BY_MIME[resolvedMime];
  const resolvedFilename = extMime
    ? sanitizedFilename
    : `${sanitizedFilename.slice(0, 175)}.${resolvedExt}`;

  if (typeof parsed.base64Data !== 'string' || parsed.base64Data.trim().length === 0) {
    return { ok: false, status: 400, error: 'base64Data is required.' };
  }

  const cleanedBase64 = parsed.base64Data
    .trim()
    .replace(/^data:[^;]+;base64,/i, '')
    .replace(/\s+/g, '');

  if (
    cleanedBase64.length === 0 ||
    cleanedBase64.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)
  ) {
    return { ok: false, status: 400, error: 'base64Data is not valid base64.' };
  }

  const buffer = Buffer.from(cleanedBase64, 'base64');
  if (buffer.length === 0) {
    return { ok: false, status: 400, error: 'Decoded attachment is empty.' };
  }
  if (buffer.length > MAX_INGEST_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'Attachment exceeds maximum allowed size of 3 MB.'
    };
  }
  if (!matchesMagicBytes(buffer, resolvedMime)) {
    return {
      ok: false,
      status: 400,
      error: `File content does not match declared type (${resolvedMime}).`
    };
  }

  const source =
    typeof parsed.source === 'string' && parsed.source.trim().length > 0
      ? parsed.source.trim().slice(0, 80)
      : 'External Agency';

  const copyBlocks = Array.isArray(parsed.copyBlocks)
    ? normalizeCopyBlocks(parsed.copyBlocks)
    : null;

  return {
    ok: true,
    value: {
      filename: resolvedFilename,
      mimeType: resolvedMime,
      buffer,
      sizeBytes: buffer.length,
      source,
      copyBlocks
    }
  };
}

export function validateIngestPayload(body, authHeader) {
  const auth = parseIngestAuth(body, authHeader);
  if (!auth.ok) return auth;
  const file = validateIngestFile(auth.value.parsed);
  if (!file.ok) return file;
  return {
    ok: true,
    value: { issueKey: auth.value.issueKey, token: auth.value.token, ...file.value }
  };
}

export function parseRawIngestAuth({ authorization, tokenHeader, issueHeader } = {}) {
  const rawTokenHeader = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
  const token =
    bearerToken(authorization) || (typeof rawTokenHeader === 'string' ? rawTokenHeader.trim() : '');
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Missing ingest token. Provide Authorization: Bearer <token> or X-ProofLock-Token.'
    };
  }
  const issueKey = normalizeIssueKey(Array.isArray(issueHeader) ? issueHeader[0] : issueHeader);
  if (!issueKey) {
    return {
      ok: false,
      status: 401,
      error: 'Invalid or missing X-ProofLock-Issue header (expected format e.g. MKT-12).'
    };
  }
  return { ok: true, value: { issueKey, token } };
}

function rawBodyToBuffer(body, isBase64Encoded) {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === 'string') {
    return Buffer.from(body, isBase64Encoded ? 'base64' : 'latin1');
  }
  return Buffer.alloc(0);
}

export function validateRawIngestFile({ body, isBase64Encoded, mimeType, filename, source } = {}) {
  const ext = PROOF_EXT_BY_MIME[mimeType];
  if (!ext) {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported Content-Type. Allowed: image/png, image/jpeg, image/webp, image/gif, application/pdf.'
    };
  }

  let resolvedFilename = sanitizeFilename(Array.isArray(filename) ? filename[0] : filename);
  if (!resolvedFilename) resolvedFilename = `proof_upload.${ext}`;
  const extMatch = resolvedFilename.toLowerCase().match(/\.([a-z0-9]+)$/);
  const extMime = extMatch ? PROOF_MIME_BY_EXT[extMatch[1]] || null : null;
  if (extMime && extMime !== mimeType) {
    return {
      ok: false,
      status: 400,
      error: `X-ProofLock-Filename extension (${extMime}) does not match Content-Type (${mimeType}).`
    };
  }
  if (!extMime) resolvedFilename = `${resolvedFilename.slice(0, 175)}.${ext}`;

  const buffer = rawBodyToBuffer(body, isBase64Encoded);
  if (buffer.length === 0) {
    return { ok: false, status: 400, error: 'Request body is empty. Send the file bytes as the body.' };
  }
  if (buffer.length > MAX_INGEST_BYTES) {
    return { ok: false, status: 413, error: 'Attachment exceeds maximum allowed size of 3 MB.' };
  }
  if (!matchesMagicBytes(buffer, mimeType)) {
    return {
      ok: false,
      status: 400,
      error: `File content does not match Content-Type (${mimeType}).`
    };
  }

  const rawSource = Array.isArray(source) ? source[0] : source;
  const resolvedSource =
    typeof rawSource === 'string' && rawSource.trim().length > 0
      ? rawSource.trim().replace(/[\r\n\0]/g, ' ').slice(0, 80)
      : 'binary-webhook';

  return {
    ok: true,
    value: {
      filename: resolvedFilename,
      mimeType,
      buffer,
      sizeBytes: buffer.length,
      source: resolvedSource,
      copyBlocks: null
    }
  };
}

// Hostname rules for outbound webhook targets mirroring manifest.yml external.fetch.backend.
const TEAMS_HOST_RX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:webhook\.office\.com|logic\.azure\.com)$/;

export function validateWebhookUrl(url) {
  const fail = (error) => ({ ok: false, error });
  if (typeof url !== 'string' || url.trim().length === 0) {
    return fail('Webhook URL is required.');
  }
  const raw = url.trim();
  if (raw.length > 2048) return fail('Webhook URL is too long.');

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return fail('Webhook URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:') return fail('Webhook URL must use https://.');
  if (parsed.username || parsed.password) return fail('Webhook URL must not contain credentials.');
  if (parsed.port) return fail('Webhook URL must not use a custom port.');

  const host = parsed.hostname.toLowerCase();
  if (host === 'hooks.slack.com') {
    if (!/^\/services\/[^/]+/.test(parsed.pathname)) {
      return fail('Slack webhook URL must look like https://hooks.slack.com/services/...');
    }
    return { ok: true, provider: 'slack', url: parsed.href };
  }
  if (TEAMS_HOST_RX.test(host)) {
    if (parsed.pathname.length <= 1) return fail('Teams webhook URL is missing its path.');
    return { ok: true, provider: 'teams', url: parsed.href };
  }
  if (host === 'chat.googleapis.com') {
    if (!/^\/v1\/spaces\/[^/]+\/messages$/.test(parsed.pathname)) {
      return fail('Google Chat webhook URL must look like https://chat.googleapis.com/v1/spaces/.../messages?key=...&token=...');
    }
    if (!parsed.searchParams.get('key') || !parsed.searchParams.get('token')) {
      return fail('Google Chat webhook URL is missing its key or token query parameter.');
    }
    return { ok: true, provider: 'gchat', url: parsed.href };
  }
  return fail(
    'Only Slack (https://hooks.slack.com/services/...), Microsoft Teams (*.webhook.office.com or *.logic.azure.com), and Google Chat (https://chat.googleapis.com/v1/spaces/...) webhook URLs are allowed.'
  );
}

export function maskWebhookUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch {
    return '';
  }
  if (parsed.hostname.toLowerCase() === 'chat.googleapis.com') {
    const path = parsed.pathname.replace(/^(\/v1\/spaces\/)([^/]+)/, (_, pre, space) =>
      `${pre}${space.length > 3 ? `${space.slice(0, 3)}...` : space}`
    );
    const params = [...parsed.searchParams.keys()].map((k) => `${encodeURIComponent(k)}=****`);
    return `${parsed.protocol}//${parsed.host}${path}${params.length ? `?${params.join('&')}` : ''}`;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  const masked = segments.map((seg, i) => {
    if (i === segments.length - 1 && segments.length > 1) return '****';
    if (i === 0) return seg;
    return seg.length > 3 ? `${seg.slice(0, 3)}...` : seg;
  });
  const query = parsed.search ? '?****' : '';
  return `${parsed.protocol}//${parsed.host}/${masked.join('/')}${query}`;
}

export function gateViolationSignature(record) {
  const zones = (record?.freezeZones || [])
    .filter((z) => z && z.violated)
    .map((z) => `zone:${z.id || z.label}`);
  const pins = (record?.pins || [])
    .filter((p) => p && !p.resolved && p.severity === 'blocker')
    .map((p) => `pin:${p.id}`);
  return [...zones, ...pins].sort().join('|');
}

const escapeMarkup = (text) =>
  String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function normalizeAlertContext({ issueKey, summary, gate, violatedZones, siteUrl, isTest = false } = {}) {
  const key = String(issueKey || 'Unknown issue');
  const zones = (Array.isArray(violatedZones) ? violatedZones : []).slice(0, 20).map((z) => ({
    label: String(z?.label || 'Lock Box'),
    driftPct: Number(z?.driftPct || 0)
  }));
  const allowed = Boolean(gate?.allowed);
  const statusText = allowed ? 'Cleared' : 'Blocked';
  const gateSummary = String(gate?.summary || (allowed ? 'Cleared.' : 'Blocked.'));
  const blockerPins = Number(gate?.blockerPinCount || 0);
  const title = `${isTest ? '[Test] ' : ''}PROOFLOCK ${statusText}: ${key}`;
  const issueUrl =
    typeof siteUrl === 'string' && /^https:\/\//i.test(siteUrl)
      ? `${siteUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`
      : null;
  const zoneLines = zones.map((z) => `${z.label} (${z.driftPct.toFixed(1)}% drift)`);
  return { key, summary, zones, allowed, statusText, gateSummary, blockerPins, title, issueUrl, zoneLines };
}

export function buildSlackPayload(input = {}) {
  const { key, summary, zones, statusText, gateSummary, blockerPins, title, issueUrl, zoneLines } =
    normalizeAlertContext(input);
  const issueRef = issueUrl ? `<${issueUrl}|${escapeMarkup(key)}>` : escapeMarkup(key);
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: title.slice(0, 150), emoji: false } },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Issue*\n${issueRef}` },
        { type: 'mrkdwn', text: `*Gate*\n${statusText}` },
        { type: 'mrkdwn', text: `*Lock Box violations*\n${zones.length}` },
        { type: 'mrkdwn', text: `*Open blocker pins*\n${blockerPins}` }
      ]
    }
  ];
  if (summary) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Summary*\n${escapeMarkup(summary).slice(0, 500)}` }
    });
  }
  if (zoneLines.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Violated Lock Boxes*\n${zoneLines.map((l) => `- ${escapeMarkup(l)}`).join('\n')}`.slice(0, 3000)
      }
    });
  }
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: escapeMarkup(gateSummary).slice(0, 3000) }]
  });
  return { text: `${title} - ${gateSummary}`.slice(0, 3000), blocks };
}

export function buildTeamsPayload(input = {}) {
  const { key, summary, zones, allowed, statusText, gateSummary, blockerPins, title, issueUrl, zoneLines } =
    normalizeAlertContext(input);
  const body = [
    {
      type: 'TextBlock',
      text: title,
      weight: 'Bolder',
      size: 'Medium',
      color: allowed ? 'Good' : 'Attention',
      wrap: true
    },
    {
      type: 'FactSet',
      facts: [
        { title: 'Issue', value: key },
        ...(summary ? [{ title: 'Summary', value: String(summary).slice(0, 500) }] : []),
        { title: 'Gate', value: statusText },
        { title: 'Lock Box violations', value: String(zones.length) },
        { title: 'Open blocker pins', value: String(blockerPins) }
      ]
    }
  ];
  if (zoneLines.length > 0) {
    body.push({ type: 'TextBlock', text: 'Violated Lock Boxes', weight: 'Bolder', wrap: true });
    body.push({ type: 'TextBlock', text: zoneLines.map((l) => `- ${l}`).join('\n'), wrap: true });
  }
  body.push({ type: 'TextBlock', text: gateSummary, isSubtle: true, wrap: true });
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body,
          ...(issueUrl ? { actions: [{ type: 'Action.OpenUrl', title: 'Open in Jira', url: issueUrl }] } : {})
        }
      }
    ]
  };
}

export function buildGchatPayload(input = {}) {
  const { key, summary, zones, statusText, gateSummary, blockerPins, title, issueUrl, zoneLines } =
    normalizeAlertContext(input);
  const fact = (topLabel, text) => ({ decoratedText: { topLabel, text: escapeMarkup(text) } });
  const sections = [
    {
      widgets: [
        fact('Issue', key),
        ...(summary ? [fact('Summary', String(summary).slice(0, 500))] : []),
        fact('Gate', statusText),
        fact('Lock Box violations', String(zones.length)),
        fact('Open blocker pins', String(blockerPins))
      ]
    }
  ];
  if (zoneLines.length > 0) {
    sections.push({
      header: 'Violated Lock Boxes',
      widgets: [{ textParagraph: { text: zoneLines.map((l) => `- ${escapeMarkup(l)}`).join('<br>') } }]
    });
  }
  const footer = [{ textParagraph: { text: escapeMarkup(gateSummary).slice(0, 3000) } }];
  if (issueUrl) {
    footer.push({
      buttonList: { buttons: [{ text: 'Open in Jira', onClick: { openLink: { url: issueUrl } } }] }
    });
  }
  sections.push({ widgets: footer });
  return {
    text: `${title} - ${gateSummary}`.slice(0, 3000),
    cardsV2: [
      {
        cardId: 'prooflock-gate-alert',
        card: {
          header: { title: title.slice(0, 200), subtitle: statusText },
          sections
        }
      }
    ]
  };
}

export function buildAlertPayload(input = {}) {
  switch (input.provider) {
    case 'slack':
      return buildSlackPayload(input);
    case 'teams':
      return buildTeamsPayload(input);
    case 'gchat':
      return buildGchatPayload(input);
    default:
      throw new Error(`Unsupported webhook provider: ${input.provider}`);
  }
}

export function hashAuditEntry(prevHash, entry) {
  const prev = prevHash ?? 'GENESIS';
  const payload = `${prev}|${entry?.at ?? ''}|${entry?.action ?? ''}|${entry?.actor ?? ''}|${entry?.detail ?? ''}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function appendHashedAuditEntry(auditLog, { action, actor, detail, at } = {}) {
  const list = Array.isArray(auditLog) ? auditLog : [];
  const prevHash =
    list.length > 0 && typeof list[0]?.entryHash === 'string' && list[0].entryHash.length > 0
      ? list[0].entryHash
      : 'GENESIS';
  const entry = {
    at: at || new Date().toISOString(),
    actor: actor || 'System',
    action: action || 'UPDATE',
    detail: detail || '',
    prevHash
  };
  entry.entryHash = hashAuditEntry(prevHash, entry);
  return [entry, ...list].slice(0, 50);
}

export function verifyAuditChain(auditLog) {
  if (!Array.isArray(auditLog) || auditLog.length === 0) {
    return { valid: true, count: 0, brokenIndex: null };
  }
  const n = auditLog.length;
  for (let i = 0; i < n; i += 1) {
    const entry = auditLog[i];
    if (!entry || typeof entry !== 'object') {
      return { valid: false, count: n, brokenIndex: i };
    }
    const hasEntryHash = typeof entry.entryHash === 'string' && entry.entryHash.length > 0;
    const hasPrevHash = typeof entry.prevHash === 'string' && entry.prevHash.length > 0;
    if (!hasEntryHash && !hasPrevHash) {
      continue;
    }
    if (!hasEntryHash || !hasPrevHash) {
      return { valid: false, count: n, brokenIndex: i };
    }
    const expectedHash = hashAuditEntry(entry.prevHash, entry);
    if (entry.entryHash !== expectedHash) {
      return { valid: false, count: n, brokenIndex: i };
    }
    if (i + 1 < n) {
      const older = auditLog[i + 1];
      const olderHasHash = older && typeof older.entryHash === 'string' && older.entryHash.length > 0;
      if (olderHasHash) {
        if (entry.prevHash !== older.entryHash) {
          return { valid: false, count: n, brokenIndex: i };
        }
      } else if (entry.prevHash !== 'GENESIS') {
        return { valid: false, count: n, brokenIndex: i };
      }
    }
  }
  return { valid: true, count: n, brokenIndex: null };
}
