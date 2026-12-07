// Pure backend helpers (zero Forge runtime dependencies so they are directly unit-testable)
import crypto from 'node:crypto';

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
    mime.startsWith('image/') ||
    /\.(png|jpg|jpeg|webp|gif)$/i.test(name) ||
    isPdfAttachment(att)
  );
}

export function getProofAttachmentKind(att) {
  return isPdfAttachment(att) ? 'pdf' : 'image';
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
      // fontSize is optional (the Figma plugin sends the exact px size of each text layer).
      // Keep it only when it is a real positive number, so the legibility rule never
      // fires on junk input such as "8px", null, or a negative value.
      if (typeof b.fontSize === 'number' && Number.isFinite(b.fontSize) && b.fontSize > 0) {
        block.fontSize = Number(b.fontSize.toFixed(2));
      }
      return block;
    });
}

// Legal copy must stay legible: any disclaimer-like text layer smaller than this is a blocker.
export const MIN_DISCLAIMER_FONT_PX = 11;
const DISCLAIMER_TEXT_RX = /disclaimer|terms|\bAPR\b|FDIC|subject\s+to\s+approval/i;

// Returns one Compliance Blocker finding per disclaimer block whose known fontSize is below
// 11px. Blocks without a fontSize (e.g. PDF/OCR extraction) are skipped, because we cannot
// measure them. Each finding is pinned at the block's own (xPct, yPct) on the proof.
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
      source: 'Brand & Regulatory Compliance Guide §4.3',
      matchedText: `Disclaimer font size is ${b.fontSize}px, below the ${MIN_DISCLAIMER_FONT_PX}px minimum legibility rule`,
      fullBlockText: b.text,
      suggestion: `Increase the disclaimer text to at least ${MIN_DISCLAIMER_FONT_PX}px.`,
      xPct: b.xPct,
      yPct: b.yPct
    }));
}

// Clamp a percentage to 0-100 (1 decimal). Only non-numeric input falls back to 50 (center),
// so a block that sits exactly on the left/top edge (0) keeps its real position.
function clampPct(value) {
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n)) return 50;
  return Number(Math.max(0, Math.min(100, n)).toFixed(1));
}

export function extractAddedAttachmentNames(changelogItems) {
  if (!Array.isArray(changelogItems)) return [];
  return changelogItems
    .filter(
      (item) =>
        item &&
        item.field === 'Attachment' &&
        typeof item.toString === 'string' &&
        item.toString.trim().length > 0
    )
    .map((item) => item.toString.trim());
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
    id: id || `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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

// 3 MB raw becomes ~4 MB once base64-encoded, which keeps the whole JSON request safely
// inside Forge's 5 MB webtrigger payload ceiling.
export const MAX_INGEST_BYTES = 3 * 1024 * 1024;

const INGEST_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

const ALLOWED_INGEST_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'application/pdf'
]);

const ISSUE_KEY_RX = /^[A-Z][A-Z0-9_]*-\d+$/;

function bearerToken(authHeader) {
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof rawAuth !== 'string') return '';
  const bearerMatch = rawAuth.trim().match(/^Bearer\s+(.+)$/i);
  return bearerMatch ? bearerMatch[1].trim() : '';
}

// Returns the upper-cased issue key, or '' when it is not a valid Jira key.
function normalizeIssueKey(value) {
  const key = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return ISSUE_KEY_RX.test(key) ? key : '';
}

// Strips any directory part and header-injection characters (quotes, CR/LF, NUL).
function sanitizeIngestFilename(value) {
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

// Step 1 of ingest (runs BEFORE any file validation): parse the body and extract the
// credentials. Returns 401 for a missing token or an invalid issueKey, so an
// unauthenticated caller learns nothing about which file fields are wrong.
// Only a body that is not a JSON object returns 400, because there is no token to read.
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

// Step 2 of ingest (call ONLY after the token is verified): validate the file fields of an
// already-parsed body object.
export function validateIngestFile(parsed) {
  const sanitizedFilename = sanitizeIngestFilename(parsed.filename);
  if (!sanitizedFilename) {
    return { ok: false, status: 400, error: 'filename is required.' };
  }

  const extMatch = sanitizedFilename.toLowerCase().match(/\.(png|jpe?g|webp|pdf)$/);
  const extMime = extMatch ? INGEST_MIME_BY_EXT[`.${extMatch[1]}`] : null;
  const rawMime = typeof parsed.mimeType === 'string' ? parsed.mimeType.trim().toLowerCase() : '';
  let resolvedMime = '';

  if (rawMime) {
    if (!ALLOWED_INGEST_MIMES.has(rawMime)) {
      return {
        ok: false,
        status: 400,
        error: 'Unsupported mimeType. Allowed: image/png, image/jpeg, image/webp, application/pdf.'
      };
    }
    resolvedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  } else if (extMime) {
    resolvedMime = extMime;
  } else {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported file type. Allowed extensions: .png, .jpg, .jpeg, .webp, .pdf.'
    };
  }

  if (extMime && resolvedMime !== extMime) {
    return {
      ok: false,
      status: 400,
      error: `filename extension (${extMime}) does not match mimeType (${resolvedMime}).`
    };
  }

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
      filename: sanitizedFilename,
      mimeType: resolvedMime,
      buffer,
      sizeBytes: buffer.length,
      source,
      copyBlocks
    }
  };
}

// Convenience wrapper: both steps in order (auth first, then file validation).
// The webtrigger runs the steps separately so it can verify the token in between.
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

// ---------------------------------------------------------------------------
// Raw binary ingest (Zapier, Make, n8n, Power Automate, CI pipelines, cloud drives)
// ---------------------------------------------------------------------------
// The file bytes are the whole request body and the metadata travels in headers:
//   Content-Type: image/png | image/jpeg | image/webp | image/gif | application/pdf
//   Authorization: Bearer <token>  (or X-ProofLock-Token: <token>)
//   X-ProofLock-Issue: MKT-1
//   X-ProofLock-Filename: campaign_v2.png   (optional, defaults to proof_upload.<ext>)
//   X-ProofLock-Source: zapier              (optional, defaults to binary-webhook)

const RAW_INGEST_EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf'
};

const RAW_INGEST_MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf'
};

/**
 * Returns the normalized mime type when the Content-Type header selects raw binary mode
 * (parameters such as "; charset=binary" are ignored), or '' for JSON / anything else.
 */
export function getRawIngestMime(contentType) {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  const mime = String(raw || '').split(';')[0].trim().toLowerCase();
  const normalized = mime === 'image/jpg' ? 'image/jpeg' : mime;
  return RAW_INGEST_EXT_BY_MIME[normalized] ? normalized : '';
}

/**
 * Step 1 of raw binary ingest (runs BEFORE the body is touched): read the token and issue
 * key from headers. Any problem is a 401, the same as the JSON path.
 */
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

// Converts any webtrigger body shape to a Buffer: Buffer / Uint8Array / ArrayBuffer as-is,
// a string flagged isBase64Encoded is base64-decoded, any other string is read as latin1
// (one byte per char, which is how binary bodies arrive as JS strings).
function rawBodyToBuffer(body, isBase64Encoded) {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === 'string') {
    return Buffer.from(body, isBase64Encoded ? 'base64' : 'latin1');
  }
  return Buffer.alloc(0);
}

/**
 * Step 2 of raw binary ingest (call ONLY after the token is verified): decode the body,
 * enforce the 3 MB limit, and resolve filename + source from headers.
 * `mimeType` must come from getRawIngestMime().
 */
export function validateRawIngestFile({ body, isBase64Encoded, mimeType, filename, source } = {}) {
  const ext = RAW_INGEST_EXT_BY_MIME[mimeType];
  if (!ext) {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported Content-Type. Allowed: image/png, image/jpeg, image/webp, image/gif, application/pdf.'
    };
  }

  let resolvedFilename = sanitizeIngestFilename(Array.isArray(filename) ? filename[0] : filename);
  if (!resolvedFilename) resolvedFilename = `proof_upload.${ext}`;
  const extMatch = resolvedFilename.toLowerCase().match(/\.([a-z0-9]+)$/);
  const extMime = extMatch ? RAW_INGEST_MIME_BY_EXT[extMatch[1]] : null;
  if (extMime && extMime !== mimeType) {
    return {
      ok: false,
      status: 400,
      error: `X-ProofLock-Filename extension (${extMime}) does not match Content-Type (${mimeType}).`
    };
  }
  // Jira and the Light-Table pick the viewer from the extension, so always end with a real one.
  if (!extMime) resolvedFilename = `${resolvedFilename.slice(0, 175)}.${ext}`;

  const buffer = rawBodyToBuffer(body, isBase64Encoded);
  if (buffer.length === 0) {
    return { ok: false, status: 400, error: 'Request body is empty. Send the file bytes as the body.' };
  }
  if (buffer.length > MAX_INGEST_BYTES) {
    return { ok: false, status: 413, error: 'Attachment exceeds maximum allowed size of 3 MB.' };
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

// ---------------------------------------------------------------------------
// Slack / Microsoft Teams / Google Chat incoming webhook helpers
// ---------------------------------------------------------------------------

// Hostname rules for the ONLY webhook targets the app may call. These mirror the
// permissions.external.fetch.backend allowlist in manifest.yml. Matching on the parsed
// hostname (not on the raw string) means tricks such as "https://evil.com#hooks.slack.com",
// "https://hooks.slack.com@evil.com" or IP addresses can never pass.
const TEAMS_HOST_RX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:webhook\.office\.com|logic\.azure\.com)$/;

/**
 * Strictly validates a Slack, Microsoft Teams, or Google Chat incoming webhook URL.
 * Returns { ok: true, provider: 'slack' | 'teams' | 'gchat', url } with the normalized URL,
 * or { ok: false, error } for anything else (http, localhost, IPs, other hosts, junk).
 */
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
  // Credentials or a custom port in the URL are never part of a real Slack/Teams webhook.
  if (parsed.username || parsed.password) return fail('Webhook URL must not contain credentials.');
  if (parsed.port) return fail('Webhook URL must not use a custom port.');

  const host = parsed.hostname.toLowerCase();
  if (host === 'hooks.slack.com') {
    // Real format: /services/T.../B.../<secret>. Require at least one segment after /services/.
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
    // Real format: /v1/spaces/<SPACE>/messages?key=...&token=...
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

/**
 * Masks the secret parts of a webhook URL for display.
 * The first path segment stays readable, middle segments keep 3 characters, the last
 * segment (the signing secret on Slack/Teams) and any query string (Logic Apps "sig=") are hidden.
 * Example: https://hooks.slack.com/services/T00.../B00.../****
 * Google Chat keeps its readable path shape and masks each query value:
 * https://chat.googleapis.com/v1/spaces/AAA.../messages?key=****&token=****
 */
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

/**
 * Stable fingerprint of WHY a proof is blocked: the violated Lock Boxes plus open blocker pins.
 * Returns '' when nothing is violated, so callers can tell "clean" from "blocked" and only alert
 * when the fingerprint changes (no duplicate alerts for the same problem).
 */
export function gateViolationSignature(record) {
  const zones = (record?.freezeZones || [])
    .filter((z) => z && z.violated)
    .map((z) => `zone:${z.id || z.label}`);
  const pins = (record?.pins || [])
    .filter((p) => p && !p.resolved && p.severity === 'blocker')
    .map((p) => `pin:${p.id}`);
  return [...zones, ...pins].sort().join('|');
}

// Slack mrkdwn and Google Chat card text both treat &, < and > as control characters.
const escapeMarkup = (text) =>
  String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Builds the JSON body for a gate alert.
 * - provider 'slack': Slack Block Kit (header, fields, violated Lock Boxes, summary).
 * - provider 'teams': Adaptive Card wrapped in a "message" attachment. This shape is accepted by
 *   both classic Teams incoming webhooks (*.webhook.office.com) and Teams Workflows (*.logic.azure.com).
 * - provider 'gchat': Google Chat Cards v2 message ({ text, cardsV2 }).
 */
export function buildAlertPayload({
  provider,
  issueKey,
  summary,
  gate,
  violatedZones,
  siteUrl,
  isTest = false
} = {}) {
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

  if (provider === 'slack') {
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

  if (provider === 'teams') {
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

  if (provider === 'gchat') {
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

  throw new Error(`Unsupported webhook provider: ${provider}`);
}
