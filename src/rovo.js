import {
  loadProofRecord,
  saveProofRecord,
  runDeterministicBrandAudit
} from './storage';

const ISSUE_KEY_RX = /^[A-Z][A-Z0-9_]*-\d+$/;
const MISSING_KEY = { ok: false, error: 'Missing or invalid issueKey. Provide a Jira issue key such as MKT-1.' };

// Rovo can pass the key as a top-level input, nested under inputs, or via the Jira context.
// LLMs often send "mkt-1" or " MKT-1 ", so normalize before using it as a KVS key.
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

// Wraps an action so the Rovo agent always gets a JSON object, never an unhandled throw
// (for example a KVS outage or a Jira network error while syncing the issue property).
function safeAction(name, fn) {
  return async (payload) => {
    const issueKey = extractIssueKey(payload);
    if (!issueKey) return MISSING_KEY;
    try {
      return await fn(issueKey);
    } catch (err) {
      console.error(`Rovo action ${name} failed for ${issueKey}:`, err);
      return { ok: false, issueKey, error: `Could not complete ${name} for ${issueKey}: ${err?.message || err}` };
    }
  };
}

export const checkFreezeZones = safeAction('checkFreezeZones', async (issueKey) => {
  const record = await loadProofRecord(issueKey);
  const zones = (record.freezeZones || []).map((z) => ({
    id: z.id,
    label: z.label,
    violated: Boolean(z.violated),
    driftPct: Number(z.driftPct || 0),
    tolerancePct: Number(z.tolerancePct ?? 1.5),
    status: z.violated ? 'VIOLATED' : 'VERIFIED'
  }));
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
  const result = await runDeterministicBrandAudit(issueKey, { useApp: false });
  return {
    ok: true,
    ...result
  };
});

export const approveProofCertificate = safeAction('approveProofCertificate', async (issueKey) => {
  const record = await loadProofRecord(issueKey);
  // An issue with no proof at all (no attachment tracked, no Lock Boxes) has nothing to
  // certify. Refuse instead of stamping an empty "Approved" certificate.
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

  record.approvedAt = new Date().toISOString();
  record.approvedBy = 'ProofLock Rovo Auditor';
  record.auditLog = [
    {
      at: record.approvedAt,
      actor: 'ProofLock Rovo Auditor',
      action: 'APPROVED_CERTIFICATE',
      detail: `Verified ${record.freezeZones.length} Freeze-Magnet(s) and 0 blocker pins. Publish gate unlocked.`
    },
    ...(record.auditLog || [])
  ].slice(0, 30);

  await saveProofRecord(issueKey, record, { useApp: false });

  return {
    ok: true,
    issueKey,
    publishAllowed: true,
    approvedAt: record.approvedAt,
    summary: `Approved! ${record.gate.summary}`
  };
});
