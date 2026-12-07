import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { loadProofRecord, saveProofRecord } from './storage';
import {
  getRawIngestMime,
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

async function uploadAttachmentAsApp(issueKey, filename, mimeType, fileBuf) {
  const boundary = `----ProofLockIngest${Date.now()}${Math.random().toString(16).slice(2)}`;
  const safeFilename = filename.replace(/["\r\n]/g, '_');
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeFilename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([header, fileBuf, footer]);

  const res = await api.asApp().requestJira(
    route`/rest/api/3/issue/${issueKey}/attachments`,
    {
      method: 'POST',
      headers: {
        'X-Atlassian-Token': 'no-check',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Accept: 'application/json'
      },
      body
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Jira attachment upload failed (${res.status}): ${errText}`);
  }
  const uploaded = await res.json();
  return Array.isArray(uploaded) ? uploaded[0] : uploaded;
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
    // Two request shapes share one flow:
    //   - JSON (default): { issueKey, token?, filename, mimeType?, base64Data, source?, copyBlocks? }
    //   - Raw binary: Content-Type image/* or application/pdf, file bytes as the body,
    //     metadata in Authorization / X-ProofLock-* headers.
    const headers = req?.headers;
    const rawMime = getRawIngestMime(getHeader(headers, 'content-type'));
    const authHeader = getHeader(headers, 'authorization');

    // 1. Authenticate FIRST. Read only issueKey + token (JSON body or headers), then compare
    //    the token with the one stored in KVS for that issue. Any failure here is a 401, so an
    //    unauthenticated caller never learns which file fields would be invalid or oversized.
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
    const expectedToken = await kvs.get(`ingest_token:${issueKey}`);
    if (!verifyIngestToken(token, expectedToken)) {
      return jsonResponse(
        401,
        { ok: false, error: 'Invalid or expired ingest token.' },
        'Unauthorized'
      );
    }

    // 2. Only an authenticated caller gets here: now validate filename, mime, bytes and size.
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

    const uploaded = await uploadAttachmentAsApp(issueKey, filename, mimeType, buffer);
    const attachmentId = String(uploaded.id);

    const record = await loadProofRecord(issueKey);
    if (!record.baselineAttachmentId) {
      record.baselineAttachmentId = attachmentId;
    }
    record.activeAttachmentId = attachmentId;

    const copyBlockCount = Array.isArray(copyBlocks) ? copyBlocks.length : 0;
    if (copyBlockCount > 0) {
      record.copyLayers = {
        ...(record.copyLayers || {}),
        [attachmentId]: { blocks: copyBlocks }
      };
    }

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
      { ok: false, error: err?.message || 'Unexpected error during proof ingestion.' },
      'Internal Server Error'
    );
  }
}
