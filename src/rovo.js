import {
  loadProofRecord,
  saveProofRecord,
  runDeterministicBrandAudit
} from './storage';

function extractIssueKey(payload) {
  return (
    payload?.issueKey ||
    payload?.inputs?.issueKey ||
    payload?.context?.jira?.issueKey ||
    payload?.context?.extension?.issue?.key ||
    null
  );
}

export async function checkFreezeZones(payload) {
  const issueKey = extractIssueKey(payload);
  if (!issueKey) {
    return {
      ok: false,
      error: 'Missing issueKey. Provide a Jira issue key such as MKT-1.'
    };
  }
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
}

export async function auditBrandGuidelines(payload) {
  const issueKey = extractIssueKey(payload);
  if (!issueKey) {
    return {
      ok: false,
      error: 'Missing issueKey. Provide a Jira issue key such as MKT-1.'
    };
  }
  const result = await runDeterministicBrandAudit(issueKey, { useApp: false });
  return {
    ok: true,
    ...result
  };
}

export async function approveProofCertificate(payload) {
  const issueKey = extractIssueKey(payload);
  if (!issueKey) {
    return {
      ok: false,
      error: 'Missing issueKey. Provide a Jira issue key such as MKT-1.'
    };
  }
  const record = await loadProofRecord(issueKey);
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
}
