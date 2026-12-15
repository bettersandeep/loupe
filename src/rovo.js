import {
  appendToolInvocationAudit,
  assertIssuePermission,
  assertSeparationOfDuties,
  loadProofRecord,
  saveProofRecord,
  auditAndPinBrandViolations
} from './storage';
import { ISSUE_KEY_RX, appendHashedAuditEntry } from './proofHelpers';

const MISSING_KEY = { ok: false, error: 'Missing or invalid issueKey. Provide a Jira issue key such as MKT-1.' };
const ROVO_ACTOR = 'ProofLock Rovo Auditor';
const TOOL_KEYS = {
  checkFreezeZones: 'check-freeze-zones',
  auditBrandGuidelines: 'audit-brand-guidelines',
  approveProofCertificate: 'approve-proof-cert'
};

// The agent acts as the calling user. Forge can pass that account in the payload or in the invocation context.
export function extractCallerAccountId(payload, context) {
  const raw =
    payload?.context?.accountId ||
    payload?.accountId ||
    context?.principal?.accountId ||
    context?.accountId ||
    null;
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

// Wraps an action so the Rovo agent always gets a JSON object, never an unhandled throw.
// Every call with a valid issueKey is written to the hash-chained audit trail, including refused calls.
function safeAction(name, fn) {
  return async (payload, context) => {
    const issueKey = extractIssueKey(payload);
    if (!issueKey) return MISSING_KEY;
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

export const approveProofCertificate = safeAction('approveProofCertificate', async (issueKey, payload, context) => {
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

  try {
    await assertSeparationOfDuties(issueKey, record, extractCallerAccountId(payload, context));
  } catch (err) {
    return { ok: false, issueKey, publishAllowed: false, error: err.message };
  }

  record.approvedAt = new Date().toISOString();
  record.approvedBy = ROVO_ACTOR;
  record.auditLog = appendHashedAuditEntry(record.auditLog, {
    at: record.approvedAt,
    actor: ROVO_ACTOR,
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
