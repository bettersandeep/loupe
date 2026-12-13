import {
  getIngestToken,
  loadProofRecord,
  saveCopyLayer,
  saveProofRecord,
  trackIngestedAttachmentIds,
  uploadJiraAttachment
} from './storage';
import {
  normalizeProofMime,
  parseIngestAuth,
  parseRawIngestAuth,
  validateIngestFile,
  validateRawIngestFile,
  verifyIngestToken
} from './proofHelpers';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ['*'],
  'Access-Control-Allow-Headers': [
    'Content-Type, Authorization, X-ProofLock-Token, X-ProofLock-Issue, X-ProofLock-Filename, X-ProofLock-Source'
  ],
  'Access-Control-Allow-Methods': ['POST, OPTIONS']
};

function jsonResponse(statusCode, payload, statusText) {
  return {
    statusCode,
    ...(statusText ? { statusText } : {}),
    headers: {
      ...CORS_HEADERS,
      'Content-Type': ['application/json']
    },
    body: JSON.stringify(payload)
  };
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] || '') : String(v || '');
    }
  }
  return '';
}

export async function handler(req) {
  const method = String(req?.method || 'POST').toUpperCase();
  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      statusText: 'No Content',
      headers: CORS_HEADERS,
      body: ''
    };
  }
  if (method !== 'POST') {
    return jsonResponse(
      405,
      { ok: false, error: 'Method not allowed. Use POST.' },
      'Method Not Allowed'
    );
  }

  try {
    const headers = req?.headers;
    const rawMime = normalizeProofMime(getHeader(headers, 'content-type'));
    const authHeader = getHeader(headers, 'authorization');

    // Authenticate BEFORE inspecting file fields so unauthenticated callers learn nothing about payload validation.
    const auth = rawMime
      ? parseRawIngestAuth({
          authorization: authHeader,
          tokenHeader: getHeader(headers, 'x-prooflock-token'),
          issueHeader: getHeader(headers, 'x-prooflock-issue')
        })
      : parseIngestAuth(req?.body, authHeader);
    if (!auth.ok) {
      return jsonResponse(
        auth.status,
        { ok: false, error: auth.error },
        auth.status === 401 ? 'Unauthorized' : 'Bad Request'
      );
    }

    const { parsed, issueKey, token } = auth.value;
    const expectedToken = await getIngestToken(issueKey);
    if (!verifyIngestToken(token, expectedToken)) {
      return jsonResponse(
        401,
        { ok: false, error: 'Invalid or expired ingest token.' },
        'Unauthorized'
      );
    }

    const validation = rawMime
      ? validateRawIngestFile({
          body: req?.body,
          isBase64Encoded: Boolean(req?.isBase64Encoded),
          mimeType: rawMime,
          filename: getHeader(headers, 'x-prooflock-filename'),
          source: getHeader(headers, 'x-prooflock-source')
        })
      : validateIngestFile(parsed);
    if (!validation.ok) {
      return jsonResponse(validation.status, { ok: false, error: validation.error });
    }
    const { filename, mimeType, buffer, source, copyBlocks } = validation.value;

    const uploaded = await uploadJiraAttachment(issueKey, filename, mimeType, buffer, { useApp: true });
    const attachmentId = String(uploaded.id);

    const copyBlockCount = Array.isArray(copyBlocks) ? copyBlocks.length : 0;
    if (copyBlockCount > 0) {
      await saveCopyLayer(issueKey, attachmentId, copyBlocks);
    }

    const record = await loadProofRecord(issueKey);
    if (!record.baselineAttachmentId) {
      record.baselineAttachmentId = attachmentId;
    }
    record.activeAttachmentId = attachmentId;
    record.ingestedAttachmentIds = trackIngestedAttachmentIds(record.ingestedAttachmentIds, attachmentId);
    record.pendingVerification = (record.freezeZones || []).length > 0;
    record.approvedAt = null;
    record.approvedBy = null;
    record.auditLog = [
      {
        at: new Date().toISOString(),
        actor: source,
        action: 'INGESTED_EXTERNAL',
        detail: `Ingested ${filename} from ${source}${copyBlockCount > 0 ? ` with ${copyBlockCount} text layer(s)` : ''}.`
      },
      ...(record.auditLog || [])
    ].slice(0, 30);

    const saved = await saveProofRecord(issueKey, record, { useApp: true });

    return jsonResponse(
      200,
      {
        ok: true,
        issueKey,
        attachmentId,
        filename,
        copyBlockCount,
        gate: saved.gate
      },
      'OK'
    );
  } catch (err) {
    console.error('PROOFLOCK ingest error:', err);
    return jsonResponse(
      500,
      { ok: false, error: 'Internal server error during proof ingestion.' },
      'Internal Server Error'
    );
  }
}
