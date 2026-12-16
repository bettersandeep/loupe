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
    // A Lock Box must sit fully inside the proof. The small epsilon absorbs float rounding such as 10.1 + 89.9.
    if (z.xPct !== undefined && z.wPct !== undefined && z.xPct + z.wPct > 100 + 1e-9) {
      throw new Error(`freezeZone ${z.id} extends past the right edge (xPct + wPct > 100)`);
    }
    if (z.yPct !== undefined && z.hPct !== undefined && z.yPct + z.hPct > 100 + 1e-9) {
      throw new Error(`freezeZone ${z.id} extends past the bottom edge (yPct + hPct > 100)`);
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
      page,
      driftPct: Number.isFinite(Number(z.driftPct)) ? Number(z.driftPct) : 0,
      violated: Boolean(z.violated)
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

// Deterministic paraphrase rules for financial and advertising claims.
// They catch reworded banned claims that exact-term rules miss, with zero external calls.
// ponytail: hand-written phrase list; extend the list when reviewers report a missed paraphrase.
export const SEMANTIC_RULES_SOURCE = 'Semantic Paraphrase Rules';
export const PARAPHRASED_CLAIM_RULES = [
  {
    id: 'semantic-no-interest-forever',
    name: 'Paraphrased Permanent No-Interest Claim',
    pattern: /\bnever\s+(?:pay|be\s+charged)\s+(?:any\s+)?interest\b|\bno\s+interest,?\s+ever\b|\binterest[- ]free\s+(?:forever|for\s+life)\b|\b(?:zero|no)\s+interest\s+(?:forever|for\s+life|permanently)\b|(?<![\d.])0%\s*(?:apr|interest)?\s*(?:for\s+life|permanently|for\s+all\s+time)\b|\blifetime\s+0%/i,
    suggestion: 'State the real introductory period and the variable APR that applies after it.'
  },
  {
    id: 'semantic-no-risk',
    name: 'Paraphrased Risk-Free Claim',
    pattern: /\b(?:100\s*%|100\s+percent|one\s+hundred\s+percent)\s+(?:safe|secure|risk[- ]?free)\b|\bno\s+risk\s+(?:at\s+all|whatsoever)\b|\bwithout\s+any\s+risk\b|\bcan(?:no|')t\s+lose\b|\bnothing\s+to\s+lose\b|\bzero\s+(?:chance|possibility)\s+of\s+(?:loss|losing)\b/i,
    suggestion: 'Remove absolute safety claims and describe the risks and terms factually.'
  },
  {
    id: 'semantic-assured-approval',
    name: 'Paraphrased Guaranteed Approval Claim',
    pattern: /\b(?:everyone|anyone|all\s+applicants)\s+(?:is|are|gets?|will\s+be)\s+approved\b|\bapproval\s+(?:is\s+)?(?:assured|certain|promised)\b|\bno\s+credit\s+check\b|\bwe\s+promise\s+(?:you(?:'ll|\s+will)\s+)?(?:be\s+|get\s+)?approv/i,
    suggestion: 'Approval depends on a credit review. Use "Subject to credit approval."'
  },
  {
    id: 'semantic-free-forever',
    name: 'Paraphrased Free-Forever Claim',
    pattern: /\bnever\s+pay\s+(?:a|any)\s+(?:fee|dime|cent)\b|\bno\s+fees?,?\s+ever\b|\bfree\s+for\s+life\b|\bfree\s+money\b/i,
    suggestion: 'List the fees that apply and the period of any fee waiver.'
  }
];

// Returns the first paraphrased-claim rule that matches the text, or null.
export function findParaphrasedClaim(text) {
  const normalized = String(text || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
  for (const rule of PARAPHRASED_CLAIM_RULES) {
    const match = normalized.match(rule.pattern);
    if (match) {
      return { ruleId: rule.id, ruleName: rule.name, matchedText: match[0], suggestion: rule.suggestion };
    }
  }
  return null;
}

// A new proof version voids any earlier approval, so every upload path clears all approval fields.
// The signed certificate goes too: it certifies a proof that is no longer the current one.
export function clearApprovalFields(record) {
  record.approvedAt = null;
  record.approvedBy = null;
  record.approvedByAccountId = null;
  record.approvedSha256 = null;
  record.approvedFingerprint = null;
  record.approvedAuditHead = null;
  record.certificate = null;
  return record;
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
  return [entry, ...list].slice(0, AUDIT_LOG_CAP);
}

// ponytail: one KVS value holds the whole log; at ~300 bytes per entry, 500 entries stay under the 240 KB KVS value limit.
// Move old entries to their own KVS keys if records ever need more history.
export const AUDIT_LOG_CAP = 500;

// Returns the entryHash of the first hashed entry of the chain (the one whose prevHash is GENESIS), or null.
// The record keeps this value as an anchor, so a later check can tell a complete chain from a cut one.
export function findAuditGenesisHash(auditLog) {
  const list = Array.isArray(auditLog) ? auditLog : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = list[i];
    if (entry?.prevHash === 'GENESIS' && typeof entry.entryHash === 'string' && entry.entryHash.length > 0) {
      return entry.entryHash;
    }
  }
  return null;
}

// Verifies the record's audit log together with its stored genesis anchor.
export function verifyRecordAuditChain(record) {
  return verifyAuditChain(record?.auditLog, { genesisHash: record?.auditGenesisHash || null });
}

// The audit log is stored newest first (index 0 is the newest entry).
// Unhashed legacy entries are allowed only as the oldest tail, from before hashing existed.
// An unhashed entry that is newer than a hashed entry is an unsigned insert, so the chain fails at that entry.
// With a genesisHash anchor, the anchored entry must still be in the log unless the log is full (the cap dropped it).
// A short log without its anchor had its oldest entries deleted.
export function verifyAuditChain(auditLog, { genesisHash = null } = {}) {
  if (!Array.isArray(auditLog) || auditLog.length === 0) {
    if (genesisHash) {
      return { valid: false, count: 0, brokenIndex: 0 };
    }
    return { valid: true, count: 0, brokenIndex: null };
  }
  const n = auditLog.length;
  let newestUnhashedIndex = null;
  for (let i = 0; i < n; i += 1) {
    const entry = auditLog[i];
    if (!entry || typeof entry !== 'object') {
      return { valid: false, count: n, brokenIndex: i };
    }
    const hasEntryHash = typeof entry.entryHash === 'string' && entry.entryHash.length > 0;
    const hasPrevHash = typeof entry.prevHash === 'string' && entry.prevHash.length > 0;
    if (!hasEntryHash && !hasPrevHash) {
      if (newestUnhashedIndex === null) {
        newestUnhashedIndex = i;
      }
      continue;
    }
    if (newestUnhashedIndex !== null) {
      return { valid: false, count: n, brokenIndex: newestUnhashedIndex };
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
  if (genesisHash && n < AUDIT_LOG_CAP) {
    let anchorFound = false;
    for (const entry of auditLog) {
      if (entry?.entryHash === genesisHash) {
        anchorFound = true;
        break;
      }
    }
    if (!anchorFound) {
      return { valid: false, count: n, brokenIndex: n - 1 };
    }
  }
  return { valid: true, count: n, brokenIndex: null };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// JSON with sorted object keys and no whitespace, so the same data always gives the same bytes.
// scripts/verify-certificate.mjs has a copy of this function: keep both the same.
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      parts.push(canonicalJson(item));
    }
    return `[${parts.join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// The parts of a record that an approval covers, besides the proof bytes and the audit head.
// Drift results are left out: they are measurements, and a violated Lock Box already blocks the gate.
export function collectFingerprintInputs(record) {
  const freezeZones = [];
  for (const zone of record?.freezeZones || []) {
    freezeZones.push({
      id: String(zone.id),
      label: String(zone.label || ''),
      page: zone.page ?? 1,
      xPct: zone.xPct ?? null,
      yPct: zone.yPct ?? null,
      wPct: zone.wPct ?? null,
      hPct: zone.hPct ?? null,
      tolerancePct: zone.tolerancePct ?? 1.5
    });
  }
  freezeZones.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const openBlockerPinIds = [];
  for (const pin of record?.pins || []) {
    if (!pin.resolved && pin.severity === 'blocker') {
      openBlockerPinIds.push(String(pin.id));
    }
  }
  openBlockerPinIds.sort();
  return { freezeZones, openBlockerPinIds };
}

// Two-phase proof fingerprint: SHA-256 over the proof bytes hash, the Lock Boxes, the open blocker pins,
// and the audit chain head at approval time. scripts/verify-certificate.mjs recomputes it offline.
export function computeProofFingerprint({ activeAttachmentSha256, freezeZones, openBlockerPinIds, auditHeadHash }) {
  return sha256Hex(
    canonicalJson({
      version: 1,
      activeAttachmentSha256: activeAttachmentSha256 || null,
      freezeZones: freezeZones || [],
      openBlockerPinIds: openBlockerPinIds || [],
      auditHeadHash: auditHeadHash || 'GENESIS'
    })
  );
}

// Phase two of the two-phase check. Phase one stored approvedFingerprint at approval.
// Returns null when the approval still covers the current proof, or the reason it does not.
export function findFingerprintMismatch(record, liveSha256) {
  if (!record?.approvedFingerprint || !record?.approvedAuditHead) {
    return 'the approval has no proof fingerprint. Re-approve the current proof';
  }
  let headInChain = record.approvedAuditHead === 'GENESIS';
  for (const entry of record.auditLog || []) {
    if (entry?.entryHash === record.approvedAuditHead) {
      headInChain = true;
      break;
    }
  }
  if (!headInChain) {
    return 'the audit entry that the approval is bound to is no longer in the audit log. Re-approve the current proof';
  }
  const currentFingerprint = computeProofFingerprint({
    activeAttachmentSha256: liveSha256,
    ...collectFingerprintInputs(record),
    auditHeadHash: record.approvedAuditHead
  });
  if (currentFingerprint !== record.approvedFingerprint) {
    return 'the proof, its Lock Boxes, or its blocker pins changed after approval (fingerprint mismatch). Re-approve the current proof';
  }
  return null;
}

export const CERTIFICATE_FORMAT = 'prooflock-certificate/v1';

// The signed part of the certificate. Everything a verifier needs is inside, except the audit trail,
// which is checked against the signed auditChainHead.
export function buildCertificatePayload(issueKey, record, { strictSod, issuedAt }) {
  const inputs = collectFingerprintInputs(record);
  const lockBoxResults = [];
  for (const zone of record.freezeZones || []) {
    lockBoxResults.push({
      id: String(zone.id),
      label: String(zone.label || ''),
      driftPct: Number(zone.driftPct || 0),
      tolerancePct: Number(zone.tolerancePct ?? 1.5),
      violated: Boolean(zone.violated)
    });
  }
  const auditChainHead = record.auditLog?.[0]?.entryHash || null;
  const verifiableAuditTrail = auditChainHead
    ? certificateAuditTrail(record.auditLog, auditChainHead)
    : [];
  return {
    format: CERTIFICATE_FORMAT,
    issueKey,
    activeAttachmentId: record.activeAttachmentId ? String(record.activeAttachmentId) : null,
    activeAttachmentSha256: record.approvedSha256 || null,
    proofFingerprint: record.approvedFingerprint,
    fingerprintInputs: {
      freezeZones: inputs.freezeZones,
      openBlockerPinIds: inputs.openBlockerPinIds,
      auditHeadHash: record.approvedAuditHead
    },
    auditChainHead,
    auditChainCount: verifiableAuditTrail.length,
    lockBoxResults,
    approvedAt: record.approvedAt,
    approvedBy: record.approvedBy,
    approvedByAccountId: record.approvedByAccountId || null,
    strictSod: Boolean(strictSod),
    issuedAt,
    verifierMetadata: {
      hashAlgorithm: 'SHA-256',
      signatureAlgorithm: 'Ed25519',
      canonicalization: 'JSON with sorted object keys and no whitespace',
      auditEntryHash: 'sha256(prevHash|at|action|actor|detail)',
      verifyCommand: 'node scripts/verify-certificate.mjs <certificate.json> [proof-file]'
    }
  };
}

export function signCertificatePayload(payload, privateKeyPem) {
  return crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKeyPem).toString('base64');
}

export function verifyCertificateSignature(certificate) {
  try {
    if (!certificate?.payload || !certificate?.signature) return false;
    if (certificate.signature.algorithm !== 'Ed25519') return false;
    if (
      typeof certificate.signature.publicKeyPem !== 'string' ||
      typeof certificate.signature.value !== 'string' ||
      certificate.signature.value.length === 0
    ) {
      return false;
    }
    const keyObj = crypto.createPublicKey(certificate.signature.publicKeyPem);
    if (keyObj.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(
      null,
      Buffer.from(canonicalJson(certificate.payload), 'utf8'),
      keyObj,
      Buffer.from(certificate.signature.value, 'base64')
    );
  } catch {
    return false;
  }
}

// The hashed audit entries from the certificate head down to the oldest retained entry.
// Legacy unhashed entries end the trail: they cannot be verified offline.
export function certificateAuditTrail(auditLog, headHash) {
  const list = Array.isArray(auditLog) ? auditLog : [];
  let startIndex = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.entryHash === headHash) {
      startIndex = i;
      break;
    }
  }
  if (startIndex === -1) return [];
  const trail = [];
  for (let i = startIndex; i < list.length; i += 1) {
    const entry = list[i];
    if (typeof entry?.entryHash !== 'string' || typeof entry?.prevHash !== 'string') break;
    trail.push({
      at: entry.at,
      actor: entry.actor,
      action: entry.action,
      detail: entry.detail,
      prevHash: entry.prevHash,
      entryHash: entry.entryHash
    });
  }
  return trail;
}

// The downloadable certificate: signed payload, signature, and the audit trail that proves the signed head.
export function buildCertificateBundle(record) {
  if (!record?.certificate?.payload || !record?.certificate?.signature) return null;
  return {
    ...record.certificate,
    auditTrail: certificateAuditTrail(record.auditLog, record.certificate.payload.auditChainHead)
  };
}

function adfLabelValueItem(label, value) {
  return {
    type: 'listItem',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: `${label}: `, marks: [{ type: 'strong' }] },
          { type: 'text', text: String(value ?? 'none') || 'none', marks: [{ type: 'code' }] }
        ]
      }
    ]
  };
}

// The Jira comment that approve-proof-cert writes on the issue.
export function buildApprovalCommentAdf({ issueKey, approvedBy, approvedAt, sha256, fingerprint, lockBoxCount, auditChainHead }) {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'heading',
        attrs: { level: 3 },
        content: [{ type: 'text', text: `PROOFLOCK approval certificate for ${issueKey}` }]
      },
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: `Publish Gate cleared: ${lockBoxCount} Lock Box(es) verified, 0 violations, and 0 open blocker pins. Verify offline with scripts/verify-certificate.mjs.`
          }
        ]
      },
      {
        type: 'bulletList',
        content: [
          adfLabelValueItem('Approved by', approvedBy),
          adfLabelValueItem('Approved at', approvedAt),
          adfLabelValueItem('Proof SHA-256', sha256),
          adfLabelValueItem('Proof fingerprint', fingerprint),
          adfLabelValueItem('Audit chain head', auditChainHead)
        ]
      }
    ]
  };
}
