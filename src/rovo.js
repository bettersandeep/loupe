import {
  assertIssuePermission,
  getSodPolicy,
  loadProofRecord,
  saveProofRecord,
  auditAndPinBrandViolations
} from './storage';
import { ISSUE_KEY_RX, appendHashedAuditEntry } from './proofHelpers';

const MISSING_KEY = { ok: false, error: 'Missing or invalid issueKey. Provide a Jira issue key such as MKT-1.' };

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

// Wraps an action so the Rovo agent always gets a JSON object, never an unhandled throw.
function safeAction(name, fn) {
  return async (payload) => {
    const issueKey = extractIssueKey(payload);
    if (!issueKey) return MISSING_KEY;
    try {
      return await fn(issueKey, payload);
    } catch (err) {
      console.error(`Rovo action ${name} failed for ${issueKey}:`, err);
      return { ok: false, issueKey, error: `Could not complete ${name} for ${issueKey}: ${err?.message || err}` };
    }
  };
}

export const checkFreezeZones = safeAction('checkFreezeZones', async (issueKey) => {
  await assertIssuePermission(issueKey, 'BROWSE_PROJECTS');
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

export const auditBrandGuidelines = safeAction('auditBrandGuidelines', async (issueKey) => {
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const result = await auditAndPinBrandViolations(issueKey);
  return {
    ok: true,
    ...result
  };
});

export const approveProofCertificate = safeAction('approveProofCertificate', async (issueKey, payload) => {
  await assertIssuePermission(issueKey, 'EDIT_ISSUES');
  const record = await loadProofRecord(issueKey);
  if (!record.activeAttachmentId && (record.freezeZones || []).length === 0) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: `No proof found on ${issueKey} yet. Open PROOFLOCK on the issue to upload a proof or seed the demo first.`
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

  const approverAccountId = payload?.context?.accountId || payload?.accountId || null;
  const projectKey = issueKey.split('-')[0];
  const { strict: strictSod } = await getSodPolicy(projectKey);
  if (
    strictSod &&
    approverAccountId &&
    record.uploadedByAccountId &&
    approverAccountId === record.uploadedByAccountId
  ) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: 'Separation of duties: the account that uploaded this proof cannot self-approve it.'
    };
  }

  record.approvedAt = new Date().toISOString();
  record.approvedBy = 'ProofLock Rovo Auditor';
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    at: record.approvedAt,
    actor: 'ProofLock Rovo Auditor',
    action: 'APPROVED_CERTIFICATE',
    detail: `Verified ${record.freezeZones.length} Freeze-Magnet(s) and 0 blocker pins. Publish gate unlocked.`
  });

  await saveProofRecord(issueKey, record, { useApp: false });

  return {
    ok: true,
    issueKey,
    publishAllowed: true,
    approvedAt: record.approvedAt,
    summary: `Approved! ${record.gate.summary}`
  };
});
