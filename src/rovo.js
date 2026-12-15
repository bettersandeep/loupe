import api, { route } from '@forge/api';
import {
  appendToolInvocationAudit,
  assertIssuePermission,
  assertProjectPermission,
  assertSeparationOfDuties,
  fetchLiveActiveProofSha256,
  getGuidelineImpact,
  loadProjectProofRecords,
  loadProofRecord,
  saveProofRecord,
  stampApproval,
  auditAndPinBrandViolations
} from './storage';
import {
  ISSUE_KEY_RX,
  PROJECT_KEY_RX,
  buildApprovalCommentAdf,
  collectFingerprintInputs,
  computeProofFingerprint,
  verifyRecordAuditChain
} from './proofHelpers';

const MISSING_KEY = { ok: false, error: 'Missing or invalid issueKey. Provide a Jira issue key such as MKT-1.' };
const MISSING_PROJECT_KEY = { ok: false, error: 'Missing or invalid projectKey. Provide a Jira project key such as MKT.' };
const ROVO_ACTOR = 'ProofLock Rovo Auditor';
const TOOL_KEYS = {
  checkFreezeZones: 'check-freeze-zones',
  auditBrandGuidelines: 'audit-brand-guidelines',
  approveProofCertificate: 'approve-proof-cert',
  listOpenProofs: 'list-open-proofs',
  getGuidelineImpact: 'get-guideline-impact',
  verifyAuditChain: 'verify-audit-chain'
};

// The agent acts as the calling user. Only the Forge invocation context is trusted for that account.
// The payload is model-controlled input, so an accountId in the payload is ignored: it could spoof the approver.
export function extractCallerAccountId(payload, context) {
  const raw = context?.principal?.accountId || context?.accountId || null;
  return typeof raw === 'string' && raw ? raw : null;
}

// Rovo can pass the key as a top-level input, nested under inputs, or via the Jira context.
export function extractIssueKey(payload) {
  const raw =
    payload?.issueKey ||
    payload?.inputs?.issueKey ||
    payload?.context?.jira?.issueKey ||
    payload?.context?.extension?.issue?.key ||
    '';
  const key = String(raw).trim().toUpperCase();
  return ISSUE_KEY_RX.test(key) ? key : null;
}

// A project key from the input, the Jira context, or the prefix of an issue key.
export function extractProjectKey(payload) {
  const raw =
    payload?.projectKey ||
    payload?.inputs?.projectKey ||
    payload?.context?.jira?.projectKey ||
    payload?.context?.extension?.project?.key ||
    '';
  const key = String(raw).trim().toUpperCase();
  if (key) {
    return PROJECT_KEY_RX.test(key) ? key : null;
  }
  const issueKey = extractIssueKey(payload);
  return issueKey ? issueKey.split('-')[0] : null;
}

// Wraps an issue action so the Rovo agent always gets a JSON object, never an unhandled throw.
// The Jira permission check runs first: a caller without access gets no audit entry, so it cannot write into the chain.
// Every call from a permitted caller is written to the hash-chained audit trail, including refused calls.
function safeAction(name, permission, fn) {
  return async (payload, context) => {
    const issueKey = extractIssueKey(payload);
    if (!issueKey) return MISSING_KEY;
    try {
      await assertIssuePermission(issueKey, permission);
    } catch (err) {
      return { ok: false, issueKey, error: `Could not complete ${name} for ${issueKey}: ${err?.message || err}` };
    }
    let result;
    try {
      result = await fn(issueKey, payload, context);
    } catch (err) {
      console.error(`Rovo action ${name} failed for ${issueKey}:`, err);
      result = { ok: false, issueKey, error: `Could not complete ${name} for ${issueKey}: ${err?.message || err}` };
    }
    try {
      await appendToolInvocationAudit(issueKey, {
        tool: TOOL_KEYS[name],
        source: 'rovo-mcp',
        actor: ROVO_ACTOR,
        onBehalfOf: extractCallerAccountId(payload, context),
        outcome: result.ok ? 'ok' : 'refused'
      });
    } catch (err) {
      // The tool result is still valid; a lost audit entry must not hide it from the agent.
      console.error(`Rovo audit log write failed for ${name} on ${issueKey}:`, err);
    }
    return result;
  };
}

// Wraps a read-only project action. Project tools have no single issue audit chain to write to.
function safeProjectAction(name, fn) {
  return async (payload, context) => {
    const projectKey = extractProjectKey(payload);
    if (!projectKey) return MISSING_PROJECT_KEY;
    try {
      await assertProjectPermission(projectKey, 'BROWSE_PROJECTS');
    } catch (err) {
      return { ok: false, projectKey, error: `Could not complete ${name} for ${projectKey}: ${err?.message || err}` };
    }
    try {
      return await fn(projectKey, payload, context);
    } catch (err) {
      console.error(`Rovo action ${name} failed for ${projectKey}:`, err);
      return { ok: false, projectKey, error: `Could not complete ${name} for ${projectKey}: ${err?.message || err}` };
    }
  };
}

export const checkFreezeZones = safeAction('checkFreezeZones', 'BROWSE_PROJECTS', async (issueKey) => {
  const record = await loadProofRecord(issueKey);
  const isPending = Boolean(record.pendingVerification);
  const activeId = record.activeAttachmentId ? String(record.activeAttachmentId) : null;
  const zones = (record.freezeZones || []).map((z) => {
    const zoneEvalId = z.evaluatedAttachmentId ? String(z.evaluatedAttachmentId) : null;
    const zonePending = isPending && (!activeId || zoneEvalId !== activeId);
    const status = z.violated
      ? 'VIOLATED'
      : zonePending
        ? 'PENDING_VERIFICATION'
        : 'VERIFIED';
    return {
      id: z.id,
      label: z.label,
      violated: Boolean(z.violated),
      driftPct: Number(z.driftPct || 0),
      tolerancePct: Number(z.tolerancePct ?? 1.5),
      status
    };
  });
  const openBlockers = (record.pins || [])
    .filter((p) => !p.resolved && p.severity === 'blocker')
    .map((p) => ({
      id: p.id,
      title: p.title || 'Compliance Blocker',
      text: p.text,
      author: p.author
    }));

  return {
    ok: true,
    issueKey,
    publishAllowed: record.gate.allowed,
    summary: record.gate.summary,
    freezeZoneCount: zones.length,
    violatedFreezeZones: zones.filter((z) => z.violated),
    freezeZones: zones,
    openBlockerPins: openBlockers,
    approvedAt: record.approvedAt
  };
});

export const auditBrandGuidelines = safeAction('auditBrandGuidelines', 'EDIT_ISSUES', async (issueKey) => {
  const result = await auditAndPinBrandViolations(issueKey);
  return {
    ok: true,
    ...result
  };
});

// Writes the approval as a formatted comment on the issue. A failed comment does not undo the approval.
async function postApprovalComment(issueKey, record) {
  const body = buildApprovalCommentAdf({
    issueKey,
    approvedBy: record.approvedBy,
    approvedAt: record.approvedAt,
    sha256: record.approvedSha256,
    fingerprint: record.approvedFingerprint,
    lockBoxCount: (record.freezeZones || []).length,
    auditChainHead: record.auditLog?.[0]?.entryHash
  });
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ body })
    });
    if (!res.ok) {
      console.warn(`Approval comment on ${issueKey} failed (${res.status}).`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`Approval comment on ${issueKey} failed:`, err?.message || err);
    return false;
  }
}

export const approveProofCertificate = safeAction('approveProofCertificate', 'EDIT_ISSUES', async (issueKey, payload, context) => {
  const record = await loadProofRecord(issueKey);
  if (!record.activeAttachmentId && (record.freezeZones || []).length === 0) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: `No proof found on ${issueKey} yet. Open PROOFLOCK on the issue to upload a proof or seed the demo first.`
    };
  }
  // record.gate already includes the audit chain check. The explicit check keeps the refusal message precise.
  const chain = verifyRecordAuditChain(record);
  if (!chain.valid) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: `Cannot approve ${issueKey}. The audit chain is broken at entry ${chain.brokenIndex}.`
    };
  }
  if (!record.gate.allowed) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: `Cannot approve ${issueKey}. ${record.gate.summary}`
    };
  }

  let approverAccountId;
  try {
    approverAccountId = await assertSeparationOfDuties(issueKey, record, extractCallerAccountId(payload, context));
  } catch (err) {
    return { ok: false, issueKey, publishAllowed: false, error: err.message };
  }

  // Fail closed: approval binds to the live bytes of the newest Jira proof attachment.
  let liveSha256;
  try {
    liveSha256 = await fetchLiveActiveProofSha256(issueKey, record);
  } catch (err) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: `Cannot approve ${issueKey}. Could not verify the current proof attachment: ${err?.message || err}`
    };
  }

  const certificate = await stampApproval(issueKey, record, {
    approvedBy: ROVO_ACTOR,
    approvedByAccountId: approverAccountId,
    liveSha256,
    actor: approverAccountId ? `${ROVO_ACTOR} (on behalf of ${approverAccountId})` : ROVO_ACTOR,
    action: 'APPROVED_CERTIFICATE',
    detail: `Verified ${record.freezeZones.length} Freeze-Magnet(s) and 0 blocker pins${liveSha256 ? ` (SHA-256: ${liveSha256})` : ''}. Publish gate unlocked.`
  });

  await saveProofRecord(issueKey, record, { useApp: false });
  const commentPosted = await postApprovalComment(issueKey, record);

  return {
    ok: true,
    issueKey,
    publishAllowed: true,
    approvedAt: record.approvedAt,
    proofFingerprint: record.approvedFingerprint,
    commentPosted,
    certificate,
    summary: `Approved! ${record.gate.summary}`
  };
});

export const listOpenProofs = safeProjectAction('listOpenProofs', async (projectKey) => {
  const records = await loadProjectProofRecords(projectKey);
  const openProofs = [];
  let blockedCount = 0;
  for (const record of records) {
    if (record.approvedAt) continue;
    if (!record.gate.allowed) blockedCount += 1;
    openProofs.push({
      issueKey: record.issueKey,
      status: record.gate.allowed ? 'ALLOWED' : 'BLOCKED',
      summary: record.gate.summary,
      violationCount: record.gate.violationCount,
      blockerPinCount: record.gate.blockerPinCount,
      pendingVerification: record.gate.pendingVerification,
      tamperFrozen: record.gate.tamperFrozen
    });
  }
  return {
    ok: true,
    projectKey,
    totalProofs: records.length,
    approvedCount: records.length - openProofs.length,
    openCount: openProofs.length,
    blockedCount,
    openProofs
  };
});

export const getGuidelineImpactTool = safeProjectAction('getGuidelineImpact', async (projectKey) => {
  return { ok: true, ...(await getGuidelineImpact(projectKey)) };
});

export const verifyAuditChainTool = safeAction('verifyAuditChain', 'BROWSE_PROJECTS', async (issueKey) => {
  const record = await loadProofRecord(issueKey);
  const chain = verifyRecordAuditChain(record);
  const tampered = !chain.valid || record.tamperFrozen === true;

  // The current fingerprint uses the approval's audit head when there is an approval, so the two compare directly.
  let currentFingerprint = null;
  let fingerprintStatus;
  let reason = null;
  try {
    const liveSha256 = await fetchLiveActiveProofSha256(issueKey, record);
    currentFingerprint = computeProofFingerprint({
      activeAttachmentSha256: liveSha256,
      ...collectFingerprintInputs(record),
      auditHeadHash: record.approvedAuditHead || record.auditLog?.[0]?.entryHash || 'GENESIS'
    });
    if (!record.approvedFingerprint) {
      fingerprintStatus = 'NOT_APPROVED';
    } else if (currentFingerprint === record.approvedFingerprint) {
      fingerprintStatus = 'MATCH';
    } else {
      fingerprintStatus = 'MISMATCH';
    }
  } catch (err) {
    fingerprintStatus = 'UNVERIFIABLE';
    reason = err?.message || String(err);
  }

  return {
    ok: true,
    issueKey,
    tamperStatus: tampered ? 'TAMPERED' : 'INTACT',
    auditChain: chain,
    auditChainHead: record.auditLog?.[0]?.entryHash || null,
    tamperFrozen: record.tamperFrozen === true,
    approvedFingerprint: record.approvedFingerprint || null,
    currentFingerprint,
    fingerprintStatus,
    reason
  };
});
