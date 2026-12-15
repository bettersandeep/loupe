import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import crypto from 'node:crypto';
import {
  ISSUE_KEY_RX,
  PROJECT_KEY_RX,
  SEMANTIC_RULES_SOURCE,
  appendHashedAuditEntry,
  findParaphrasedClaim,
  findUndersizedDisclaimers,
  normalizeProjectKey,
  sanitizeFilename
} from './proofHelpers';

export const proofKey = (issueKey) => `proof:${issueKey}`;
const PROOF_KEY = proofKey;
const COPY_LAYER_KEY = (issueKey, attachmentId) => `copy:${issueKey}:${attachmentId}`;
const PROJECT_INDEX_KEY = (projectKey) => `project_index:${projectKey}`;
const INGEST_TOKEN_KEY = (issueKey) => `ingest_token:${issueKey}`;
const SOD_POLICY_KEY = (projectKey) => `sod_policy:${projectKey}`;

export async function getSodPolicy(projectKey) {
  const key = normalizeProjectKey(projectKey);
  if (!key) return { strict: false };
  const stored = await kvs.get(SOD_POLICY_KEY(key));
  return { strict: Boolean(stored?.strict) };
}

export async function saveSodPolicy(projectKey, { strict } = {}) {
  const key = normalizeProjectKey(projectKey);
  if (!key) {
    throw new Error('A valid projectKey is required.');
  }
  const policy = { strict: Boolean(strict) };
  await kvs.set(SOD_POLICY_KEY(key), policy);
  return policy;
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
export async function assertSeparationOfDuties(issueKey, record, approverAccountId) {
  const { strict } = await getSodPolicy(String(issueKey).split('-')[0]);
  if (!strict || !record?.uploadedByAccountId) return;
  const approver = approverAccountId || (await fetchCallerAccountId());
  if (!approver) {
    throw new Error('Separation of duties: the approving account could not be verified, so approval is refused.');
  }
  if (approver === record.uploadedByAccountId) {
    throw new Error('Separation of duties: the account that uploaded this proof cannot self-approve it.');
  }
}

// Appends a tool-call entry to the hash-chained audit log of an existing proof record.
// Writes KVS only (the gate does not change), so read-only callers can be audited too.
// Issues without a proof record are skipped: creating one would put an unrelated issue under the gate.
export async function appendToolInvocationAudit(issueKey, { tool, source, actor, onBehalfOf, outcome }) {
  const existing = await kvs.get(PROOF_KEY(issueKey));
  if (!existing) return false;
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

export async function setIngestToken(issueKey, token) {
  const key = INGEST_TOKEN_KEY(issueKey);
  await kvs.setSecret(key, token);
  await kvs.delete(key).catch(() => {});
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
    approvedSha256: null,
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

export function computeGate(record) {
  const violatedZones = (record.freezeZones || []).filter((z) => z.violated);
  const openBlockers = (record.pins || []).filter(
    (p) => !p.resolved && p.severity === 'blocker'
  );
  const pending = Boolean(record.pendingVerification);
  const tamperFrozen = record.tamperFrozen === true;
  const allowed =
    !tamperFrozen && violatedZones.length === 0 && openBlockers.length === 0 && !pending;

  const reasons = [];
  if (tamperFrozen) {
    reasons.push('Audit chain tamper detected, Publish Gate frozen until the verified SHA-256 chain is restored');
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

export async function syncIssueProperty(issueKey, gate, useApp = false) {
  const client = useApp ? api.asApp() : api.asUser();
  const payload = {
    allowed: gate.allowed,
    violationCount: gate.violationCount,
    blockerPinCount: gate.blockerPinCount,
    pendingVerification: gate.pendingVerification,
    tamperFrozen: Boolean(gate.tamperFrozen),
    summary: gate.summary,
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

export async function fetchConfluenceBrandGuidelines() {
  try {
    const res = await api.asUser().requestConfluence(
      route`/wiki/api/v2/pages?status=current&limit=50&body-format=storage`
    );
    if (!res.ok) {
      return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
    }
    const data = await res.json();
    let pages = (data.results || []).filter((p) =>
      /brand|guideline|compliance|marketing|legal|policy/i.test(p.title || '')
    );
    if (pages.length === 0) {
      const exactRes = await api.asUser().requestConfluence(
        route`/wiki/api/v2/pages?title=${SEEDED_BRAND_GUIDE_TITLE}&status=current&body-format=storage`
      );
      if (exactRes.ok) {
        const exactData = await exactRes.json();
        pages = exactData.results || [];
      }
    }
    if (pages.length === 0) {
      return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
    }
    const primary = pages[0];
    const html = primary.body?.storage?.value || '';
    const withLineBreaks = html
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<\/?(?:p|li|div|h[1-6]|tr|br)\b[^>]*>/gi, '\n');
    const plain = withLineBreaks
      .replace(/<[^>]+>/g, ' ')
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
    collectTerms(/BANNED\s*:\s*([^\n.;]+)/gi, bannedTerms, seenBanned);
    collectTerms(/^\s*[-*•]\s*\b(?:ban|avoid|do\s+not\s+use)\b\s*:?\s+([^\n.;]+)/gim, bannedTerms, seenBanned);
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
    collectTerms(/MANDATORY\s*:\s*([^\n.;]+)/gi, mandatoryTerms, seenMandatory);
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
    collectTerms(/RETIRED_PRICE\s*:\s*([^\n.;]+)/gi, retiredPrices, seenRetired);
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

export async function auditAndPinBrandViolations(issueKey) {
  const record = await loadProofRecord(issueKey);
  const guideline = await fetchConfluenceBrandGuidelines();

  const activeId = record.activeAttachmentId;
  const copyLayer = activeId
    ? await loadCopyLayer(issueKey, activeId, record.copyLayers)
    : null;

  const findings = [];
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

  const fullText = copyLayer.blocks.map((b) => b.text).join(' \n ');

  for (const rule of guideline.rules) {
    if (rule.pattern) {
      const rx = new RegExp(rule.pattern, 'i');
      for (const block of copyLayer.blocks) {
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
  for (const block of copyLayer.blocks) {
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

  findings.push(...findUndersizedDisclaimers(copyLayer.blocks));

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
