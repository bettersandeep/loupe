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

  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  let token = '';
  if (typeof rawAuth === 'string') {
    const bearerMatch = rawAuth.trim().match(/^Bearer\s+(.+)$/i);
    if (bearerMatch) {
      token = bearerMatch[1].trim();
    }
  }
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

  const rawIssueKey = typeof parsed.issueKey === 'string' ? parsed.issueKey.trim().toUpperCase() : '';
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(rawIssueKey)) {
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
  const rawFilename = typeof parsed.filename === 'string' ? parsed.filename.trim() : '';
  const sanitizedFilename = rawFilename
    .replace(/^.*[\\/]/, '')
    .replace(/["\r\n\0]/g, '_')
    .slice(0, 180);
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
// Slack / Microsoft Teams incoming webhook helpers
// ---------------------------------------------------------------------------

// Hostname rules for the ONLY webhook targets the app may call. These mirror the
// permissions.external.fetch.backend allowlist in manifest.yml. Matching on the parsed
// hostname (not on the raw string) means tricks such as "https://evil.com#hooks.slack.com",
// "https://hooks.slack.com@evil.com" or IP addresses can never pass.
const TEAMS_HOST_RX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:webhook\.office\.com|logic\.azure\.com)$/;

/**
 * Strictly validates a Slack or Microsoft Teams incoming webhook URL.
 * Returns { ok: true, provider: 'slack' | 'teams', url } with the normalized URL,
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
  return fail(
    'Only Slack (https://hooks.slack.com/services/...) and Microsoft Teams (*.webhook.office.com or *.logic.azure.com) webhook URLs are allowed.'
  );
}

/**
 * Masks the secret parts of a webhook URL for display.
 * The first path segment stays readable, middle segments keep 3 characters, the last
 * segment (the signing secret on Slack/Teams) and any query string (Logic Apps "sig=") are hidden.
 * Example: https://hooks.slack.com/services/T00.../B00.../****
 */
export function maskWebhookUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch {
    return '';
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

// Slack mrkdwn treats &, < and > as control characters.
const slackEscape = (text) =>
  String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Builds the JSON body for a gate alert.
 * - provider 'slack': Slack Block Kit (header, fields, violated Lock Boxes, summary).
 * - provider 'teams': Adaptive Card wrapped in a "message" attachment. This shape is accepted by
 *   both classic Teams incoming webhooks (*.webhook.office.com) and Teams Workflows (*.logic.azure.com).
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
    const issueRef = issueUrl ? `<${issueUrl}|${slackEscape(key)}>` : slackEscape(key);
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
        text: { type: 'mrkdwn', text: `*Summary*\n${slackEscape(summary).slice(0, 500)}` }
      });
    }
    if (zoneLines.length > 0) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Violated Lock Boxes*\n${zoneLines.map((l) => `- ${slackEscape(l)}`).join('\n')}`.slice(0, 3000)
        }
      });
    }
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: slackEscape(gateSummary).slice(0, 3000) }]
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

  throw new Error(`Unsupported webhook provider: ${provider}`);
}
