import Resolver from '@forge/resolver';
import api, { route, webTrigger } from '@forge/api';
import crypto from 'node:crypto';
import { kvs } from '@forge/kvs';
import {
  assertIssuePermission,
  assertProjectPermission,
  assertSeparationOfDuties,
  computeGate,
  fetchAttachmentSha256,
  fetchLatestProofAttachmentId,
  fetchLiveActiveProofSha256,
  getIngestToken,
  getSodPolicy,
  proofKey,
  saveSodPolicy,
  setIngestToken,
  loadCopyLayer,
  saveCopyLayer,
  loadProofRecord,
  saveProofRecord,
  trackIngestedAttachmentIds,
  uploadJiraAttachment,
  fetchConfluenceBrandGuidelines,
  auditAndPinBrandViolations,
  stampApproval,
  getGuidelineImpact,
  getComplianceRadar,
  listBrowsableProjectKeys,
  listLockBoxTemplates,
  saveLockBoxTemplate,
  BUILT_IN_RULES_SOURCE,
  SEEDED_BRAND_GUIDE_TITLE
} from './storage';
import { fetchCampaignContext } from './twg';
import {
  ISSUE_KEY_RX,
  appendHashedAuditEntry,
  buildCertificateBundle,
  findFingerprintMismatch,
  verifyRecordAuditChain,
  clearApprovalFields,
  isPdfAttachment,
  isProofAttachment,
  matchesMagicBytes,
  normalizeCopyBlocks,
  normalizeIssueKey,
  normalizeProjectKey,
  normalizeProofMime,
  validateFreezeZones,
  validatePins,
  validateIngestFile,
  extractAddedAttachments,
  appendPinReply,
  collectLinkedIssueKeys,
  mapLinkedIssuesResponse,
  isGatedTransition,
  buildAdfDescription
} from './proofHelpers';

const MAX_ATTACHMENT_DATA_BYTES = 10 * 1024 * 1024;
const MAX_CERTIFICATE_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_ID_RX = /^\d+$/;
const SHA256_RX = /^[a-f0-9]{64}$/i;
const UPLOAD_ID_RX = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_UPLOAD_CHUNKS = 40;
const MAX_UPLOAD_CHUNK_CHARS = 180_000;
const UPLOAD_CHUNK_KEY = (issueKey, uploadId, chunkIndex) => `upload_chunk:${issueKey}:${uploadId}:${chunkIndex}`;
const TAMPER_DRILL_MARK = ' [UNAUTHORIZED EDIT: approval record forged by tamper drill]';

const resolver = new Resolver();

async function fetchCurrentUserDisplayName() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/myself`);
    if (res.ok) {
      const data = await res.json();
      const name = typeof data?.displayName === 'string' ? data.displayName.trim() : '';
      if (name) return name;
    }
  } catch (err) {
    console.warn('fetchCurrentUserDisplayName fallback:', err?.message || err);
  }
  return 'Jira User';
}

function requireIssueKey(req) {
  const issueKey = normalizeIssueKey(req.payload?.issueKey || req.context?.extension?.issue?.key);
  if (!issueKey) {
    throw new Error('A valid issueKey (e.g. MKT-12) is required.');
  }
  return issueKey;
}

function resolveProjectKey(req) {
  const issueKey = String(req.payload?.issueKey || req.context?.extension?.issue?.key || '');
  const projectKey = normalizeProjectKey(
    req.payload?.projectKey || req.context?.extension?.project?.key || issueKey.split('-')[0] || ''
  );
  if (!projectKey) {
    throw new Error('A valid projectKey or issueKey is required.');
  }
  return projectKey;
}

async function fetchIssueSummaryAndAttachments(issueKey) {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,status,attachment,project`
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Failed to fetch issue ${issueKey} (${res.status}): ${txt}`);
  }
  const data = await res.json();
  const attachments = (data.fields?.attachment || [])
    .filter(isProofAttachment)
    .filter((a) => !a.filename.startsWith('PROOFLOCK_CERTIFICATE_'))
    .sort((a, b) => new Date(a.created).getTime() - new Date(b.created).getTime())
    .map((a, idx) => {
      const kind = isPdfAttachment(a) ? 'pdf' : 'image';
      return {
        id: String(a.id),
        filename: a.filename,
        mimeType: a.mimeType || (kind === 'pdf' ? 'application/pdf' : 'image/png'),
        kind,
        size: a.size || 0,
        created: a.created,
        author: a.author?.displayName || 'Team Member',
        versionNumber: idx + 1
      };
    });

  return {
    issueKey,
    projectKey: data.fields?.project?.key || issueKey.split('-')[0],
    summary: data.fields?.summary || issueKey,
    status: data.fields?.status?.name || 'Unknown',
    attachments
  };
}

async function fetchLinkedIssues(record) {
  const keys = collectLinkedIssueKeys(record);
  if (keys.length === 0) return {};

  const safeKeys = keys.filter((k) => ISSUE_KEY_RX.test(k.toUpperCase()));
  if (safeKeys.length === 0) return {};

  try {
    const jql = `key in (${safeKeys.join(',')})`;
    const res = await api.asUser().requestJira(
      route`/rest/api/3/search/jql?jql=${jql}&fields=summary,status,assignee`
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.warn(`fetchLinkedIssues JQL failed (${res.status}): ${txt}`);
      return {};
    }
    const data = await res.json();
    return mapLinkedIssuesResponse(data.issues);
  } catch (err) {
    console.warn('fetchLinkedIssues error:', err.message);
    return {};
  }
}

async function hydrateCopyLayersForView(issueKey, record) {
  const ids = [...new Set([record.baselineAttachmentId, record.activeAttachmentId].filter(Boolean))];
  if (ids.length === 0) return record;
  const copyLayers = { ...(record.copyLayers || {}) };
  await Promise.all(
    ids.map(async (attId) => {
      const layer = await loadCopyLayer(issueKey, attId, record.copyLayers);
      if (layer) copyLayers[String(attId)] = layer;
    })
  );
  return { ...record, copyLayers };
}

resolver.define('getContextInfo', async (req) => {
  const ext = req.context?.extension || {};
  return {
    moduleKey: req.context?.moduleKey || ext.moduleKey || null,
    moduleType: ext.type || req.context?.moduleType || null,
    issueKey: ext.issue?.key || null,
    projectKey: ext.project?.key || null,
    accountId: req.context?.accountId || null
  };
});

resolver.define('getProofState', async (req) => {
  const rawKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!rawKey) {
    return { error: 'No issueKey provided.' };
  }
  const issueKey = normalizeIssueKey(rawKey);
  if (!issueKey) {
    throw new Error('A valid issueKey (e.g. MKT-12) is required.');
  }

  const [issueInfo, record, currentUserName] = await Promise.all([
    fetchIssueSummaryAndAttachments(issueKey),
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);

  const latestAttachmentId =
    issueInfo.attachments[issueInfo.attachments.length - 1]?.id || null;

  if (issueInfo.attachments.length > 0) {
    const validIds = new Set(issueInfo.attachments.map((a) => a.id));
    if (!record.baselineAttachmentId || !validIds.has(record.baselineAttachmentId)) {
      record.baselineAttachmentId = issueInfo.attachments[0].id;
    }
    if (
      !record.activeAttachmentId ||
      !validIds.has(record.activeAttachmentId) ||
      record.activeAttachmentId !== latestAttachmentId
    ) {
      record.activeAttachmentId = latestAttachmentId;
    }
  }

  const [linkedIssues, hydratedRecord, sodPolicy] = await Promise.all([
    fetchLinkedIssues(record),
    hydrateCopyLayersForView(issueKey, record),
    getSodPolicy(issueInfo.projectKey)
  ]);

  const auditChain = verifyRecordAuditChain(record);
  const selfApprovalWarning = Boolean(
    record.uploadedByAccountId &&
    req.context?.accountId &&
    record.uploadedByAccountId === req.context.accountId
  );

  return {
    ...issueInfo,
    latestAttachmentId,
    currentUserName,
    record: hydratedRecord,
    linkedIssues,
    auditChain,
    certificate: buildCertificateBundle(record),
    strictSod: sodPolicy.strict,
    selfApprovalWarning
  };
});

resolver.define('verifyAuditLedger', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'BROWSE_PROJECTS');
  const record = await loadProofRecord(issueKey);
  return { ok: true, ...verifyRecordAuditChain(record) };
});

resolver.define('getSodPolicy', async (req) => {
  const projectKey = resolveProjectKey(req);
  await assertProjectPermission(projectKey, 'BROWSE_PROJECTS');
  return { projectKey, ...(await getSodPolicy(projectKey)) };
});

// Only a project admin can change who may approve. EDIT_ISSUES alone would let an uploader turn SoD off and self-approve.
resolver.define('saveSodPolicy', async (req) => {
  const projectKey = resolveProjectKey(req);
  await assertProjectPermission(projectKey, 'ADMINISTER_PROJECTS');
  const currentUserName = await fetchCurrentUserDisplayName();
  const accountId = req.context?.accountId || null;
  const actor = accountId ? `${currentUserName} (${accountId})` : currentUserName;
  const policy = await saveSodPolicy(projectKey, { strict: Boolean(req.payload?.strict) }, { actor });
  return {
    ok: true,
    projectKey,
    strict: policy.strict,
    strictSod: policy.strict
  };
});

resolver.define('getAttachmentData', async (req) => {
  const attachmentId = String(req.payload?.attachmentId || '').trim();
  if (!ATTACHMENT_ID_RX.test(attachmentId)) {
    throw new Error('A valid numeric attachmentId is required.');
  }
  const res = await api.asUser().requestJira(
    route`/rest/api/3/attachment/content/${attachmentId}`
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Failed to fetch attachment ${attachmentId} (${res.status}): ${txt}`);
  }
  const contentLength = Number(res.headers?.get?.('content-length') || 0);
  if (contentLength > MAX_ATTACHMENT_DATA_BYTES) {
    throw new Error('Attachment exceeds the 10 MB viewer limit.');
  }
  const safeMime = normalizeProofMime(res.headers?.get?.('content-type'));
  if (!safeMime) {
    throw new Error('Unsupported attachment content type.');
  }
  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength > MAX_ATTACHMENT_DATA_BYTES) {
    throw new Error('Attachment exceeds the 10 MB viewer limit.');
  }
  const base64 = Buffer.from(arrayBuf).toString('base64');
  return {
    attachmentId,
    mimeType: safeMime,
    sizeBytes: arrayBuf.byteLength,
    dataUri: `data:${safeMime};base64,${base64}`
  };
});

resolver.define('saveProofMutations', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');

  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);

  // Fail closed: without the live Jira attachment list, the server cannot tell which proof is the newest,
  // so it must not accept evaluation results that could clear pendingVerification.
  const issueInfo = await fetchIssueSummaryAndAttachments(issueKey);
  const attachments = issueInfo.attachments || [];

  const validIds = new Set(attachments.map((a) => a.id));
  const latestAttachmentId =
    attachments.length > 0
      ? attachments[attachments.length - 1].id
      : record.activeAttachmentId || null;

  if (attachments.length > 0) {
    if (!record.baselineAttachmentId || !validIds.has(record.baselineAttachmentId)) {
      record.baselineAttachmentId = attachments[0].id;
    }
    if (!record.activeAttachmentId || !validIds.has(record.activeAttachmentId)) {
      record.activeAttachmentId = latestAttachmentId;
    }
  }

  if (req.payload.baselineAttachmentId !== undefined) {
    const requestedBase = req.payload.baselineAttachmentId ? String(req.payload.baselineAttachmentId) : null;
    const effectiveActive = latestAttachmentId || record.activeAttachmentId;
    if (requestedBase && effectiveActive && requestedBase === String(effectiveActive)) {
      if ((record.freezeZones || []).some((z) => z.violated)) {
        throw new Error(
          'Cannot set baseline to the active proof while a Freeze-Magnet is violated. Resolve or reset Lock Boxes first.'
        );
      }
      if (
        attachments.length > 1 &&
        (record.freezeZones || []).length > 0 &&
        req.payload.confirmBaselineReset !== true
      ) {
        throw new Error(
          'Cannot set baseline to the newest proof while Lock Boxes exist. Pass confirmBaselineReset: true to reset Lock Boxes.'
        );
      }
    }
    if (attachments.length === 0 || !requestedBase || validIds.has(requestedBase)) {
      record.baselineAttachmentId = requestedBase;
    }
  }

  if (req.payload.activeAttachmentId !== undefined) {
    if (attachments.length > 0 && latestAttachmentId) {
      record.activeAttachmentId = latestAttachmentId;
    } else if (!record.activeAttachmentId) {
      record.activeAttachmentId = req.payload.activeAttachmentId;
    } else if (!record.pendingVerification && String(req.payload.activeAttachmentId) === String(record.activeAttachmentId)) {
      record.activeAttachmentId = req.payload.activeAttachmentId;
    }
  } else if (attachments.length > 0 && latestAttachmentId && record.activeAttachmentId !== latestAttachmentId) {
    record.activeAttachmentId = latestAttachmentId;
  }

  if (req.payload.freezeZones !== undefined) {
    const existingZonesById = new Map((record.freezeZones || []).map((z) => [z.id, z]));
    const rawZones = Array.isArray(req.payload.freezeZones) ? req.payload.freezeZones : [];
    const validatedZones = validateFreezeZones(req.payload.freezeZones).map((z, idx) => {
      const rawZone = rawZones[idx];
      const existingZone = existingZonesById.get(z.id);
      let zone = z;
      if (!existingZone && zone.owner === 'Reviewer') {
        zone = { ...zone, owner: currentUserName };
      }
      // The server decides "violated" from the measured drift, so a client cannot mark a drifted zone as passing.
      // If the caller omitted driftPct on an existing zone, preserve the stored driftPct and violated state.
      if (rawZone && typeof rawZone.driftPct === 'number') {
        const tolerancePct = typeof zone.tolerancePct === 'number' ? zone.tolerancePct : 1.5;
        zone = { ...zone, violated: zone.driftPct > tolerancePct };
      } else if (existingZone) {
        const storedDrift = Number.isFinite(Number(existingZone.driftPct)) ? Number(existingZone.driftPct) : 0;
        zone = { ...zone, driftPct: storedDrift, violated: Boolean(existingZone.violated) };
      }
      return zone;
    });

    const keptZoneIds = new Set(validatedZones.map((z) => z.id));
    const deletedZones = (record.freezeZones || []).filter((z) => !keptZoneIds.has(z.id));
    if (deletedZones.length > 0) {
      record.auditLog = appendHashedAuditEntry(record.auditLog, {
        actor: currentUserName,
        action: 'FREEZE_ZONE_DELETED',
        detail: `Deleted ${deletedZones.length} Freeze-Magnet(s): ${deletedZones.map((z) => z.label || z.id).join(', ')}.`
      });
    }
    record.freezeZones = validatedZones;
    const zonesEvaluated =
      validatedZones.length === 0 ||
      validatedZones.every(
        (z) => typeof z.violated === 'boolean' && typeof z.driftPct === 'number' && Number.isFinite(z.driftPct)
      );
    if (zonesEvaluated) {
      const effectiveLatest = latestAttachmentId || record.activeAttachmentId;
      const evaluatedMatch =
        Boolean(effectiveLatest) &&
        String(req.payload.evaluatedAttachmentId || '') === String(effectiveLatest);
      const validComparison =
        attachments.length <= 1 ||
        String(record.baselineAttachmentId || '') !== String(effectiveLatest || '');
      const allZonesEvaluatedForLatest =
        validatedZones.length === 0 ||
        validatedZones.every(
          (z) => Boolean(z.evaluatedAttachmentId) && String(z.evaluatedAttachmentId) === String(effectiveLatest)
        );
      if (evaluatedMatch && validComparison && allZonesEvaluatedForLatest) {
        record.pendingVerification = false;
      }
    }
  }
  if (req.payload.pins !== undefined) {
    const existingPinIds = new Set((record.pins || []).map((p) => p.id));
    const nextPins = validatePins(req.payload.pins).map((p) => {
      if (!existingPinIds.has(p.id) && (!p.author || p.author === 'Reviewer')) {
        return { ...p, author: currentUserName };
      }
      return p;
    });

    // Rovo pins are compliance findings, so removing one must leave a trace in the audit chain.
    const keptPinIds = new Set(nextPins.map((p) => p.id));
    const deletedRovoPins = (record.pins || []).filter((p) => p.authorType === 'rovo' && !keptPinIds.has(p.id));
    if (deletedRovoPins.length > 0) {
      record.auditLog = appendHashedAuditEntry(record.auditLog, {
        actor: currentUserName,
        action: 'ROVO_PIN_DELETED',
        detail: `Deleted ${deletedRovoPins.length} Rovo compliance pin(s): ${deletedRovoPins.map((p) => p.title || p.id).join(', ')}.`
      });
    }
    record.pins = nextPins;
  }
  if (req.payload.auditEntry) {
    const rawActor = typeof req.payload.auditEntry.actor === 'string' ? req.payload.auditEntry.actor.trim() : '';
    const actor = !rawActor || rawActor === 'Reviewer' || rawActor === 'ProofLock Studio'
      ? currentUserName
      : rawActor;
    record.auditLog = appendHashedAuditEntry(record.auditLog, {
      actor,
      action: req.payload.auditEntry.action || 'UPDATE',
      detail: req.payload.auditEntry.detail || ''
    });
  }
  if (req.payload.clearApproval) {
    clearApprovalFields(record);
  }

  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return { ok: true, record: hydrated };
});

// Live tamper drill: forge one historical audit entry in place (its stored hash is left unchanged),
// prove verifyAuditChain() catches it at the exact index, and freeze the Publish Gate until cleared.
resolver.define('runTamperDrill', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);
  if (record.tamperDrill) {
    throw new Error(`A tamper drill is already active on ${issueKey}. Clear it first.`);
  }
  const chainBefore = verifyRecordAuditChain(record);
  if (!chainBefore.valid) {
    throw new Error(`The audit chain on ${issueKey} is already broken at entry ${chainBefore.brokenIndex}. A drill cannot run on a broken chain.`);
  }
  if ((record.auditLog || []).length === 0) {
    throw new Error(`${issueKey} has no audit history yet. Upload a proof or seed the demo first.`);
  }

  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: currentUserName,
    action: 'TAMPER_DRILL_STARTED',
    detail: 'Tamper drill started: one historical audit entry will be edited without re-hashing.'
  });
  // Index 0 is the drill marker, so index 1 is the newest historical entry.
  const tamperedIndex = 1;
  const target = record.auditLog[tamperedIndex];
  if (typeof target?.entryHash !== 'string' || !target.entryHash) {
    throw new Error(`The newest historical audit entry on ${issueKey} has no SHA-256 hash (legacy entry). A drill needs a hashed entry.`);
  }
  record.tamperDrill = {
    entryHash: target.entryHash,
    originalDetail: target.detail,
    startedAt: record.auditLog[0].at,
    startedBy: currentUserName
  };
  record.auditLog[tamperedIndex] = { ...target, detail: `${target.detail}${TAMPER_DRILL_MARK}` };
  record.tamperFrozen = true;

  const chain = verifyRecordAuditChain(record);
  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return {
    ok: true,
    issueKey,
    tamperFrozen: saved.tamperFrozen === true,
    tamperedIndex,
    tamperedEntryHash: target.entryHash,
    detected: !chain.valid && chain.brokenIndex === tamperedIndex,
    auditChain: chain,
    error: null,
    record: hydrated
  };
});

resolver.define('clearTamperDrill', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);
  const drill = record.tamperDrill;
  if (!drill) {
    throw new Error(`No tamper drill is active on ${issueKey}.`);
  }
  let restored = false;
  record.auditLog = (record.auditLog || []).map((entry) => {
    if (entry?.entryHash !== drill.entryHash) return entry;
    restored = true;
    return { ...entry, detail: drill.originalDetail };
  });

  // Unfreeze only when the drilled entry was found and restored AND the whole chain verifies.
  // A missing drilled entry or a real tamper elsewhere keeps the gate frozen.
  const chain = verifyRecordAuditChain(record);
  record.tamperDrill = null;
  record.tamperFrozen = !(restored && chain.valid);
  let error = null;
  if (!restored) {
    error = 'The drilled audit entry was not found, so the forged edit could not be restored. Publish Gate stays frozen.';
  } else if (!chain.valid) {
    error = `The audit chain is still broken at entry ${chain.brokenIndex}. Publish Gate stays frozen.`;
  }
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: currentUserName,
    action: 'TAMPER_DRILL_CLEARED',
    detail: error
      ? `Tamper drill cleared, but the chain is not verified. ${error}`
      : 'Tamper drill cleared: forged entry restored and SHA-256 chain verified. Publish Gate unfrozen.'
  });

  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return {
    ok: !saved.tamperFrozen,
    issueKey,
    tamperFrozen: saved.tamperFrozen === true,
    restored,
    auditChain: verifyRecordAuditChain(saved),
    error,
    record: hydrated
  };
});

resolver.define('saveCopyLayers', async (req) => {
  const issueKey = requireIssueKey(req);
  const { attachmentId, blocks, force = false } = req.payload || {};
  const attKey = String(attachmentId || '').trim();
  if (!attKey) {
    throw new Error('attachmentId is required');
  }
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');

  const normalized = normalizeCopyBlocks(blocks);
  const record = await loadProofRecord(issueKey);
  const existing = await loadCopyLayer(issueKey, attKey, record.copyLayers);

  if (!force && Array.isArray(existing?.blocks) && existing.blocks.length > 0) {
    return { ok: true, skipped: true, record };
  }

  if (existing && JSON.stringify(existing.blocks || []) === JSON.stringify(normalized)) {
    return { ok: true, skipped: true, record };
  }

  const savedLayer = await saveCopyLayer(issueKey, attKey, normalized);
  return {
    ok: true,
    skipped: false,
    record: {
      ...record,
      copyLayers: { ...(record.copyLayers || {}), [attKey]: savedLayer }
    }
  };
});

resolver.define('addPinReply', async (req) => {
  const issueKey = requireIssueKey(req);
  const { pinId, text, author } = req.payload || {};
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');

  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);
  const trimmedAuthor = typeof author === 'string' ? author.trim() : '';
  const replyAuthor = !trimmedAuthor || trimmedAuthor === 'Reviewer' ? currentUserName : trimmedAuthor;
  const { pins, reply } = appendPinReply(record.pins, { pinId, text, author: replyAuthor });
  record.pins = pins;
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    at: reply.createdAt,
    actor: reply.author,
    action: 'PIN_REPLY',
    detail: `Replied on pin ${pinId}: "${reply.text.slice(0, 80)}"`
  });

  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return { ok: true, reply, record: hydrated };
});

resolver.define('createLinkedJiraTask', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const { pinId, freezeZoneId, summary, description } = req.payload || {};

  const record = await loadProofRecord(issueKey);
  const targetPin = pinId
    ? (record.pins || []).find((p) => p.id === pinId) || null
    : null;
  const targetZone = freezeZoneId
    ? (record.freezeZones || []).find((z) => z.id === freezeZoneId) || null
    : null;

  let projectKey = req.context?.extension?.project?.key || issueKey.split('-')[0];
  let parentSummary = '';
  try {
    const parentRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=project,summary`
    );
    if (parentRes.ok) {
      const parentData = await parentRes.json();
      projectKey = parentData.fields?.project?.key || projectKey;
      parentSummary = parentData.fields?.summary || '';
    }
  } catch (err) {
    console.warn(`createLinkedJiraTask parent lookup fallback (${issueKey}):`, err.message);
  }

  let issueTypeId = null;
  try {
    const metaRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`
    );
    if (metaRes.ok) {
      const meta = await metaRes.json();
      const types = meta.issueTypes || meta.values || [];
      const task =
        types.find((t) => /^task$/i.test(t.name) && !t.subtask) ||
        types.find((t) => /task|story/i.test(t.name) && !t.subtask) ||
        types.find((t) => !t.subtask) ||
        types[0];
      issueTypeId = task?.id || null;
    }
  } catch (err) {
    console.warn(`createLinkedJiraTask createmeta lookup fallback (${projectKey}):`, err.message);
  }

  const defaultSummary = targetPin
    ? `[PROOFLOCK] Fix: ${targetPin.title || targetPin.text?.slice(0, 60) || 'Proof feedback'} (${issueKey})`
    : targetZone
      ? `[PROOFLOCK] Restore Lock Box: ${targetZone.label} (${issueKey})`
      : `[PROOFLOCK] Creative Fix for ${issueKey}`;
  const taskSummary =
    typeof summary === 'string' && summary.trim().length > 0
      ? summary.trim()
      : defaultSummary;

  const adfLines = [
    `Created from PROOFLOCK Creative Proofing on parent issue ${issueKey}${parentSummary ? ` (${parentSummary})` : ''}.`,
    targetPin
      ? `Source Pin (${targetPin.severity || 'info'}): ${targetPin.title || 'Feedback Pin'} - ${targetPin.text || ''}`
      : null,
    targetZone
      ? `Source Lock Box: ${targetZone.label} (Owner: ${targetZone.owner || 'Compliance'}, Drift: ${Number(targetZone.driftPct || 0).toFixed(1)}% / Tolerance: ${Number(targetZone.tolerancePct ?? 1.5)}%)`
      : null,
    typeof description === 'string' && description.trim().length > 0
      ? `Details: ${description.trim()}`
      : null
  ];

  const createBody = {
    fields: {
      project: { key: projectKey },
      summary: taskSummary,
      description: buildAdfDescription(adfLines),
      ...(issueTypeId ? { issuetype: { id: issueTypeId } } : { issuetype: { name: 'Task' } })
    }
  };

  const createRes = await api.asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(createBody)
  });
  if (!createRes.ok) {
    const errTxt = await createRes.text().catch(() => '');
    throw new Error(`Could not create linked Jira task (${createRes.status}): ${errTxt}`);
  }
  const created = await createRes.json();

  try {
    const linkRes = await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: { name: 'Relates' },
        inwardIssue: { key: created.key },
        outwardIssue: { key: issueKey }
      })
    });
    if (!linkRes.ok) {
      const errTxt = await linkRes.text().catch(() => '');
      console.warn(`issueLink (${created.key} -> ${issueKey}) skipped (${linkRes.status}): ${errTxt}`);
    }
  } catch (linkErr) {
    console.warn(`issueLink (${created.key} -> ${issueKey}) error:`, linkErr.message);
  }

  if (pinId) {
    record.pins = (record.pins || []).map((p) =>
      p.id === pinId ? { ...p, linkedIssueKey: created.key } : p
    );
  }
  if (freezeZoneId) {
    record.freezeZones = (record.freezeZones || []).map((z) =>
      z.id === freezeZoneId ? { ...z, linkedIssueKey: created.key } : z
    );
  }

  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: 'ProofLock Studio',
    action: 'LINKED_TASK_CREATED',
    detail: `Created linked Jira task ${created.key}: "${taskSummary}"`
  });

  const saved = await saveProofRecord(issueKey, record, { projectKey });
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return {
    ok: true,
    linkedIssueKey: created.key,
    linkedIssueStatus: 'To Do',
    record: hydrated
  };
});

resolver.define('getIssueTransitions', async (req) => {
  const issueKey = requireIssueKey(req);
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/transitions`
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Failed to fetch transitions for ${issueKey} (${res.status}): ${txt}`);
  }
  const data = await res.json();
  const transitions = (data.transitions || []).map((t) => ({
    id: String(t.id),
    name: t.name,
    toName: t.to?.name || t.name,
    toCategory: t.to?.statusCategory?.key || 'undefined'
  }));
  return { transitions };
});

// The one publish check for the Jira workflow validator and the in-app transition.
// Returns null when publish may go ahead, or the reason it is blocked.
// Throws when Jira cannot be read, so every caller fails closed.
async function findPublishBlocker(issueKey, record, { useApp }) {
  const latestAttachmentId = await fetchLatestProofAttachmentId(issueKey, { useApp });
  const activeAttachmentId = record.activeAttachmentId ? String(record.activeAttachmentId) : null;
  if (latestAttachmentId && activeAttachmentId !== latestAttachmentId) {
    return 'a newer proof attachment has not been verified yet.';
  }
  if (!verifyRecordAuditChain(record).valid) {
    return 'audit chain tamper detected.';
  }

  const policy = await getSodPolicy(issueKey.split('-')[0]);
  const liveSha256 = activeAttachmentId ? await fetchAttachmentSha256(activeAttachmentId, { useApp }) : null;
  const gate = computeGate(record, { strictSod: policy.strict, currentSha256: liveSha256 });
  if (!gate.allowed) {
    return gate.summary.replace(/^Blocked:\s*/, '');
  }

  // Strict SoD without an approval is already blocked by computeGate above.
  if (!record.approvedAt) return null;
  // An approval from before proof fingerprints existed only counts where approval is optional.
  if (!record.approvedFingerprint && !policy.strict) return null;
  const mismatch = findFingerprintMismatch(record, liveSha256);
  return mismatch ? `${mismatch}.` : null;
}

async function transitionIssue(req) {
  const issueKey = requireIssueKey(req);
  const { transitionId } = req.payload || {};
  if (!transitionId) {
    throw new Error('transitionId is required');
  }

  // Always resolve transition metadata live from Jira and fail closed if lookup fails.
  let matched = null;
  try {
    const metaRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}/transitions`
    );
    if (!metaRes.ok) {
      return {
        ok: false,
        blocked: true,
        error: `Could not verify Jira transition metadata (${metaRes.status}).`
      };
    }
    const metaData = await metaRes.json();
    matched = (metaData.transitions || []).find(
      (t) => String(t.id) === String(transitionId)
    );
  } catch (err) {
    return {
      ok: false,
      blocked: true,
      error: `Could not verify Jira transition metadata: ${err?.message || err}`
    };
  }

  if (!matched) {
    return {
      ok: false,
      blocked: true,
      error: `Transition ${transitionId} is not available for ${issueKey}.`
    };
  }

  const record = await loadProofRecord(issueKey);
  const targetName = matched.to?.name || matched.name || '';
  const targetCategory = matched.to?.statusCategory?.key || '';
  const gated = isGatedTransition({
    transitionName: matched.name || '',
    toName: targetName,
    toCategory: targetCategory
  });
  if (gated) {
    // record.gate covers zones, pins, pending verification, and the audit chain.
    if (!record.gate.allowed) {
      return { ok: false, blocked: true, error: record.gate.summary };
    }
    let blocker;
    try {
      blocker = await findPublishBlocker(issueKey, record, { useApp: false });
    } catch (err) {
      return {
        ok: false,
        blocked: true,
        error: `PROOFLOCK could not verify the current proof attachment: ${err?.message || err}`
      };
    }
    if (blocker) {
      return { ok: false, blocked: true, error: `Blocked: ${blocker}` };
    }
  }

  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/transitions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: String(transitionId) } })
    }
  );
  if (!res.ok) {
    const errData = await res.json().catch(() => null);
    const errMsg =
      errData?.errorMessages?.join(' ') ||
      Object.values(errData?.errors || {}).join(' ') ||
      `Transition failed (${res.status})`;
    return {
      ok: false,
      blocked: res.status === 400,
      error: errMsg
    };
  }

  let newStatus = targetName || 'Updated';
  try {
    const statusRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=status`
    );
    if (statusRes.ok) {
      const statusData = await statusRes.json();
      newStatus = statusData.fields?.status?.name || newStatus;
    }
  } catch (err) {
    console.warn(`transitionIssue post-status lookup skipped (${issueKey}):`, err.message);
  }

  return { ok: true, newStatus };
}

resolver.define('runIssueTransition', transitionIssue);

resolver.define('runBrandAudit', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const result = await auditAndPinBrandViolations(issueKey);
  const record = await hydrateCopyLayersForView(issueKey, await loadProofRecord(issueKey));
  return { ok: true, result, record };
});

resolver.define('seedGoldenDemo', async (req) => {
  const rawIssueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const rawProjectKey = req.payload?.projectKey || req.context?.extension?.project?.key;
  let issueKey = rawIssueKey ? normalizeIssueKey(rawIssueKey) : '';
  if (rawIssueKey && !issueKey) {
    throw new Error('A valid issueKey (e.g. MKT-12) is required.');
  }
  const projectKey = rawProjectKey ? normalizeProjectKey(rawProjectKey) : '';
  if (rawProjectKey && !projectKey) {
    throw new Error('A valid projectKey is required.');
  }

  let createdNewIssue = false;
  if (!issueKey && projectKey) {
    const metaRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`
    );
    let issueTypeId = null;
    if (metaRes.ok) {
      const meta = await metaRes.json();
      const types = meta.issueTypes || meta.values || [];
      const task = types.find((t) => /task|story/i.test(t.name) && !t.subtask) || types.find((t) => !t.subtask) || types[0];
      issueTypeId = task?.id || null;
    }

    const createBody = {
      fields: {
        project: { key: projectKey },
        summary: 'NovaCard Pro Q1 Launch Banner - Legal & Brand Creative Proof',
        ...(issueTypeId ? { issuetype: { id: issueTypeId } } : { issuetype: { name: 'Task' } })
      }
    };
    const createRes = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody)
    });
    if (!createRes.ok) {
      const errTxt = await createRes.text().catch(() => '');
      throw new Error(`Could not create demo Jira issue (${createRes.status}): ${errTxt}`);
    }
    const created = await createRes.json();
    issueKey = created.key;
    createdNewIssue = true;
  }

  if (!issueKey) {
    throw new Error('Open a Jira issue or project to seed the Golden Demo.');
  }
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');

  const record = await loadProofRecord(issueKey);
  if (record.tamperFrozen === true) {
    throw new Error(
      `${issueKey} is tamper-frozen and cannot be overwritten by the demo seeder. Resolve the tamper freeze first.`
    );
  }
  if (
    !createdNewIssue &&
    ((record.freezeZones || []).length > 0 || (record.pins || []).length > 0) &&
    req.payload?.confirmOverwrite !== true
  ) {
    throw new Error(
      `${issueKey} already has existing Lock Boxes or pins. Pass confirmOverwrite: true to overwrite it with the Golden Demo.`
    );
  }

  const { DEMO_BANNERS, DEMO_COPY_LAYERS } = await import('./demoAssets');
  const v1 = await uploadJiraAttachment(
    issueKey,
    'novacard_banner_v1.png',
    'image/png',
    Buffer.from(DEMO_BANNERS['novacard_banner_v1.png'], 'base64')
  );
  const v2 = await uploadJiraAttachment(
    issueKey,
    'novacard_banner_v2_agency.png',
    'image/png',
    Buffer.from(DEMO_BANNERS['novacard_banner_v2_agency.png'], 'base64')
  );

  const v1Id = String(v1.id);
  const v2Id = String(v2.id);

  await Promise.all([
    saveCopyLayer(issueKey, v1Id, DEMO_COPY_LAYERS['novacard_banner_v1.png'].blocks),
    saveCopyLayer(issueKey, v2Id, DEMO_COPY_LAYERS['novacard_banner_v2_agency.png'].blocks)
  ]);

  record.baselineAttachmentId = v1Id;
  record.activeAttachmentId = v2Id;
  record.uploadedByAccountId = req.context?.accountId || null;
  record.ingestedAttachmentIds = trackIngestedAttachmentIds(record.ingestedAttachmentIds, [v1Id, v2Id]);
  record.pendingVerification = true;
  clearApprovalFields(record);

  record.freezeZones = [
    {
      id: 'fz-fdic-disclaimer',
      label: 'FDIC & APR Legal Disclaimer',
      owner: 'Legal Compliance',
      xPct: 4.3,
      yPct: 84.4,
      wPct: 91.4,
      hPct: 11.4,
      tolerancePct: 1.5,
      driftPct: 0,
      violated: false,
      baselineAttachmentId: v1Id
    },
    {
      id: 'fz-price-badge',
      label: 'Approved $59/mo Price Badge',
      owner: 'Finance & Pricing',
      xPct: 5.2,
      yPct: 55.2,
      wPct: 21.8,
      hPct: 14.6,
      tolerancePct: 1.5,
      driftPct: 0,
      violated: false,
      baselineAttachmentId: v1Id
    }
  ];

  record.pins = [
    {
      id: 'pin-seed-1',
      attachmentId: v2Id,
      xPct: 40,
      yPct: 62,
      severity: 'info',
      author: 'Maya (Brand Lead)',
      authorType: 'human',
      title: 'Larger CTA looks sharper',
      text: 'Love the bolder CTA weight in v2 - check that the footer disclaimer did not shift.',
      resolved: false,
      createdAt: new Date().toISOString()
    }
  ];

  let confluenceBrandGuide;
  try {
    const guide = await ensureConfluenceBrandGuide();
    confluenceBrandGuide = {
      status: guide.created ? 'created' : 'linked',
      page: guide.page
    };
  } catch (err) {
    console.warn('seedGoldenDemo: Confluence Brand Guide skipped:', err?.message);
    confluenceBrandGuide = { status: 'unavailable', page: null, error: err?.message || String(err) };
  }

  const now = new Date().toISOString();
  let seededAudit = appendHashedAuditEntry([], {
    at: now,
    actor: 'PROOFLOCK Demo Seeder',
    action: 'SEEDED_DEMO',
    detail: 'Uploaded NovaCard Pro v1 (baseline) + v2 (agency revision) and locked 2 Legal Freeze-Magnets.'
  });
  seededAudit = appendHashedAuditEntry(seededAudit, {
    at: now,
    actor: 'PROOFLOCK Demo Seeder',
    action: 'CONFLUENCE_BRAND_GUIDE',
    detail:
      confluenceBrandGuide.status === 'unavailable'
        ? `Confluence Brand Guide not available; using ${BUILT_IN_RULES_SOURCE}.`
        : `${confluenceBrandGuide.status === 'created' ? 'Created' : 'Linked'} Confluence Brand Guide "${confluenceBrandGuide.page?.title}".`
  });
  record.auditLog = seededAudit;
  // The seeded audit log replaces any drilled history, so a stale drill freeze must not carry over.
  // The new log is a new chain, so saveProofRecord anchors its new genesis entry.
  record.tamperDrill = null;
  record.tamperFrozen = false;
  record.auditGenesisHash = null;

  const saved = await saveProofRecord(issueKey, record);
  const [issueInfo, hydrated, currentUserName] = await Promise.all([
    fetchIssueSummaryAndAttachments(issueKey),
    hydrateCopyLayersForView(issueKey, saved),
    fetchCurrentUserDisplayName()
  ]);
  const sodPolicy = await getSodPolicy(issueInfo.projectKey);
  const latestAttachmentId =
    issueInfo.attachments[issueInfo.attachments.length - 1]?.id || saved.activeAttachmentId || null;
  const auditChain = verifyRecordAuditChain(saved);
  const selfApprovalWarning = Boolean(
    saved.uploadedByAccountId &&
    req.context?.accountId &&
    saved.uploadedByAccountId === req.context.accountId
  );
  return {
    ok: true,
    issueKey,
    ...issueInfo,
    latestAttachmentId,
    currentUserName,
    record: hydrated,
    auditChain,
    certificate: buildCertificateBundle(saved),
    strictSod: sodPolicy.strict,
    selfApprovalWarning,
    confluenceBrandGuide
  };
});

resolver.define('seedCampaignSuite', async (req) => {
  const rawProjectKey = req.payload?.projectKey || req.context?.extension?.project?.key;
  const projectKey = rawProjectKey ? normalizeProjectKey(rawProjectKey) : '';
  if (!projectKey) {
    throw new Error('Open Loupe Studio inside a Jira project to seed the 3-ticket demo suite.');
  }

  const metaRes = await api.asUser().requestJira(
    route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`
  );
  let issueTypeId = null;
  if (metaRes.ok) {
    const meta = await metaRes.json();
    const types = meta.issueTypes || meta.values || [];
    const task =
      types.find((t) => /task|story/i.test(t.name) && !t.subtask) ||
      types.find((t) => !t.subtask) ||
      types[0];
    issueTypeId = task?.id || null;
  }

  const { DEMO_BANNERS, DEMO_COPY_LAYERS } = await import('./demoAssets');
  const now = new Date().toISOString();

  const specs = [
    {
      summary: 'NovaCard Pro Q1 Launch Banner - Legal & Brand Creative Proof',
      files: ['novacard_banner_v1.png', 'novacard_banner_v2_agency.png'],
      activeIndex: 1,
      approved: false,
      zones: [
        {
          id: 'fz-fdic-disclaimer',
          label: 'FDIC & APR Legal Disclaimer',
          owner: 'Legal Compliance',
          xPct: 4.3,
          yPct: 84.4,
          wPct: 91.4,
          hPct: 11.4,
          tolerancePct: 1.5,
          driftPct: 0,
          violated: false
        },
        {
          id: 'fz-price-badge',
          label: 'Approved $59/mo Price Badge',
          owner: 'Finance & Pricing',
          xPct: 5.2,
          yPct: 55.2,
          wPct: 21.8,
          hPct: 14.6,
          tolerancePct: 1.5,
          driftPct: 0,
          violated: false
        }
      ],
      pin: {
        id: 'pin-suite-1',
        xPct: 40,
        yPct: 62,
        severity: 'info',
        author: 'Maya (Brand Lead)',
        title: 'Larger CTA looks sharper',
        text: 'Check that the footer disclaimer and $59/mo badge did not shift in v2.'
      }
    },
    {
      summary: 'CardioClear 20mg Patient Brochure - FDA Boxed Warning Proof',
      files: [
        'cardioclear_brochure_v1.png',
        'cardioclear_brochure_v2_tampered.png',
        'cardioclear_brochure_v3_fixed.png'
      ],
      activeIndex: 1,
      approved: false,
      zones: [
        {
          id: 'fz-fda-boxed-warning',
          label: 'FDA Boxed Warning',
          owner: 'Medical & Regulatory Affairs',
          xPct: 4.2,
          yPct: 81.5,
          wPct: 91.6,
          hPct: 13.5,
          tolerancePct: 1.5,
          driftPct: 0,
          violated: false
        },
        {
          id: 'fz-dosage-card',
          label: 'Approved 20 mg Dosage',
          owner: 'Clinical Safety',
          xPct: 56.5,
          yPct: 28.0,
          wPct: 39.0,
          hPct: 37.0,
          tolerancePct: 1.5,
          driftPct: 0,
          violated: false
        }
      ],
      pin: {
        id: 'pin-suite-2',
        xPct: 72,
        yPct: 47,
        severity: 'blocker',
        author: 'Dr. Priya Nair (Medical Review)',
        title: 'Dosage altered to 40 mg in v2',
        text: 'v2 changed maintenance dose to 40 mg and truncated the FDA Boxed Warning. Switch active version to v3 to inspect the corrected fix.'
      }
    },
    {
      summary: 'NovaCard Enterprise Pricing Card - v1 to v3 Approved Release',
      files: [
        'enterprise_pricing_v1.png',
        'enterprise_pricing_v2_shift.png',
        'enterprise_pricing_v3_approved.png'
      ],
      activeIndex: 2,
      approved: true,
      zones: [
        {
          id: 'fz-ent-price',
          label: 'Enterprise $149/seat/mo Price',
          owner: 'Finance & Pricing',
          xPct: 55.5,
          yPct: 26.0,
          wPct: 40.0,
          hPct: 39.0,
          tolerancePct: 1.5,
          driftPct: 0,
          violated: false
        },
        {
          id: 'fz-ent-footnote',
          label: 'Annual Billing & FDIC Footnote',
          owner: 'Legal Compliance',
          xPct: 4.5,
          yPct: 84.0,
          wPct: 91.0,
          hPct: 11.5,
          tolerancePct: 1.5,
          driftPct: 0,
          violated: false
        }
      ],
      pin: {
        id: 'pin-suite-3',
        xPct: 24,
        yPct: 68,
        severity: 'info',
        author: 'Alex Chen (Design Ops)',
        title: '1px button polish cleared Lock Boxes',
        text: 'v2 adjusted CTA alignment by 1px with zero Lock Box drift; v3 headline update approved for release.'
      }
    }
  ];

  try {
    await ensureConfluenceBrandGuide();
  } catch (err) {
    console.warn('seedCampaignSuite: Confluence Brand Guide skipped:', err?.message);
  }

  const createdKeys = [];
  for (const spec of specs) {
    const createRes = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          summary: spec.summary,
          ...(issueTypeId ? { issuetype: { id: issueTypeId } } : { issuetype: { name: 'Task' } })
        }
      })
    });
    if (!createRes.ok) {
      const errTxt = await createRes.text().catch(() => '');
      throw new Error(`Could not create demo Jira issue (${createRes.status}): ${errTxt}`);
    }
    const created = await createRes.json();
    const issueKey = created.key;
    createdKeys.push(issueKey);

    const uploadedIds = [];
    for (const filename of spec.files) {
      const att = await uploadJiraAttachment(
        issueKey,
        filename,
        'image/png',
        Buffer.from(DEMO_BANNERS[filename], 'base64')
      );
      const attId = String(att.id);
      uploadedIds.push(attId);
      if (DEMO_COPY_LAYERS[filename]?.blocks) {
        await saveCopyLayer(issueKey, attId, DEMO_COPY_LAYERS[filename].blocks);
      }
    }

    const baselineId = uploadedIds[0];
    const activeId = uploadedIds[spec.activeIndex] || uploadedIds[uploadedIds.length - 1];
    const record = await loadProofRecord(issueKey);
    record.baselineAttachmentId = baselineId;
    record.activeAttachmentId = activeId;
    record.uploadedByAccountId = req.context?.accountId || null;
    record.ingestedAttachmentIds = trackIngestedAttachmentIds(record.ingestedAttachmentIds, uploadedIds);
    record.pendingVerification = !spec.approved;
    record.freezeZones = spec.zones.map((z) => ({ ...z, baselineAttachmentId: baselineId }));
    record.pins = [
      {
        ...spec.pin,
        attachmentId: activeId,
        authorType: 'human',
        resolved: spec.approved,
        createdAt: now
      }
    ];

    let seededAudit = appendHashedAuditEntry([], {
      at: now,
      actor: 'Loupe Demo Seeder',
      action: 'SEEDED_DEMO',
      detail: `Uploaded ${spec.files.length} artwork versions (${spec.files.join(', ')}) and locked ${spec.zones.length} Lock Boxes.`
    });
    if (spec.approved) {
      const { createHash } = await import('node:crypto');
      const liveSha256 = createHash('sha256')
        .update(Buffer.from(DEMO_BANNERS[spec.files[spec.activeIndex]], 'base64'))
        .digest('hex');
      record.approvedAt = now;
      record.approvedBy = 'Legal Compliance Reviewer';
      record.approvedByAccountId = 'demo-legal-reviewer';
      record.approvedAttachmentId = activeId;
      record.approvedSha256 = liveSha256;
      seededAudit = appendHashedAuditEntry(seededAudit, {
        at: now,
        actor: 'Legal Compliance Reviewer',
        action: 'APPROVED_PROOF',
        detail: `Signed off ${spec.files[spec.activeIndex]} with 0 Lock Box drift and verified SHA-256 certificate (${liveSha256.slice(0, 12)}).`
      });
    } else {
      clearApprovalFields(record);
    }
    record.auditLog = seededAudit;
    record.tamperDrill = null;
    record.tamperFrozen = false;
    record.auditGenesisHash = null;
    await saveProofRecord(issueKey, record);
  }

  return { ok: true, createdKeys };
});

resolver.define('uploadFixedV3', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const { DEMO_BANNERS, DEMO_COPY_LAYERS } = await import('./demoAssets');
  const v3 = await uploadJiraAttachment(
    issueKey,
    'novacard_banner_v3_fixed.png',
    'image/png',
    Buffer.from(DEMO_BANNERS['novacard_banner_v3_fixed.png'], 'base64')
  );
  const v3Id = String(v3.id);

  await saveCopyLayer(issueKey, v3Id, DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png'].blocks);

  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);
  record.activeAttachmentId = v3Id;
  record.uploadedByAccountId = req.context?.accountId || null;
  record.ingestedAttachmentIds = trackIngestedAttachmentIds(record.ingestedAttachmentIds, v3Id);
  // The same rule as every other upload: the new version stays unverified until the Light-Table
  // measures each Lock Box against it, and any earlier approval is void.
  record.pendingVerification = Boolean(
    record.baselineAttachmentId &&
    record.baselineAttachmentId !== v3Id &&
    (record.freezeZones || []).length > 0
  );
  clearApprovalFields(record);
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: currentUserName,
    action: 'UPLOADED_V3',
    detail: 'Uploaded novacard_banner_v3_fixed.png as the agency fix. Lock Boxes and brand rules re-check it.'
  });
  await saveProofRecord(issueKey, record);

  // A real brand audit of the v3 copy. Rovo pins on older versions are marked superseded only by this audit,
  // and any finding on v3 gets a new blocker pin.
  const brandAudit = await auditAndPinBrandViolations(issueKey);

  const reloaded = await loadProofRecord(issueKey);
  const [issueInfo, hydrated] = await Promise.all([
    fetchIssueSummaryAndAttachments(issueKey),
    hydrateCopyLayersForView(issueKey, reloaded)
  ]);
  const sodPolicy = await getSodPolicy(issueInfo.projectKey);
  const latestAttachmentId =
    issueInfo.attachments[issueInfo.attachments.length - 1]?.id || reloaded.activeAttachmentId || null;
  const auditChain = verifyRecordAuditChain(reloaded);
  const selfApprovalWarning = Boolean(
    reloaded.uploadedByAccountId &&
    req.context?.accountId &&
    reloaded.uploadedByAccountId === req.context.accountId
  );
  return {
    ok: true,
    ...issueInfo,
    latestAttachmentId,
    currentUserName,
    record: hydrated,
    auditChain,
    certificate: buildCertificateBundle(reloaded),
    strictSod: sodPolicy.strict,
    selfApprovalWarning,
    brandAudit
  };
});

async function reassembleUploadChunks(issueKey, uploadId, totalChunks) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RX.test(uploadId)) {
    throw new Error('uploadId must be 8-64 alphanumeric, hyphen, or underscore characters.');
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS) {
    throw new Error(`totalChunks must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}.`);
  }
  const keys = Array.from({ length: totalChunks }, (_, idx) => UPLOAD_CHUNK_KEY(issueKey, uploadId, idx));
  try {
    const chunks = await Promise.all(keys.map((key) => kvs.get(key)));
    for (let i = 0; i < chunks.length; i += 1) {
      if (typeof chunks[i] !== 'string') {
        throw new Error(`Missing upload chunk ${i} of ${totalChunks} for upload ${uploadId}.`);
      }
    }
    return chunks.join('');
  } finally {
    await Promise.all(
      keys.map((key) =>
        kvs.delete(key).catch((err) => {
          console.warn(`Failed to delete upload chunk ${key}:`, err?.message || err);
        })
      )
    );
  }
}

resolver.define('stageUploadChunk', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  await assertIssuePermission(issueKey, 'CREATE_ATTACHMENTS');

  const { uploadId, chunkIndex, totalChunks, data } = req.payload || {};
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RX.test(uploadId)) {
    throw new Error('uploadId must be 8-64 alphanumeric, hyphen, or underscore characters.');
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_UPLOAD_CHUNKS) {
    throw new Error(`totalChunks must be an integer between 1 and ${MAX_UPLOAD_CHUNKS}.`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new Error(`chunkIndex must be an integer between 0 and ${totalChunks - 1}.`);
  }
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_UPLOAD_CHUNK_CHARS) {
    throw new Error(`data must be a non-empty string up to ${MAX_UPLOAD_CHUNK_CHARS} characters.`);
  }

  await kvs.set(UPLOAD_CHUNK_KEY(issueKey, uploadId, chunkIndex), data);
  return { ok: true };
});

resolver.define('uploadProofFile', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  await assertIssuePermission(issueKey, 'CREATE_ATTACHMENTS');

  const payload = req.payload || {};
  const useChunked = payload.uploadId !== undefined && payload.uploadId !== null;
  const effectivePayload = useChunked
    ? { ...payload, base64Data: await reassembleUploadChunks(issueKey, payload.uploadId, payload.totalChunks) }
    : payload;

  const fileCheck = validateIngestFile(effectivePayload);
  if (!fileCheck.ok) {
    throw new Error(fileCheck.error);
  }

  const { filename, mimeType, buffer, sizeBytes } = fileCheck.value;
  const uploaded = await uploadJiraAttachment(issueKey, filename, mimeType, buffer, { useApp: false });
  const newAttId = String(uploaded?.id || '');
  if (!newAttId) {
    throw new Error('Jira attachment upload did not return an attachment ID.');
  }

  const newAtt = {
    id: newAttId,
    filename: uploaded.filename || filename,
    mimeType: uploaded.mimeType || mimeType,
    size: uploaded.size || sizeBytes,
    created: uploaded.created || new Date().toISOString()
  };

  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);

  if (!record.baselineAttachmentId) {
    record.baselineAttachmentId = newAttId;
  }
  record.activeAttachmentId = newAttId;
  record.uploadedByAccountId = req.context?.accountId || null;
  record.pendingVerification = Boolean(
    record.baselineAttachmentId &&
    record.baselineAttachmentId !== newAttId &&
    (record.freezeZones || []).length > 0
  );
  clearApprovalFields(record);
  record.ingestedAttachmentIds = trackIngestedAttachmentIds(record.ingestedAttachmentIds, newAttId);
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: currentUserName,
    action: 'PROOF_UPLOADED',
    detail: `Uploaded ${newAtt.filename} (${Math.max(1, Math.round(sizeBytes / 1024))} KB) as new proof version.`
  });

  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return { ok: true, attachment: newAtt, record: hydrated };
});

resolver.define('attachCertificate', async (req) => {
  const issueKey = requireIssueKey(req);
  const { dataUri, uploadId, totalChunks, sha256 } = req.payload || {};
  const useChunked = uploadId !== undefined && uploadId !== null;
  if (!useChunked && (!dataUri || typeof dataUri !== 'string')) {
    throw new Error('dataUri or uploadId is required');
  }
  let normalizedSha256 = null;
  if (sha256 !== undefined && sha256 !== null && sha256 !== '') {
    const trimmedHash = String(sha256).trim();
    if (!SHA256_RX.test(trimmedHash)) {
      throw new Error('sha256 must be a valid 64-character hex string.');
    }
    normalizedSha256 = trimmedHash.toLowerCase();
  }
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');

  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);
  if (!record.activeAttachmentId && (record.freezeZones || []).length === 0) {
    throw new Error(
      `No proof found on ${issueKey} yet. Upload a proof or configure a Lock Box before attaching a certificate.`
    );
  }
  if (!record.gate?.allowed) {
    throw new Error(`Cannot attach certificate while Publish Gate is blocked: ${record.gate?.summary || 'Gate blocked.'}`);
  }

  const rawDataUri = useChunked
    ? await reassembleUploadChunks(issueKey, uploadId, totalChunks)
    : dataUri;
  const cleanedBase64 = rawDataUri
    .trim()
    .replace(/^data:image\/png;base64,/i, '')
    .replace(/\s+/g, '');
  if (
    cleanedBase64.length === 0 ||
    cleanedBase64.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)
  ) {
    throw new Error('Certificate dataUri must be a valid base64-encoded PNG.');
  }
  const certBuf = Buffer.from(cleanedBase64, 'base64');
  if (certBuf.length === 0) {
    throw new Error('Certificate PNG is empty.');
  }
  if (certBuf.length > MAX_CERTIFICATE_BYTES) {
    throw new Error('Certificate PNG exceeds the 5 MB limit.');
  }
  if (!matchesMagicBytes(certBuf, 'image/png')) {
    throw new Error('Certificate payload is not a valid PNG image.');
  }

  const approverAccountId = await assertSeparationOfDuties(issueKey, record, req.context?.accountId || null);

  // Fail closed: the approval binds to the live bytes of the newest Jira proof attachment, computed here.
  // The viewer hash from the client is kept in the audit detail only (for a PDF it is the hash of the rendered page).
  const liveSha256 = await fetchLiveActiveProofSha256(issueKey, record);

  const stamp = Date.now();
  const filename = `PROOFLOCK_CERTIFICATE_${issueKey}_${stamp}.png`;
  const uploaded = await uploadJiraAttachment(issueKey, filename, 'image/png', certBuf);

  const viewerHashNote = normalizedSha256 ? ` Viewer SHA-256: ${normalizedSha256}.` : '';
  const certificate = await stampApproval(issueKey, record, {
    approvedBy: currentUserName,
    // Strict SoD at publish compares this account with the uploader, so the manual path stores it too.
    approvedByAccountId: approverAccountId,
    liveSha256,
    actor: currentUserName,
    action: 'CERTIFICATE_EXPORTED',
    detail: `Attached immutable proof certificate ${filename} to ${issueKey} by ${currentUserName} (proof SHA-256: ${liveSha256 || 'none'}).${viewerHashNote}`
  });

  // The signed JSON certificate is what scripts/verify-certificate.mjs checks offline.
  const certificateJsonName = `PROOFLOCK_CERTIFICATE_${issueKey}_${stamp}.json`;
  const certificateAttachment = await uploadJiraAttachment(
    issueKey,
    certificateJsonName,
    'application/json',
    Buffer.from(JSON.stringify(certificate, null, 2), 'utf8')
  );

  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return { ok: true, attachment: uploaded, certificateAttachment, certificate, record: hydrated };
});

async function findCreatableProjectKey() {
  try {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/project/search?action=create&maxResults=50&orderBy=-lastIssueUpdatedTime`
    );
    if (!res.ok) {
      console.warn(`findCreatableProjectKey failed (${res.status})`);
      return null;
    }
    const projects = (await res.json()).values || [];
    const best = projects.find((p) => p.projectTypeKey !== 'service_desk') || projects[0];
    return best?.key || null;
  } catch (err) {
    console.warn('findCreatableProjectKey error:', err.message);
    return null;
  }
}

resolver.define('listProjectProofs', async (req) => {
  const rawProjectKey = req.payload?.projectKey || req.context?.extension?.project?.key;
  let projectKey = null;
  if (rawProjectKey !== undefined && rawProjectKey !== null && String(rawProjectKey).trim() !== '') {
    projectKey = normalizeProjectKey(String(rawProjectKey));
    if (!projectKey) {
      throw new Error('Invalid projectKey format.');
    }
  }
  const indexed = projectKey ? (await kvs.get(`project_index:${projectKey}`)) || {} : {};

  let jiraIssues = [];
  let defaultProjectKey = projectKey || null;
  try {
    const jql = projectKey
      ? `project = "${projectKey}" ORDER BY updated DESC`
      : 'updated >= -3650d ORDER BY updated DESC';
    const res = await api.asUser().requestJira(
      route`/rest/api/3/search/jql?jql=${jql}&maxResults=15&fields=summary,status,project,attachment`
    );
    if (res.ok) {
      const data = await res.json();
      jiraIssues = (data.issues || []).map((iss) => {
        const key = iss.key;
        const pKey = iss.fields?.project?.key || key.split('-')[0];
        if (!defaultProjectKey) defaultProjectKey = pKey;
        const imgCount = (iss.fields?.attachment || []).filter(isProofAttachment).length;
        const idxItem = indexed[key] || null;
        return {
          issueKey: key,
          projectKey: pKey,
          summary: iss.fields?.summary || key,
          status: iss.fields?.status?.name || 'Open',
          imageCount: imgCount,
          gate: idxItem?.gate || null,
          updatedAt: idxItem?.updatedAt || null
        };
      });
    }
  } catch (err) {
    console.warn('listProjectProofs JQL search failed:', err.message);
  }

  if (!defaultProjectKey) {
    defaultProjectKey = await findCreatableProjectKey();
  }

  const enriched = await Promise.all(
    jiraIssues.map(async (item) => {
      if (item.gate) return item;
      const rec = await loadProofRecord(item.issueKey);
      return {
        ...item,
        gate: rec.gate,
        freezeZoneCount: (rec.freezeZones || []).length,
        pinCount: (rec.pins || []).length
      };
    })
  );

  return {
    projectKey: defaultProjectKey,
    items: enriched
  };
});

resolver.define('getIngestConfig', async (req) => {
  const issueKey = requireIssueKey(req);
  const regenerate = Boolean(req.payload?.regenerate);

  await assertIssuePermission(issueKey, 'CREATE_ATTACHMENTS');

  let token = regenerate ? null : await getIngestToken(issueKey);
  if (!token || typeof token !== 'string') {
    token = crypto.randomBytes(24).toString('hex');
    // The token creator is recorded as the uploader of ingested proofs for Separation of Duties.
    await setIngestToken(issueKey, token, req.context?.accountId || null);
  }

  let url = null;
  try {
    url = await webTrigger.getUrl('prooflock-ingest-hook');
  } catch (err) {
    console.warn('webTrigger.getUrl fallback:', err.message);
    url = null;
  }

  return {
    ok: true,
    issueKey,
    url,
    token
  };
});

async function ensureConfluenceBrandGuide() {
  const existing = await fetchConfluenceBrandGuidelines();
  if (Array.isArray(existing.pages) && existing.pages.length > 0) {
    return {
      ok: true,
      alreadyExists: true,
      page: existing.pages[0],
      source: existing.source
    };
  }

  const spacesRes = await api.asUser().requestConfluence(
    route`/wiki/api/v2/spaces?status=current&limit=5`
  );
  if (!spacesRes.ok) {
    const errTxt = await spacesRes.text().catch(() => '');
    throw new Error(`Could not query Confluence spaces (${spacesRes.status}): ${errTxt}`);
  }
  const spacesData = await spacesRes.json();
  const spaces = spacesData.results || [];
  const space = spaces.find((s) => s.type === 'global') || spaces[0];
  if (!space?.id) {
    throw new Error('No accessible Confluence space found to seed the Brand Guide.');
  }

  const title = SEEDED_BRAND_GUIDE_TITLE;

  const dupRes = await api.asUser().requestConfluence(
    route`/wiki/api/v2/pages?space-id=${String(space.id)}&title=${title}&status=current&limit=1`
  );
  if (dupRes.ok) {
    const dup = (await dupRes.json()).results?.[0];
    if (dup?.id) {
      return {
        ok: true,
        alreadyExists: true,
        page: { id: String(dup.id), title: dup.title || title }
      };
    }
  }
  const storageBody = [
    '<h2>NovaCard Brand &amp; Regulatory Compliance Guidelines</h2>',
    '<p>This page is the authoritative compliance source read by <strong>PROOFLOCK</strong> and <strong>ProofLock Rovo Auditor</strong>.</p>',
    '<h3>1. Mandatory FDIC &amp; APR Disclosures</h3>',
    '<p><strong>MANDATORY:</strong> Member FDIC, variable APR.</p>',
    '<p>Every promotional banner, card art, and paid acquisition asset must display the full <strong>Member FDIC</strong> and <strong>variable APR</strong> disclosure footer. Legal Freeze-Magnets enforce a strict 1.5% pixel-drift tolerance on all approved disclaimer zones.</p>',
    '<h3>2. Approved Q1 Commercial Pricing</h3>',
    '<p><strong>RETIRED_PRICE:</strong> $49/mo, $39/mo.</p>',
    '<p>The canonical NovaCard Pro pricing tier is <strong>$59/mo</strong>. Legacy promotional rates ($49/mo or $39/mo) are retired and must never appear in active campaign creatives.</p>',
    '<h3>3. Prohibited Marketing Claims</h3>',
    '<p><strong>BANNED:</strong> guaranteed, zero risk, 0% forever, risk-free, free forever.</p>',
    '<p>Use factual introductory copy such as <em>"0% Introductory APR for 12 Months"</em> instead of absolute claims.</p>'
  ].join('');

  const createRes = await api.asUser().requestConfluence(
    route`/wiki/api/v2/pages`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        spaceId: String(space.id),
        status: 'current',
        title,
        body: {
          representation: 'storage',
          value: storageBody
        }
      })
    }
  );
  if (!createRes.ok) {
    const errTxt = await createRes.text().catch(() => '');
    throw new Error(`Could not create Confluence Brand Guide page (${createRes.status}): ${errTxt}`);
  }
  const created = await createRes.json();

  return {
    ok: true,
    created: true,
    page: {
      id: String(created.id),
      title: created.title || title
    }
  };
}

resolver.define('seedConfluenceBrandGuide', async () => {
  try {
    return await ensureConfluenceBrandGuide();
  } catch (err) {
    console.warn('seedConfluenceBrandGuide: Confluence unavailable:', err?.message);
    return {
      ok: false,
      fallback: true,
      source: BUILT_IN_RULES_SOURCE,
      error: `Confluence is not available on this site or you do not have access to it. Using ${BUILT_IN_RULES_SOURCE}.`
    };
  }
});

resolver.define('getCampaignContext', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'BROWSE_PROJECTS');
  return fetchCampaignContext(issueKey, { cloudId: req.context?.cloudId || null });
});

resolver.define('getGuidelineImpact', async (req) => {
  const projectKey = resolveProjectKey(req);
  await assertProjectPermission(projectKey, 'BROWSE_PROJECTS');
  return { ok: true, ...(await getGuidelineImpact(projectKey)) };
});

resolver.define('getComplianceRadar', async (req) => {
  const rawProjectKey = req.payload?.projectKey || req.context?.extension?.project?.key;
  let projectKeys;
  if (rawProjectKey) {
    const projectKey = normalizeProjectKey(String(rawProjectKey));
    if (!projectKey) {
      throw new Error('Invalid projectKey format.');
    }
    await assertProjectPermission(projectKey, 'BROWSE_PROJECTS');
    projectKeys = [projectKey];
  } else {
    projectKeys = await listBrowsableProjectKeys();
  }
  return { ok: true, ...(await getComplianceRadar(projectKeys)) };
});

resolver.define('listLockBoxTemplates', async (req) => {
  const projectKey = resolveProjectKey(req);
  await assertProjectPermission(projectKey, 'BROWSE_PROJECTS');
  return { ok: true, projectKey, templates: await listLockBoxTemplates(projectKey) };
});

// Saves the given Lock Boxes, or the Lock Boxes of the given issue, as a named project template.
resolver.define('saveLockBoxTemplate', async (req) => {
  const projectKey = resolveProjectKey(req);
  await assertProjectPermission(projectKey, 'EDIT_ISSUES');
  let zones = req.payload?.zones;
  if (!Array.isArray(zones)) {
    const issueKey = requireIssueKey(req);
    const issueProjectKey = normalizeProjectKey(issueKey.split('-')[0]);
    if (issueProjectKey !== projectKey) {
      throw new Error(`Issue ${issueKey} does not belong to project ${projectKey}.`);
    }
    await assertIssuePermission(issueKey, 'BROWSE_PROJECTS');
    zones = (await loadProofRecord(issueKey)).freezeZones || [];
  }
  const actor = await fetchCurrentUserDisplayName();
  const template = await saveLockBoxTemplate(projectKey, { name: req.payload?.name, zones }, { actor });
  return { ok: true, projectKey, template };
});

// Adds the Lock Boxes of a template to an issue. The issue goes back to pending verification,
// so the Light-Table must measure the new Lock Boxes before the gate can clear.
resolver.define('applyLockBoxTemplate', async (req) => {
  const issueKey = requireIssueKey(req);
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const templateId = String(req.payload?.templateId || '');
  const templates = await listLockBoxTemplates(issueKey.split('-')[0]);
  const template = templates.find((t) => t.id === templateId);
  if (!template) {
    throw new Error(`Lock Box template ${templateId || '(none)'} was not found in project ${issueKey.split('-')[0]}.`);
  }

  const [record, currentUserName] = await Promise.all([
    loadProofRecord(issueKey),
    fetchCurrentUserDisplayName()
  ]);
  const appliedZones = [];
  for (const zone of template.zones) {
    appliedZones.push({
      ...zone,
      id: `${template.id}:${zone.id}`.slice(0, 120),
      driftPct: Number.isFinite(Number(zone.driftPct)) ? Number(zone.driftPct) : 0,
      violated: Boolean(zone.violated),
      baselineAttachmentId: record.baselineAttachmentId || null
    });
  }
  const appliedIds = new Set(appliedZones.map((z) => z.id));
  const keptZones = (record.freezeZones || []).filter((z) => !appliedIds.has(z.id));
  record.freezeZones = validateFreezeZones([...keptZones, ...appliedZones]);
  if (record.activeAttachmentId) {
    record.pendingVerification = true;
  }
  clearApprovalFields(record);
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: currentUserName,
    action: 'LOCK_BOX_TEMPLATE_APPLIED',
    detail: `Applied Lock Box template "${template.name}" (${appliedZones.length} Lock Box(es)).`
  });

  const saved = await saveProofRecord(issueKey, record);
  const hydrated = await hydrateCopyLayersForView(issueKey, saved);
  return { ok: true, issueKey, templateId: template.id, appliedCount: appliedZones.length, record: hydrated };
});

export const handler = resolver.getDefinitions();

export async function onIssueUpdated(event) {
  const issueKey = normalizeIssueKey(event?.issue?.key);
  if (!issueKey) return;

  const addedProofs = extractAddedAttachments(event?.changelog?.items).filter(
    (entry) =>
      isProofAttachment({ filename: entry.name }) &&
      !entry.name.startsWith('PROOFLOCK_CERTIFICATE_')
  );
  if (addedProofs.length === 0) return;

  const record = await loadProofRecord(issueKey);
  if ((record.freezeZones || []).length === 0) return;

  const knownIds = new Set((record.ingestedAttachmentIds || []).map(String));
  const externalProofs = addedProofs.filter((entry) => !entry.id || !knownIds.has(entry.id));
  if (externalProofs.length === 0) return;

  const newestAddedId = [...externalProofs].reverse().find((e) => e.id)?.id || null;
  record.activeAttachmentId = newestAddedId;
  // A direct Jira attachment is the current version, so its author is the uploader for Separation of Duties.
  record.uploadedByAccountId = event?.atlassianId || null;
  record.pendingVerification = true;
  clearApprovalFields(record);
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    actor: 'Jira Trigger',
    action: 'NEW_ATTACHMENT_DETECTED',
    detail: `New attachment (${externalProofs.map((e) => e.name).join(', ')}) locked Publish Gate until Freeze-Magnets verify.`
  });
  await saveProofRecord(issueKey, record, { useApp: true });
}

export async function validatePublishGate(event) {
  try {
    const issueKey = normalizeIssueKey(event?.issue?.key);
    if (!issueKey) {
      return {
        result: false,
        errorMessage: 'PROOFLOCK could not identify the work item.'
      };
    }

    // The KVS record is the source of truth. The cached gate on it and the Jira issue property are never trusted.
    const record = await kvs.get(proofKey(issueKey));
    if (!record) {
      return { result: true };
    }

    // Two-phase check: live attachment SHA-256, project SoD policy, and the approval fingerprint.
    const blocker = await findPublishBlocker(issueKey, record, { useApp: true });
    if (blocker) {
      return {
        result: false,
        errorMessage: `PROOFLOCK Blocked: ${blocker}`
      };
    }
    return { result: true };
  } catch (err) {
    console.error('validatePublishGate failed closed:', err?.message || err);
    return {
      result: false,
      errorMessage: 'PROOFLOCK could not verify the proof gate right now. Try again.'
    };
  }
}
