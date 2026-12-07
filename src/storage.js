import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { findUndersizedDisclaimers } from './proofHelpers';

const PROOF_KEY = (issueKey) => `proof:${issueKey}`;
const PROJECT_INDEX_KEY = (projectKey) => `project_index:${projectKey}`;

// Label shown whenever Confluence is absent, unreachable, or has no brand guide page.
export const BUILT_IN_RULES_SOURCE = 'Built-in NovaCard Brand & Compliance Rules';

export const DEFAULT_BRAND_RULES = [
  {
    id: 'rule-no-guaranteed',
    name: 'No Unsubstantiated Guarantees',
    pattern: 'guaranteed|100%\\s+risk[- ]?free|zero\\s+risk|forever\\s+free|0%\\s+forever',
    severity: 'blocker',
    source: 'Brand & Regulatory Compliance Guide §2.1',
    suggestion: 'Replace with factual introductory terms, e.g. "0% Introductory APR for 12 Months".'
  },
  {
    id: 'rule-apr-disclosure',
    name: 'Mandatory APR & FDIC Disclosure',
    requirePattern: 'member\\s+fdic|variable\\s+apr',
    severity: 'blocker',
    source: 'Brand & Regulatory Compliance Guide §4.3',
    suggestion: 'Include mandatory Member FDIC and variable APR disclosure in the footer.'
  },
  {
    id: 'rule-canonical-price',
    name: 'Approved Q1 Pro Tier Price ($59/mo)',
    pattern: '\\$49\\s*/\\s*mo|\\$39\\s*/\\s*mo',
    severity: 'blocker',
    source: 'Q1 Commercial Pricing Spec §1.2',
    suggestion: 'Update price badge to approved Q1 rate "$59/mo".'
  }
];

export function defaultProofRecord(issueKey) {
  return {
    issueKey,
    baselineAttachmentId: null,
    activeAttachmentId: null,
    freezeZones: [],
    pins: [],
    copyLayers: {},
    auditLog: [],
    approvedAt: null,
    approvedBy: null,
    pendingVerification: false,
    gate: {
      allowed: true,
      violationCount: 0,
      blockerPinCount: 0,
      pendingVerification: false,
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
  const allowed =
    violatedZones.length === 0 && openBlockers.length === 0 && !pending;

  const reasons = [];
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
    console.warn(`syncIssueProperty(${issueKey}) failed ${res.status}: ${txt}`);
  }
  return payload;
}

export async function saveProofRecord(issueKey, record, { useApp = false, projectKey = null } = {}) {
  record.gate = computeGate(record);
  await kvs.set(PROOF_KEY(issueKey), record);
  await syncIssueProperty(issueKey, record.gate, useApp);

  const pKey = projectKey || (issueKey.includes('-') ? issueKey.split('-')[0] : null);
  if (pKey) {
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

export async function loadProjectIndex(projectKey) {
  return (await kvs.get(PROJECT_INDEX_KEY(projectKey))) || {};
}

export async function fetchConfluenceBrandGuidelines(useApp = false) {
  try {
    const client = useApp ? api.asApp() : api.asUser();
    const res = await client.requestConfluence(
      route`/wiki/api/v2/pages?limit=10&body-format=storage`
    );
    if (!res.ok) {
      return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
    }
    const data = await res.json();
    const pages = (data.results || []).filter((p) =>
      /brand|guideline|compliance|marketing|legal|policy/i.test(p.title || '')
    );
    if (pages.length === 0) {
      return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
    }
    const primary = pages[0];
    const html = primary.body?.storage?.value || '';
    const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    // Parse any custom "BANNED: ..." lines from Confluence page in addition to defaults
    const dynamicRules = [...DEFAULT_BRAND_RULES];
    const bannedMatch = plain.match(/BANNED\s*:\s*([^.;\n]+)/i);
    if (bannedMatch) {
      const terms = bannedMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (terms.length > 0) {
        dynamicRules.push({
          id: 'rule-confluence-banned',
          name: `Confluence Banned Terms (${primary.title})`,
          pattern: terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
          severity: 'blocker',
          source: `Confluence: "${primary.title}"`,
          suggestion: `Remove banned phrase per Confluence page "${primary.title}".`
        });
      }
    }
    return {
      source: `Confluence: "${primary.title}"`,
      pages: [{ id: primary.id, title: primary.title }],
      excerpt: plain.slice(0, 600),
      rules: dynamicRules
    };
  } catch (err) {
    console.warn('Confluence lookup skipped:', err.message);
    return { source: BUILT_IN_RULES_SOURCE, pages: [], rules: DEFAULT_BRAND_RULES };
  }
}

export async function runDeterministicBrandAudit(issueKey, { useApp = false } = {}) {
  const record = await loadProofRecord(issueKey);
  const guideline = await fetchConfluenceBrandGuidelines(useApp);

  const activeId = record.activeAttachmentId;
  const copyLayer =
    (activeId && record.copyLayers?.[activeId]) ||
    Object.values(record.copyLayers || {})[0] ||
    null;

  const findings = [];
  if (!copyLayer || !copyLayer.blocks || copyLayer.blocks.length === 0) {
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
    if (rule.requirePattern) {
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

  // Deterministic legibility rule: disclaimer/APR/FDIC/terms copy with a known fontSize
  // below 11px is a Compliance Blocker, pinned exactly on that text layer.
  findings.push(...findUndersizedDisclaimers(copyLayer.blocks));

  // Remove old Rovo pins for this attachment and add fresh ones
  const keptPins = (record.pins || []).filter(
    (p) => !(p.authorType === 'rovo' && p.attachmentId === activeId)
  );
  const newPins = findings.map((f, idx) => ({
    id: `rovo-${Date.now()}-${idx}`,
    attachmentId: activeId,
    xPct: f.xPct,
    yPct: f.yPct,
    severity: f.severity,
    author: 'ProofLock Rovo Auditor',
    authorType: 'rovo',
    title: f.ruleName,
    text: `Flagged "${f.matchedText}" (${f.source}). ${f.suggestion}`,
    resolved: false,
    createdAt: new Date().toISOString()
  }));

  record.pins = [...keptPins, ...newPins];
  record.auditLog = [
    {
      at: new Date().toISOString(),
      actor: 'ProofLock Rovo Auditor',
      action: 'BRAND_AUDIT',
      detail: `Checked against ${guideline.source}: ${findings.length} finding(s).`
    },
    ...(record.auditLog || [])
  ].slice(0, 30);

  await saveProofRecord(issueKey, record, { useApp });

  return {
    issueKey,
    guidelineSource: guideline.source,
    findingCount: findings.length,
    findings,
    gate: record.gate
  };
}
