import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import crypto from 'node:crypto';
import {
  ISSUE_KEY_RX,
  PROJECT_KEY_RX,
  SEMANTIC_RULES_SOURCE,
  appendHashedAuditEntry,
  buildCertificateBundle,
  buildCertificatePayload,
  collectFingerprintInputs,
  computeProofFingerprint,
  findAuditGenesisHash,
  findParaphrasedClaim,
  findUndersizedDisclaimers,
  isProofAttachment,
  normalizeProjectKey,
  sanitizeFilename,
  signCertificatePayload,
  validateFreezeZones,
  verifyRecordAuditChain
} from './proofHelpers';
import { syncIssuePropertyLabel } from './jql';

export const proofKey = (issueKey) => `proof:${issueKey}`;
const PROOF_KEY = proofKey;
const COPY_LAYER_KEY = (issueKey, attachmentId) => `copy:${issueKey}:${attachmentId}`;
const PROJECT_INDEX_KEY = (projectKey) => `project_index:${projectKey}`;
const INGEST_TOKEN_KEY = (issueKey) => `ingest_token:${issueKey}`;
const INGEST_CONFIG_KEY = (issueKey) => `ingest_config:${issueKey}`;
const SOD_POLICY_KEY = (projectKey) => `sod_policy:${projectKey}`;
const LOCK_BOX_TEMPLATES_KEY = (projectKey) => `lockbox_templates:${projectKey}`;
const CERTIFICATE_SIGNING_KEY = 'certificate_signing_key';
const MAX_LOCK_BOX_TEMPLATES = 50;
// ponytail: radar, portfolio, and guideline impact read at most this many indexed proofs per project.
// Page through the project index if a project ever holds more proofs.
const MAX_PROJECT_PROOFS = 200;

// Strict by default (fail closed). Only a project admin who saves strict: false turns it off.
export async function getSodPolicy(projectKey) {
  const key = normalizeProjectKey(projectKey);
  if (!key) return { strict: true };
  const stored = await kvs.get(SOD_POLICY_KEY(key));
  return { strict: stored?.strict !== false };
}

// The policy record keeps its own SHA-256 hash-chained audit log, because the policy is project-wide.
// A save that does not change the effective setting writes nothing.
export async function saveSodPolicy(projectKey, { strict } = {}, { actor = 'Jira User' } = {}) {
  const key = normalizeProjectKey(projectKey);
  if (!key) {
    throw new Error('A valid projectKey is required.');
  }
  const stored = (await kvs.get(SOD_POLICY_KEY(key))) || {};
  const currentStrict = stored.strict !== false;
  const nextStrict = Boolean(strict);
  if (currentStrict === nextStrict) {
    return { strict: nextStrict, changed: false };
  }
  const auditLog = appendHashedAuditEntry(stored.auditLog, {
    actor,
    action: 'SOD_POLICY_UPDATED',
    detail: `Strict separation of duties ${nextStrict ? 'enabled' : 'disabled'} for project ${key}.`
  });
  await kvs.set(SOD_POLICY_KEY(key), { strict: nextStrict, auditLog });
  return { strict: nextStrict, changed: true };
}

async function fetchCallerAccountId() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/myself`);
    if (!res.ok) return null;
    const accountId = (await res.json())?.accountId;
    return typeof accountId === 'string' && accountId ? accountId : null;
  } catch (err) {
    console.warn('fetchCallerAccountId failed:', err?.message || err);
    return null;
  }
}

// One Separation of Duties check for every approval path (manual certificate and Rovo/MCP agent).
// An agent acts as the calling user, so the caller's account is the approver.
// Under strict SoD an unknown approver fails closed.
// Returns the approver account ID (null when SoD is off and the caller is unknown), so callers can store it.
export async function assertSeparationOfDuties(issueKey, record, approverAccountId) {
  const { strict } = await getSodPolicy(String(issueKey).split('-')[0]);
  if (!strict) return approverAccountId || null;
  const approver = approverAccountId || (await fetchCallerAccountId());
  if (!approver) {
    throw new Error('Separation of duties: the approving account could not be verified, so approval is refused.');
  }
  if (record?.uploadedByAccountId && approver === record.uploadedByAccountId) {
    throw new Error('Separation of duties: the account that uploaded this proof cannot self-approve it.');
  }
  return approver;
}

// Appends a tool-call entry to the hash-chained audit log of an existing proof record.
// Writes KVS only (the gate does not change), so read-only callers can be audited too.
// Issues without a proof record are skipped: creating one would put an unrelated issue under the gate.
// A broken chain is never extended: a new valid hash on top would hide where the tamper is.
export async function appendToolInvocationAudit(issueKey, { tool, source, actor, onBehalfOf, outcome }) {
  const existing = await kvs.get(PROOF_KEY(issueKey));
  if (!existing) return false;
  if (!verifyRecordAuditChain(existing).valid) {
    console.warn(`Audit chain on ${issueKey} is broken; MCP_TOOL_INVOKED entry refused.`);
    return false;
  }
  existing.auditLog = appendHashedAuditEntry(existing.auditLog, {
    actor: onBehalfOf ? `${actor} (on behalf of ${onBehalfOf})` : actor,
    action: 'MCP_TOOL_INVOKED',
    detail: `source=${source} tool=${tool} outcome=${outcome}`
  });
  await kvs.set(PROOF_KEY(issueKey), existing);
  return true;
}

export async function getIngestToken(issueKey) {
  const key = INGEST_TOKEN_KEY(issueKey);
  const secret = await kvs.getSecret(key);
  if (typeof secret === 'string' && secret.trim().length > 0) {
    return secret;
  }
  const legacy = await kvs.get(key);
  if (typeof legacy === 'string' && legacy.trim().length > 0) {
    await kvs.setSecret(key, legacy);
    await kvs.delete(key).catch(() => {});
    return legacy;
  }
  return null;
}

// The ingest config records who generated the token. Ingested proofs are attributed to that account for Separation of Duties.
export async function setIngestToken(issueKey, token, createdByAccountId = null) {
  const key = INGEST_TOKEN_KEY(issueKey);
  await kvs.setSecret(key, token);
  await kvs.delete(key).catch(() => {});
  await kvs.set(INGEST_CONFIG_KEY(issueKey), {
    createdByAccountId: createdByAccountId || null,
    createdAt: new Date().toISOString()
  });
}

export async function loadIngestConfig(issueKey) {
  const stored = await kvs.get(INGEST_CONFIG_KEY(issueKey));
  return stored && typeof stored === 'object' ? stored : {};
}

// Reads the live Jira attachment list and returns the newest proof attachment ID (certificates excluded).
// Throws on any Jira error so callers fail closed.
export async function fetchLatestProofAttachmentId(issueKey, { useApp = false } = {}) {
  const client = useApp ? api.asApp() : api.asUser();
  const res = await client.requestJira(route`/rest/api/3/issue/${issueKey}?fields=attachment`);
  if (!res.ok) {
    throw new Error(`Could not read the attachments of ${issueKey} (${res.status}).`);
  }
  const data = await res.json();
  const proofAttachments = (data?.fields?.attachment || [])
    .filter(isProofAttachment)
    .filter((a) => !String(a.filename || '').startsWith('PROOFLOCK_CERTIFICATE_'))
    .sort((a, b) => new Date(a.created).getTime() - new Date(b.created).getTime());
  if (proofAttachments.length === 0) return null;
  return String(proofAttachments[proofAttachments.length - 1].id);
}

export async function fetchAttachmentSha256(attachmentId, { useApp = false } = {}) {
  const client = useApp ? api.asApp() : api.asUser();
  const res = await client.requestJira(route`/rest/api/3/attachment/content/${attachmentId}`);
  if (!res.ok) {
    throw new Error(`Could not read attachment ${attachmentId} (${res.status}).`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Confirms the verified active proof is still the newest Jira attachment and returns its live SHA-256.
// Returns null when the record has no active attachment.
// Throws when Jira cannot be read or a newer unverified proof exists, so callers fail closed.
export async function fetchLiveActiveProofSha256(issueKey, record, { useApp = false } = {}) {
  const latestId = await fetchLatestProofAttachmentId(issueKey, { useApp });
  const activeId = record.activeAttachmentId ? String(record.activeAttachmentId) : null;
  if (latestId && activeId !== latestId) {
    throw new Error('A newer proof attachment has not been verified yet.');
  }
  if (!activeId) return null;
  return fetchAttachmentSha256(activeId, { useApp });
}

// One Ed25519 key pair per installation. The private key stays in Forge secret storage.
// The public key goes into every certificate, so anyone can verify a certificate offline.
// ponytail: two first-ever approvals at the same moment can each create a key; both certificates still verify
// because each one carries its own public key.
export async function getCertificateSigningKey() {
  const stored = await kvs.getSecret(CERTIFICATE_SIGNING_KEY);
  if (stored?.privateKeyPem && stored?.publicKeyPem) {
    return stored;
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const key = {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' })
  };
  await kvs.setSecret(CERTIFICATE_SIGNING_KEY, key);
  return key;
}

// Phase one of the two-phase approval, shared by the manual and the Rovo/MCP approval paths.
// It binds the approval to the live proof bytes, the Lock Boxes, the open blocker pins, and the audit head,
// appends the approval audit entry, and signs an offline-verifiable certificate.
// The caller saves the record. Returns the downloadable certificate bundle.
export async function stampApproval(issueKey, record, { approvedBy, approvedByAccountId, liveSha256, actor, action, detail }) {
  const auditHeadHash = record.auditLog?.[0]?.entryHash || 'GENESIS';
  const fingerprint = computeProofFingerprint({
    activeAttachmentSha256: liveSha256,
    ...collectFingerprintInputs(record),
    auditHeadHash
  });

  record.approvedAt = new Date().toISOString();
  record.approvedBy = approvedBy;
  record.approvedByAccountId = approvedByAccountId || null;
  record.approvedSha256 = liveSha256 || null;
  record.approvedAuditHead = auditHeadHash;
  record.approvedFingerprint = fingerprint;
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    at: record.approvedAt,
    actor,
    action,
    detail: `${detail} Proof fingerprint: ${fingerprint}.`
  });

  const { strict } = await getSodPolicy(String(issueKey).split('-')[0]);
  const payload = buildCertificatePayload(issueKey, record, { strictSod: strict, issuedAt: record.approvedAt });
  const key = await getCertificateSigningKey();
  record.certificate = {
    payload,
    signature: {
      algorithm: 'Ed25519',
      publicKeyPem: key.publicKeyPem,
      value: signCertificatePayload(payload, key.privateKeyPem)
    }
  };
  return buildCertificateBundle(record);
}

export const BUILT_IN_RULES_SOURCE = 'Built-in Brand & Compliance Rules';
export const SEEDED_BRAND_GUIDE_TITLE = 'NovaCard Brand & Regulatory Compliance Guidelines';

export const DEFAULT_BRAND_RULES = [
  {
    id: 'rule-no-guaranteed',
    name: 'No Unsubstantiated Guarantees',
    pattern: 'guaranteed|100%\\s+risk[- ]?free|risk[- ]?free|zero\\s+risk|forever\\s+free|free\\s+forever|0%\\s+forever',
    severity: 'blocker',
    source: BUILT_IN_RULES_SOURCE,
    suggestion: 'Replace absolute claims with factual, verifiable terms.'
  }
];

export async function assertIssuePermission(issueKey, permission) {
  if (!ISSUE_KEY_RX.test(String(issueKey || ''))) {
    throw new Error('A valid issueKey (e.g. MKT-12) is required.');
  }
  const res = await api.asUser().requestJira(
    route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`
  );
  if (!res.ok) {
    throw new Error(`Cannot verify access to ${issueKey} (${res.status}).`);
  }
  const perms = (await res.json())?.permissions || {};
  if (!perms[permission]?.havePermission) {
    throw new Error(`You do not have ${permission} permission on ${issueKey}.`);
  }
}

export async function assertProjectPermission(projectKey, permissions) {
  if (!PROJECT_KEY_RX.test(String(projectKey || ''))) {
    throw new Error('A valid projectKey is required.');
  }
  const list = Array.isArray(permissions) ? permissions : [permissions];
  const permParam = list.join(',');
  const res = await api.asUser().requestJira(
    route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${permParam}`
  );
  if (!res.ok) {
    throw new Error(`Cannot verify your access to project ${projectKey} (${res.status}).`);
  }
  const perms = (await res.json())?.permissions || {};
  const allowed = list.some((p) => Boolean(perms[p]?.havePermission));
  if (!allowed) {
    const label = list
      .map((p) => p.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()))
      .join(' or ');
    throw new Error(`You need ${label} permission in ${projectKey}.`);
  }
}

export async function uploadJiraAttachment(issueKey, filename, mimeType, fileBuf, { useApp = false } = {}) {
  if (!ISSUE_KEY_RX.test(String(issueKey || ''))) {
    throw new Error('A valid issueKey (e.g. MKT-12) is required.');
  }
  const safeFilename = sanitizeFilename(filename) || 'proof_upload.png';
  const safeMime = String(mimeType || 'image/png').replace(/[\r\n\0]/g, '');
  const boundary = `----ProofLock${crypto.randomBytes(12).toString('hex')}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeFilename}"\r\n` +
      `Content-Type: ${safeMime}\r\n\r\n`,
    'utf8'
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([header, fileBuf, footer]);

  const client = useApp ? api.asApp() : api.asUser();
  const res = await client.requestJira(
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

export async function loadCopyLayer(issueKey, attachmentId, legacyCopyLayers = null) {
  if (!issueKey || !attachmentId) return null;
  const attKey = String(attachmentId);
  const stored = await kvs.get(COPY_LAYER_KEY(issueKey, attKey));
  if (stored && Array.isArray(stored.blocks)) {
    return stored;
  }
  const legacy = legacyCopyLayers?.[attKey];
  if (legacy && Array.isArray(legacy.blocks)) {
    return legacy;
  }
  return null;
}

export async function saveCopyLayer(issueKey, attachmentId, blocks) {
  const attKey = String(attachmentId);
  const layer = { blocks: Array.isArray(blocks) ? blocks : [] };
  await kvs.set(COPY_LAYER_KEY(issueKey, attKey), layer);
  return layer;
}

export function trackIngestedAttachmentIds(existingIds, newIds) {
  const list = Array.isArray(existingIds) ? existingIds.map(String) : [];
  const additions = (Array.isArray(newIds) ? newIds : [newIds]).filter(Boolean).map(String);
  const deduped = list.filter((id) => !additions.includes(id));
  return [...deduped, ...additions].slice(-20);
}

export function defaultProofRecord(issueKey) {
  return {
    issueKey,
    baselineAttachmentId: null,
    activeAttachmentId: null,
    freezeZones: [],
    pins: [],
    copyLayers: {},
    ingestedAttachmentIds: [],
    auditLog: [],
    approvedAt: null,
    approvedBy: null,
    approvedByAccountId: null,
    approvedSha256: null,
    approvedFingerprint: null,
    approvedAuditHead: null,
    certificate: null,
    auditGenesisHash: null,
    uploadedByAccountId: null,
    pendingVerification: false,
    tamperFrozen: false,
    tamperDrill: null,
    gate: {
      allowed: true,
      violationCount: 0,
      blockerPinCount: 0,
      pendingVerification: false,
      tamperFrozen: false,
      summary: 'No Lock Boxes configured yet.'
    }
  };
}

// Under strict Separation of Duties, publish also needs an approval from a verified account
// that is not the uploader. approvedBy is a display name, so the account check uses approvedByAccountId.
function findStrictSodGap(record, currentSha256) {
  if (!record.approvedAt || !record.approvedBy) {
    return 'Strict separation of duties: an independent approval is required';
  }
  if (!record.approvedByAccountId || record.approvedByAccountId === record.uploadedByAccountId) {
    return 'Strict separation of duties: the approval is not from a verified account other than the uploader';
  }
  if (record.approvedSha256 && currentSha256 && record.approvedSha256 !== currentSha256) {
    return 'The approved SHA-256 does not match the current proof attachment';
  }
  return null;
}

// strictSod and currentSha256 are only known on publish paths (transition, workflow validator).
// Approval paths call this without them, because an approval cannot depend on itself.
export function computeGate(record, { strictSod = false, currentSha256 = null } = {}) {
  const violatedZones = (record.freezeZones || []).filter((z) => z.violated);
  const openBlockers = (record.pins || []).filter(
    (p) => !p.resolved && p.severity === 'blocker'
  );
  const pending = Boolean(record.pendingVerification);
  const tamperFrozen = record.tamperFrozen === true;
  const chain = verifyRecordAuditChain(record);
  const sodGap = strictSod ? findStrictSodGap(record, currentSha256) : null;
  const allowed =
    !tamperFrozen &&
    chain.valid &&
    !sodGap &&
    violatedZones.length === 0 &&
    openBlockers.length === 0 &&
    !pending;

  const reasons = [];
  if (tamperFrozen) {
    reasons.push('Audit chain tamper detected, Publish Gate frozen until the verified SHA-256 chain is restored');
  } else if (!chain.valid) {
    reasons.push(`Audit chain broken at entry ${chain.brokenIndex}`);
  }
  if (sodGap) {
    reasons.push(sodGap);
  }
  if (pending) {
    reasons.push('New attachment pending Lock Box verification');
  }
  if (violatedZones.length > 0) {
    const names = violatedZones
      .map((z) => `${z.label} (${Number(z.driftPct || 0).toFixed(1)}% drift)`)
      .join(', ');
    reasons.push(`${violatedZones.length} Lock Box violation(s): ${names}`);
  }
  if (openBlockers.length > 0) {
    reasons.push(`${openBlockers.length} open Compliance Blocker pin(s)`);
  }

  return {
    allowed,
    violationCount: violatedZones.length,
    blockerPinCount: openBlockers.length,
    pendingVerification: pending,
    tamperFrozen,
    summary: allowed
      ? (record.freezeZones || []).length > 0
        ? `Cleared: all ${record.freezeZones.length} Legal Freeze-Magnet(s) verified and 0 blocker pins open.`
        : 'Cleared: no active blocks.'
      : `Blocked: ${reasons.join('; ')}.`
  };
}

export async function loadProofRecord(issueKey) {
  const existing = await kvs.get(PROOF_KEY(issueKey));
  if (!existing) {
    return defaultProofRecord(issueKey);
  }
  const merged = { ...defaultProofRecord(issueKey), ...existing };
  merged.gate = computeGate(merged);
  return merged;
}

// The projects the current user can browse (Jira only returns projects with Browse Projects permission).
// ponytail: first 50 projects only; page through project/search if a site gives one user more.
export async function listBrowsableProjectKeys() {
  const res = await api.asUser().requestJira(route`/rest/api/3/project/search?maxResults=50`);
  if (!res.ok) {
    throw new Error(`Could not list Jira projects (${res.status}).`);
  }
  const keys = [];
  for (const project of (await res.json()).values || []) {
    const key = normalizeProjectKey(project?.key);
    if (key) keys.push(key);
  }
  return keys;
}

// The 'prooflock' issue property. statusLabel and statusType feed the issue context sidebar badge.
export async function syncIssueProperty(issueKey, gate, useApp = false) {
  const client = useApp ? api.asApp() : api.asUser();
  const payload = {
    allowed: gate.allowed,
    violationCount: gate.violationCount,
    blockerPinCount: gate.blockerPinCount,
    pendingVerification: gate.pendingVerification,
    tamperFrozen: Boolean(gate.tamperFrozen),
    summary: gate.summary,
    ...syncIssuePropertyLabel(gate),
    updatedAt: new Date().toISOString()
  };
  const res = await client.requestJira(
    route`/rest/api/3/issue/${issueKey}/properties/prooflock`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`syncIssueProperty(${issueKey}) failed (${res.status}): ${txt}`);
  }
  return payload;
}

export async function saveProofRecord(issueKey, record, { useApp = false, projectKey = null } = {}) {
  if (!record.auditGenesisHash) {
    const genesisHash = findAuditGenesisHash(record.auditLog);
    if (genesisHash) record.auditGenesisHash = genesisHash;
  }
  record.gate = computeGate(record);
  // Sync Jira issue property before confirming KVS persistence so the workflow gate never desyncs silently.
  await syncIssueProperty(issueKey, record.gate, useApp);
  await kvs.set(PROOF_KEY(issueKey), record);

  const pKey = projectKey || (issueKey.includes('-') ? issueKey.split('-')[0] : null);
  if (pKey && PROJECT_KEY_RX.test(pKey)) {
    const index = (await kvs.get(PROJECT_INDEX_KEY(pKey))) || {};
    index[issueKey] = {
      issueKey,
      gate: record.gate,
      freezeZoneCount: (record.freezeZones || []).length,
      pinCount: (record.pins || []).length,
      updatedAt: new Date().toISOString()
    };
    await kvs.set(PROJECT_INDEX_KEY(pKey), index);
  }
  return record;
}

const NAMED_HTML_ENTITIES = {
  nbsp: ' ',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&'
};

// Decodes named and numeric HTML entities that Confluence storage format uses for plain text.
// Uses a single pass so "&amp;lt;" becomes "&lt;" and never double-decodes into "<".
export function decodeHtmlEntities(text) {
  return String(text || '').replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    const key = named.toLowerCase();
    return Object.hasOwn(NAMED_HTML_ENTITIES, key) ? NAMED_HTML_ENTITIES[key] : match;
  });
}

// The exact seeded page title wins. The keyword search over recent pages is only a fallback,
// so an unrelated "Legal" or "Policy" page cannot replace the real Brand Guide.
async function findBrandGuidePages() {
  const exactRes = await api.asUser().requestConfluence(
    route`/wiki/api/v2/pages?title=${SEEDED_BRAND_GUIDE_TITLE}&status=current&body-format=storage`
  );
  if (exactRes.ok) {
    const exactData = await exactRes.json();
    const exactPages = (exactData.results || []).filter((p) => p.title === SEEDED_BRAND_GUIDE_TITLE);
    if (exactPages.length > 0) return exactPages;
  }
  const res = await api.asUser().requestConfluence(
    route`/wiki/api/v2/pages?status=current&limit=50&body-format=storage`
  );
  if (!res.ok) return [];
  const data = await res.json();
  return (data.results || []).filter((p) =>
    /brand|guideline|compliance|marketing|legal|policy/i.test(p.title || '')
  );
}

export async function fetchConfluenceBrandGuidelines() {
  try {
    const pages = await findBrandGuidePages();
    if (pages.length === 0) {
      return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
    }
    const primary = pages[0];
    const html = primary.body?.storage?.value || '';
    const withLineBreaks = html
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<\/?(?:p|li|div|h[1-6]|tr|br)\b[^>]*>/gi, '\n');
    const withoutTags = withLineBreaks.replace(/<[^>]+>/g, ' ');
    const plain = decodeHtmlEntities(withoutTags)
      .replace(/[ \t]+/g, ' ')
      .replace(/\n+/g, '\n')
      .trim();

    const escapeTermPattern = (term) =>
      term
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\s*\/\s*/g, '\\s*/\\s*')
        .replace(/\s+/g, '\\s+');

    const collectTerms = (regex, target, seenSet) => {
      for (const match of plain.matchAll(regex)) {
        for (const raw of match[1].split(',')) {
          const term = raw.trim().replace(/^["']+|["']+$/g, '').trim();
          const key = term.toLowerCase();
          if (term && !seenSet.has(key)) {
            seenSet.add(key);
            target.push(term);
          }
        }
      }
    };

    const dynamicRules = [...DEFAULT_BRAND_RULES];
    const defaultBannedRx = new RegExp(DEFAULT_BRAND_RULES[0].pattern, 'i');

    const bannedTerms = [];
    const seenBanned = new Set();
    // Stop at newlines, semicolons, or sentence-ending periods (followed by whitespace or end-of-line),
    // while keeping decimal points inside prices or percentages (e.g. $49.99, .99, 19.99%).
    collectTerms(/BANNED\s*:\s*((?:[^\n.;]|\.(?!\s|$))+)/gi, bannedTerms, seenBanned);
    collectTerms(/^\s*[-*•]\s*\b(?:ban|avoid|do\s+not\s+use)\b\s*:?\s+((?:[^\n.;]|\.(?!\s|$))+)/gim, bannedTerms, seenBanned);
    const extraBannedTerms = bannedTerms.filter((t) => !defaultBannedRx.test(t));
    if (extraBannedTerms.length > 0) {
      dynamicRules.push({
        id: 'rule-confluence-banned',
        name: `Confluence Banned Terms (${primary.title})`,
        pattern: extraBannedTerms.map(escapeTermPattern).join('|'),
        severity: 'blocker',
        source: `Confluence: "${primary.title}"`,
        suggestion: `Remove banned phrase per Confluence page "${primary.title}".`
      });
    }

    const mandatoryTerms = [];
    const seenMandatory = new Set();
    collectTerms(/MANDATORY\s*:\s*((?:[^\n.;]|\.(?!\s|$))+)/gi, mandatoryTerms, seenMandatory);
    if (mandatoryTerms.length > 0) {
      dynamicRules.push({
        id: 'rule-confluence-mandatory',
        name: `Mandatory Disclosures (${primary.title})`,
        requireTerms: mandatoryTerms.map((term) => ({
          term,
          pattern: escapeTermPattern(term)
        })),
        requirePattern: mandatoryTerms.map(escapeTermPattern).join('|'),
        severity: 'blocker',
        source: `Confluence: "${primary.title}"`,
        suggestion: `Include all mandatory disclosures (${mandatoryTerms.join(', ')}) per Confluence page "${primary.title}".`
      });
    }

    const retiredPrices = [];
    const seenRetired = new Set();
    collectTerms(/RETIRED_PRICE\s*:\s*((?:[^\n.;]|\.(?!\s|$))+)/gi, retiredPrices, seenRetired);
    if (retiredPrices.length > 0) {
      dynamicRules.push({
        id: 'rule-confluence-retired-price',
        name: `Retired Pricing (${primary.title})`,
        pattern: retiredPrices.map(escapeTermPattern).join('|'),
        severity: 'blocker',
        source: `Confluence: "${primary.title}"`,
        suggestion: `Remove retired pricing (${retiredPrices.join(', ')}) per Confluence page "${primary.title}".`
      });
    }
    return {
      source: `Confluence: "${primary.title}"`,
      pages: [{ id: primary.id, title: primary.title }],
      excerpt: plain.replace(/\n/g, ' ').slice(0, 600),
      rules: dynamicRules
    };
  } catch (err) {
    console.warn('Confluence lookup skipped:', err.message);
    return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
  }
}

function rovoPinKey(ruleId, text, xPct, yPct) {
  return `${ruleId || ''}|${text || ''}|${Number(xPct)}|${Number(yPct)}`;
}

// Checks copy blocks against one set of guideline rules and returns the findings. Writes nothing.
export function evaluateCopyBlocks(blocks, guideline) {
  const findings = [];
  const fullText = blocks.map((b) => b.text).join(' \n ');

  for (const rule of guideline.rules) {
    if (rule.pattern) {
      const rx = new RegExp(rule.pattern, 'i');
      for (const block of blocks) {
        const match = block.text.match(rx);
        if (match) {
          findings.push({
            ruleId: rule.id,
            ruleName: rule.name,
            severity: rule.severity,
            source: rule.source,
            matchedText: match[0],
            fullBlockText: block.text,
            suggestion: rule.suggestion,
            xPct: block.xPct,
            yPct: block.yPct
          });
        }
      }
    }
    if (Array.isArray(rule.requireTerms) && rule.requireTerms.length > 0) {
      const allPresent = rule.requireTerms.every(({ pattern }) =>
        new RegExp(pattern, 'i').test(fullText)
      );
      if (!allPresent) {
        const missingTerms = rule.requireTerms
          .filter(({ pattern }) => !new RegExp(pattern, 'i').test(fullText))
          .map(({ term }) => term);
        findings.push({
          ruleId: rule.id,
          ruleName: rule.name,
          severity: rule.severity,
          source: rule.source,
          matchedText: `Missing mandatory disclosure: ${missingTerms.join(', ')}`,
          fullBlockText: '',
          suggestion: rule.suggestion,
          xPct: 50,
          yPct: 90
        });
      }
    } else if (rule.requirePattern) {
      const reqRx = new RegExp(rule.requirePattern, 'i');
      if (!reqRx.test(fullText)) {
        findings.push({
          ruleId: rule.id,
          ruleName: rule.name,
          severity: rule.severity,
          source: rule.source,
          matchedText: 'Missing mandatory disclosure',
          fullBlockText: '',
          suggestion: rule.suggestion,
          xPct: 50,
          yPct: 90
        });
      }
    }
  }

  // Semantic layer runs second, only on blocks the deterministic rules did not flag, so one claim is never pinned twice.
  const flaggedBlockTexts = new Set(findings.map((f) => f.fullBlockText).filter(Boolean));
  for (const block of blocks) {
    if (flaggedBlockTexts.has(block.text)) continue;
    const claim = findParaphrasedClaim(block.text);
    if (!claim) continue;
    findings.push({
      ruleId: claim.ruleId,
      ruleName: claim.ruleName,
      severity: 'blocker',
      source: SEMANTIC_RULES_SOURCE,
      matchedText: claim.matchedText,
      fullBlockText: block.text,
      suggestion: claim.suggestion,
      xPct: block.xPct,
      yPct: block.yPct
    });
  }

  findings.push(...findUndersizedDisclaimers(blocks));
  return findings;
}

export async function auditAndPinBrandViolations(issueKey) {
  const record = await loadProofRecord(issueKey);
  const guideline = await fetchConfluenceBrandGuidelines();

  const activeId = record.activeAttachmentId;
  const copyLayer = activeId
    ? await loadCopyLayer(issueKey, activeId, record.copyLayers)
    : null;

  if (!copyLayer || !Array.isArray(copyLayer.blocks) || copyLayer.blocks.length === 0) {
    return {
      issueKey,
      guidelineSource: guideline.source,
      findingCount: 0,
      findings: [],
      audited: false,
      message: 'No creative copy layers found on this proof yet. Upload a proof or seed the Golden Demo.'
    };
  }

  const findings = evaluateCopyBlocks(copyLayer.blocks, guideline);

  const existingRovoByKey = new Map();
  const keptPins = [];
  for (const pin of record.pins || []) {
    if (pin.authorType === 'rovo' && pin.attachmentId === activeId) {
      existingRovoByKey.set(rovoPinKey(pin.ruleId, pin.text, pin.xPct, pin.yPct), pin);
    } else if (
      pin.authorType === 'rovo' &&
      !pin.resolved &&
      pin.attachmentId &&
      pin.attachmentId !== activeId
    ) {
      keptPins.push({ ...pin, resolved: true });
    } else {
      keptPins.push(pin);
    }
  }

  const newPins = findings.map((f) => {
    const text = `Flagged "${f.matchedText}" (${f.source}). ${f.suggestion}`;
    const existing = existingRovoByKey.get(rovoPinKey(f.ruleId, text, f.xPct, f.yPct));
    if (existing) {
      return {
        ...existing,
        ruleId: f.ruleId,
        severity: f.severity,
        title: f.ruleName,
        text
      };
    }
    return {
      id: `rovo-${crypto.randomUUID()}`,
      ruleId: f.ruleId,
      attachmentId: activeId,
      xPct: f.xPct,
      yPct: f.yPct,
      severity: f.severity,
      author: 'ProofLock Rovo Auditor',
      authorType: 'rovo',
      title: f.ruleName,
      text,
      resolved: false,
      createdAt: new Date().toISOString()
    };
  });

  record.pins = [...keptPins, ...newPins];
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: 'ProofLock Rovo Auditor',
    action: 'BRAND_AUDIT',
    detail: `Checked against ${guideline.source}: ${findings.length} finding(s).`
  });

  await saveProofRecord(issueKey, record, { useApp: false });

  return {
    issueKey,
    guidelineSource: guideline.source,
    findingCount: findings.length,
    findings,
    gate: record.gate
  };
}

// Loads the proof records that saveProofRecord indexed for a project. Each record carries its issueKey.
export async function loadProjectProofRecords(projectKey) {
  const key = normalizeProjectKey(projectKey);
  if (!key) {
    throw new Error('A valid projectKey is required.');
  }
  const index = (await kvs.get(PROJECT_INDEX_KEY(key))) || {};
  const issueKeys = Object.keys(index)
    .filter((issueKey) => ISSUE_KEY_RX.test(issueKey))
    .slice(0, MAX_PROJECT_PROOFS);
  const records = await Promise.all(issueKeys.map((issueKey) => loadProofRecord(issueKey)));
  for (let i = 0; i < records.length; i += 1) {
    records[i].issueKey = issueKeys[i];
  }
  return records;
}

// Guideline Impact: checks every proof in the project against the current Confluence Brand Guidelines.
// Read only: no pins are written. Returns each affected issue with the clauses it now violates.
export async function getGuidelineImpact(projectKey) {
  const guideline = await fetchConfluenceBrandGuidelines();
  const records = await loadProjectProofRecords(projectKey);
  const affected = [];
  const withoutCopy = [];
  let checkedCount = 0;

  for (const record of records) {
    const copyLayer = record.activeAttachmentId
      ? await loadCopyLayer(record.issueKey, record.activeAttachmentId, record.copyLayers)
      : null;
    if (!copyLayer || !Array.isArray(copyLayer.blocks) || copyLayer.blocks.length === 0) {
      withoutCopy.push(record.issueKey);
      continue;
    }
    checkedCount += 1;
    const findings = evaluateCopyBlocks(copyLayer.blocks, guideline);
    if (findings.length === 0) continue;

    const violatedClauses = [];
    for (const finding of findings) {
      violatedClauses.push({
        ruleId: finding.ruleId,
        ruleName: finding.ruleName,
        severity: finding.severity,
        source: finding.source,
        matchedText: finding.matchedText
      });
    }
    const approved = Boolean(record.approvedAt);
    const gateAllowed = Boolean(record.gate.allowed);
    const status = approved
      ? 'Approved (now non-compliant)'
      : gateAllowed
        ? 'Needs re-audit'
        : 'Gate blocked';
    affected.push({
      issueKey: record.issueKey,
      summary: '',
      approved,
      publishAllowed: gateAllowed,
      gateAllowed,
      status,
      reason: violatedClauses.map((c) => c.ruleName).join('; '),
      violatedClauses
    });
  }

  // Enrich affected items with real Jira summaries when readable, without failing the impact report.
  if (affected.length > 0) {
    try {
      const safeKeys = affected
        .map((item) => item.issueKey)
        .filter((k) => ISSUE_KEY_RX.test(String(k || '')))
        .slice(0, 100);
      if (safeKeys.length > 0) {
        const jql = `key in (${safeKeys.join(',')})`;
        const res = await api.asUser().requestJira(
          route`/rest/api/3/search/jql?jql=${jql}&fields=summary&maxResults=100`
        );
        if (res.ok) {
          const data = await res.json();
          const summaryByKey = new Map();
          for (const iss of data?.issues || []) {
            if (iss?.key && typeof iss.fields?.summary === 'string' && iss.fields.summary.trim()) {
              summaryByKey.set(iss.key, iss.fields.summary.trim());
            }
          }
          for (const item of affected) {
            const jiraSummary = summaryByKey.get(item.issueKey);
            if (jiraSummary) item.summary = jiraSummary;
          }
        }
      }
    } catch (err) {
      console.warn('getGuidelineImpact summary enrichment skipped:', err?.message || err);
    }
  }

  return {
    projectKey: normalizeProjectKey(projectKey),
    guideline: {
      title: (guideline.pages && guideline.pages[0]?.title) || 'Built-in Compliance Rules'
    },
    guidelineSource: guideline.source,
    guidelinePages: guideline.pages || [],
    checkedCount,
    affectedCount: affected.length,
    affected,
    withoutCopy
  };
}

// ponytail: counts the proof versions the app tracked (ingestedAttachmentIds keeps the last 20).
function countProofRevisions(record) {
  const tracked = Array.isArray(record.ingestedAttachmentIds) ? record.ingestedAttachmentIds.length : 0;
  if (tracked > 0) return tracked;
  return record.activeAttachmentId ? 1 : 0;
}

// Executive Compliance Radar: portfolio counts across the given projects.
export async function getComplianceRadar(projectKeys) {
  const generatedAt = new Date().toISOString();
  const projectBreakdown = [];
  const projects = [];
  const clauseCounts = new Map();
  const totals = { totalProofs: 0, blockedCount: 0, clearedCount: 0, tamperedCount: 0 };
  let revisionSum = 0;

  for (const projectKey of projectKeys) {
    const records = await loadProjectProofRecords(projectKey);
    const row = { projectKey, totalProofs: 0, blockedCount: 0, clearedCount: 0, tamperedCount: 0 };
    let projectRevisionSum = 0;
    const projectIssues = [];

    for (const record of records) {
      row.totalProofs += 1;
      if (record.gate.allowed) {
        row.clearedCount += 1;
      } else {
        row.blockedCount += 1;
      }
      const chain = verifyRecordAuditChain(record);
      const tampered = record.tamperFrozen === true || !chain.valid;
      if (tampered) {
        row.tamperedCount += 1;
      }
      for (const pin of record.pins || []) {
        if (!pin.resolved && pin.severity === 'blocker') {
          const clause = pin.title || 'Compliance Blocker';
          clauseCounts.set(clause, (clauseCounts.get(clause) || 0) + 1);
        }
      }
      for (const zone of record.freezeZones || []) {
        if (zone.violated) {
          const clause = `Lock Box: ${zone.label}`;
          clauseCounts.set(clause, (clauseCounts.get(clause) || 0) + 1);
        }
      }
      const revisions = countProofRevisions(record);
      projectRevisionSum += revisions;
      revisionSum += revisions;
      projectIssues.push({
        issueKey: record.issueKey,
        gateAllowed: Boolean(record.gate?.allowed),
        gateSummary: record.gate?.summary || '',
        tampered,
        revisions,
        approvedAt: record.approvedAt || null,
        approvedBy: record.approvedBy || null,
        approvedSha256: record.approvedSha256 || null,
        auditChainHead: record.auditLog?.[0]?.entryHash || null,
        auditChainValid: chain.valid,
        auditChainCount: chain.count
      });
    }
    if (row.totalProofs === 0) continue;
    const projectMeanRevisions = Number((projectRevisionSum / row.totalProofs).toFixed(2));
    projectBreakdown.push(row);
    projects.push({
      ...row,
      proofCount: row.totalProofs,
      meanRevisions: projectMeanRevisions,
      auditPack: {
        format: 'prooflock-audit-pack',
        version: 1,
        projectKey,
        generatedAt,
        totals: {
          totalProofs: row.totalProofs,
          blockedCount: row.blockedCount,
          clearedCount: row.clearedCount,
          tamperedCount: row.tamperedCount,
          meanRevisions: projectMeanRevisions
        },
        issues: projectIssues
      }
    });
    totals.totalProofs += row.totalProofs;
    totals.blockedCount += row.blockedCount;
    totals.clearedCount += row.clearedCount;
    totals.tamperedCount += row.tamperedCount;
  }

  const topViolatedClauses = [...clauseCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([clause, count]) => ({ clause, count }));

  const meanRevisions = totals.totalProofs > 0 ? Number((revisionSum / totals.totalProofs).toFixed(2)) : 0;

  return {
    generatedAt,
    ...totals,
    kpis: {
      blockedProofs: totals.blockedCount,
      clearedProofs: totals.clearedCount,
      tamperedChains: totals.tamperedCount,
      meanRevisions
    },
    topViolatedClauses,
    meanRevisions,
    projectBreakdown,
    projects
  };
}

export async function listLockBoxTemplates(projectKey) {
  const key = normalizeProjectKey(projectKey);
  if (!key) {
    throw new Error('A valid projectKey is required.');
  }
  const stored = await kvs.get(LOCK_BOX_TEMPLATES_KEY(key));
  const list = Array.isArray(stored?.templates) ? stored.templates : [];
  return list.map((t) => {
    const zones = Array.isArray(t?.zones) ? t.zones : [];
    return {
      ...t,
      zones,
      zoneCount: zones.length,
      createdBy: t?.createdBy || t?.updatedBy || 'Jira User',
      createdAt: t?.createdAt || t?.updatedAt || null
    };
  });
}

// Saves a named, reusable set of Lock Boxes for a project. Saving the same name again replaces it.
// Only geometry, label, owner, and tolerance are kept: drift results belong to one proof, not to the template.
export async function saveLockBoxTemplate(projectKey, { name, zones }, { actor = 'Jira User' } = {}) {
  const key = normalizeProjectKey(projectKey);
  if (!key) {
    throw new Error('A valid projectKey is required.');
  }
  const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  if (!cleanName) {
    throw new Error('A Lock Box template name is required.');
  }
  const validated = validateFreezeZones(zones);
  if (validated.length === 0) {
    throw new Error('A Lock Box template needs at least one Lock Box.');
  }
  const templateZones = [];
  for (const zone of validated) {
    templateZones.push({
      id: zone.id,
      label: zone.label,
      owner: typeof zone.owner === 'string' ? zone.owner.slice(0, 120) : 'Compliance',
      page: zone.page,
      xPct: zone.xPct,
      yPct: zone.yPct,
      wPct: zone.wPct,
      hPct: zone.hPct,
      tolerancePct: zone.tolerancePct ?? 1.5
    });
  }

  const templates = await listLockBoxTemplates(key);
  const sameName = templates.find((t) => t.name.toLowerCase() === cleanName.toLowerCase());
  const now = new Date().toISOString();
  const template = {
    id: sameName?.id || `tpl-${crypto.randomUUID()}`,
    name: cleanName,
    zones: templateZones,
    zoneCount: templateZones.length,
    createdBy: sameName?.createdBy || actor,
    createdAt: sameName?.createdAt || now,
    updatedBy: actor,
    updatedAt: now
  };
  const nextTemplates = [template, ...templates.filter((t) => t.id !== template.id)].slice(0, MAX_LOCK_BOX_TEMPLATES);
  await kvs.set(LOCK_BOX_TEMPLATES_KEY(key), { templates: nextTemplates });
  return template;
}
