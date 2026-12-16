import api, { route } from '@forge/api';
import { fetchConfluenceBrandGuidelines, loadProofRecord } from './storage';

// Campaign context for a proof: the parent epic, reviewers, linked Jira issues, linked Confluence pages,
// and the Brand Guidelines pages. Jira and Confluence REST always fill the context. Atlassian Teamwork Graph
// is queried through requestTeamworkGraph (with fallback to requestGraph), which is not egress.
// When the graph returns nothing, is not permitted, or is not available, status is 'degraded' (twgStatus: 'degraded')
// and the reason explains why so the UI can show a Degraded badge. The REST context is still returned.

// ponytail: one graph relationship (Confluence content that references the issue).
// Add more graphStore relationships when the UI needs them.
const TWG_QUERY = `query ProofLockCampaignGraph($issueAri: ID!) {
  graphStore {
    contentReferencedEntityInverse(id: $issueAri) {
      edges { id }
    }
  }
}`;

async function fetchJiraIssueContext(issueKey) {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,parent,issuelinks,project,assignee,reporter`
  );
  if (!res.ok) {
    throw new Error(`Could not read ${issueKey} from Jira (${res.status}).`);
  }
  const data = await res.json();
  const fields = data.fields || {};

  const epic = fields.parent?.key
    ? {
        key: fields.parent.key,
        summary: fields.parent.fields?.summary || fields.parent.key,
        issueType: fields.parent.fields?.issuetype?.name || null,
        ...(fields.parent.fields?.status?.name ? { status: fields.parent.fields.status.name } : {})
      }
    : null;

  const reviewerSet = new Set();
  if (fields.assignee?.displayName) reviewerSet.add(fields.assignee.displayName);
  if (fields.reporter?.displayName) reviewerSet.add(fields.reporter.displayName);

  const relatedIssues = [];
  for (const link of fields.issuelinks || []) {
    const other = link.outwardIssue || link.inwardIssue;
    if (!other?.key) continue;
    if (other.fields?.assignee?.displayName) reviewerSet.add(other.fields.assignee.displayName);
    relatedIssues.push({
      key: other.key,
      summary: other.fields?.summary || other.key,
      status: other.fields?.status?.name || 'Unknown',
      relation: link.outwardIssue ? link.type?.outward || 'relates to' : link.type?.inward || 'relates to'
    });
  }

  return {
    issueId: data.id ? String(data.id) : null,
    summary: fields.summary || issueKey,
    epic,
    reviewers: Array.from(reviewerSet),
    relatedIssues
  };
}

// Confluence pages linked from the issue (Jira remote links of type Confluence).
async function fetchLinkedConfluencePages(issueKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`);
  if (!res.ok) return [];
  const links = await res.json();
  const pages = [];
  for (const link of Array.isArray(links) ? links : []) {
    if (link.application?.type !== 'com.atlassian.confluence') continue;
    pages.push({ title: link.object?.title || 'Confluence page', url: link.object?.url || null });
  }
  return pages;
}

// Prefer requestTeamworkGraph when exposed by the Forge runtime, falling back to requestGraph.
// Always check res.ok before parsing JSON so HTTP errors degrade cleanly instead of throwing parse errors.
async function fetchGraphEntities(issueAri) {
  const client = api.asUser();
  const graphFn =
    typeof client.requestTeamworkGraph === 'function'
      ? client.requestTeamworkGraph.bind(client)
      : typeof client.requestGraph === 'function'
        ? client.requestGraph.bind(client)
        : null;
  if (!graphFn) {
    return { entities: [], reason: 'Teamwork Graph is not available in this runtime.' };
  }
  try {
    const res = await graphFn(TWG_QUERY, { issueAri });
    if (!res || res.ok === false) {
      return {
        entities: [],
        reason: `Teamwork Graph request failed with HTTP ${res?.status || 'error'}.`
      };
    }
    const body = await res.json();
    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      return {
        entities: [],
        reason: `Teamwork Graph is not permitted or not available: ${body.errors[0]?.message || 'unknown error'}`
      };
    }
    const edges = body?.data?.graphStore?.contentReferencedEntityInverse?.edges || [];
    const entities = [];
    for (const edge of edges) {
      if (typeof edge?.id === 'string') entities.push(edge.id);
    }
    if (entities.length === 0) {
      return { entities: [], reason: 'Teamwork Graph returned no related entities for this issue.' };
    }
    return { entities, reason: null };
  } catch (err) {
    return { entities: [], reason: `Teamwork Graph request failed: ${err?.message || err}` };
  }
}

export async function fetchCampaignContext(issueKey, { cloudId = null } = {}) {
  const context = {
    issueKey,
    summary: issueKey,
    epic: null,
    relatedIssues: [],
    confluencePages: [],
    brandGuidePages: [],
    graphEntities: []
  };
  const problems = [];
  let reviewers = [];

  let issueId = null;
  try {
    const jira = await fetchJiraIssueContext(issueKey);
    issueId = jira.issueId;
    context.summary = jira.summary;
    context.epic = jira.epic;
    context.relatedIssues = jira.relatedIssues;
    reviewers = jira.reviewers;
  } catch (err) {
    problems.push(err?.message || String(err));
  }

  try {
    context.confluencePages = await fetchLinkedConfluencePages(issueKey);
  } catch (err) {
    problems.push(`Linked Confluence pages unavailable: ${err?.message || err}`);
  }

  const guideline = await fetchConfluenceBrandGuidelines();
  context.brandGuidePages = guideline.pages || [];

  // When Jira fields list no assignee/reporter, fall back to Lock Box owners stored on the proof record.
  if (reviewers.length === 0) {
    try {
      const record = await loadProofRecord(issueKey);
      const ownerSet = new Set();
      for (const zone of record?.freezeZones || []) {
        if (typeof zone?.owner === 'string' && zone.owner.trim()) {
          ownerSet.add(zone.owner.trim());
        }
      }
      if (typeof record?.approvedBy === 'string' && record.approvedBy.trim()) {
        ownerSet.add(record.approvedBy.trim());
      }
      reviewers = Array.from(ownerSet);
    } catch {
      // Ignore KVS fallback errors so campaign context never fails to load.
    }
  }

  const primaryGuidePage = context.brandGuidePages[0] || context.confluencePages[0] || null;
  const brandGuide = primaryGuidePage
    ? {
        title: primaryGuidePage.title,
        status: context.brandGuidePages[0] ? 'Current' : 'Linked',
        ...(primaryGuidePage.url ? { url: primaryGuidePage.url } : {})
      }
    : null;

  let graphReason;
  if (!cloudId || !issueId) {
    graphReason = 'Teamwork Graph was not queried: the site cloudId or the issue ID is unknown.';
  } else {
    const graph = await fetchGraphEntities(`ari:cloud:jira:${cloudId}:issue/${issueId}`);
    context.graphEntities = graph.entities;
    graphReason = graph.reason;
  }

  if (!graphReason && problems.length === 0) {
    return {
      status: 'live',
      twgStatus: 'ok',
      reason: null,
      source: 'teamwork-graph',
      epic: context.epic,
      reviewers,
      brandGuide,
      context
    };
  }
  const reasons = graphReason ? [graphReason, ...problems] : problems;
  return {
    status: 'degraded',
    twgStatus: 'degraded',
    reason: `${reasons.join(' ')} Showing context from Jira and Confluence REST.`,
    source: 'jira-confluence-rest',
    epic: context.epic,
    reviewers,
    brandGuide,
    context
  };
}
