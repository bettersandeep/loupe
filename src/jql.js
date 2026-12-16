import api, { route } from '@forge/api';
import { ISSUE_KEY_RX, normalizeIssueKey, verifyRecordAuditChain } from './proofHelpers';
import { listBrowsableProjectKeys, loadProjectProofRecords } from './storage';

const SUPPORTED_OPERATORS = ['in', 'not in'];
const BULK_FETCH_LIMIT = 100;

// The sidebar badge fields of the 'prooflock' issue property.
// statusType is a Jira lozenge appearance: success (green) or removed (red).
export function syncIssuePropertyLabel(gate) {
  if (gate?.tamperFrozen) {
    return { statusLabel: 'Tampered - Gate Frozen', statusType: 'removed' };
  }
  if (gate?.allowed) {
    return { statusLabel: 'Cleared', statusType: 'success' };
  }
  const parts = [];
  const violations = Number(gate?.violationCount || 0);
  const blockers = Number(gate?.blockerPinCount || 0);
  if (violations > 0) {
    parts.push(`${violations} Lock ${violations === 1 ? 'Box' : 'Boxes'}`);
  }
  if (blockers > 0) {
    parts.push(`${blockers} Blocker ${blockers === 1 ? 'Pin' : 'Pins'}`);
  }
  if (gate?.pendingVerification) {
    parts.push('Pending Verification');
  }
  const statusLabel = parts.length > 0 ? `Blocked - ${parts.join(', ')}` : 'Blocked';
  return { statusLabel, statusType: 'removed' };
}

// Returns an error message for a clause this function cannot answer, or null.
function findClauseError(functionName, clause) {
  if (!clause || typeof clause !== 'object') {
    return `${functionName}() received no JQL clause.`;
  }
  const operator = String(clause.operator || '').toLowerCase();
  if (!SUPPORTED_OPERATORS.includes(operator)) {
    return `${functionName}() supports only the "in" and "not in" operators.`;
  }
  if (Array.isArray(clause.arguments) && clause.arguments.length > 0) {
    return `${functionName}() takes no arguments.`;
  }
  return null;
}

// Keeps only the issue keys the calling user can see. Bulk fetch skips issues hidden by issue security.
async function keepVisibleIssueKeys(issueKeys) {
  const visible = [];
  for (let start = 0; start < issueKeys.length; start += BULK_FETCH_LIMIT) {
    const chunk = issueKeys.slice(start, start + BULK_FETCH_LIMIT);
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ issueIdsOrKeys: chunk, fields: ['summary'] })
    });
    if (!res.ok) {
      throw new Error(`Could not verify issue visibility (${res.status}).`);
    }
    for (const issue of (await res.json())?.issues || []) {
      if (ISSUE_KEY_RX.test(String(issue?.key || ''))) {
        visible.push(issue.key);
      }
    }
  }
  return visible;
}

function buildIssueKeyClause(issueKeys, operator) {
  const negated = operator === 'not in';
  if (issueKeys.length === 0) {
    return negated ? 'key is not EMPTY' : 'key is EMPTY';
  }
  return `key ${negated ? 'not in' : 'in'} (${issueKeys.join(', ')})`;
}

// The jira:jqlFunction contract: return { jql } or { error }, never throw.
// That is why this one try/catch turns any Jira or storage failure into a clean { error }.
async function answerProofJqlFunction(args, functionName, recordMatches) {
  const clause = args?.clause;
  const clauseError = findClauseError(functionName, clause);
  if (clauseError) {
    return { error: clauseError };
  }
  const operator = String(clause.operator).toLowerCase();
  try {
    const matchingKeys = [];
    for (const projectKey of await listBrowsableProjectKeys()) {
      for (const record of await loadProjectProofRecords(projectKey)) {
        if (recordMatches(record)) {
          matchingKeys.push(record.issueKey);
        }
      }
    }
    const visibleKeys = await keepVisibleIssueKeys(matchingKeys);
    return { jql: buildIssueKeyClause(visibleKeys, operator) };
  } catch (err) {
    console.error(`${functionName}() failed:`, err?.message || err);
    return { error: `${functionName}() could not read the PROOFLOCK gate state. Try again.` };
  }
}

function isGateBlocked(record) {
  return !record.gate?.allowed;
}

function isAuditChainTampered(record) {
  return record.tamperFrozen === true || !verifyRecordAuditChain(record).valid;
}

export function prooflockBlockedJql(args) {
  return answerProofJqlFunction(args, 'prooflockBlocked', isGateBlocked);
}

export function prooflockTamperedJql(args) {
  return answerProofJqlFunction(args, 'prooflockTampered', isAuditChainTampered);
}

// jira:issueContext dynamicProperties: shows the live gate badge on the collapsed sidebar panel.
// Reads the 'prooflock' issue property that syncIssueProperty writes.
// ponytail: accepts the issue key at payload.extension or payload.context.extension; keep only the one Jira sends.
export async function getIssueContextProperties(payload) {
  const issueKey = normalizeIssueKey(
    payload?.extension?.issue?.key || payload?.context?.extension?.issue?.key
  );
  if (!issueKey) {
    return { label: 'PROOFLOCK Creative Proofing' };
  }
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/properties/prooflock`);
  if (!res.ok) {
    return { label: 'PROOFLOCK Creative Proofing' };
  }
  const value = (await res.json())?.value || {};
  const badge = value.statusLabel ? value : syncIssuePropertyLabel(value);
  return {
    label: 'PROOFLOCK Creative Proofing',
    status: {
      type: 'lozenge',
      value: { label: badge.statusLabel, type: badge.statusType }
    }
  };
}
