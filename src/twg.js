import api, { route } from '@forge/api';
import { fetchConfluenceBrandGuidelines } from './storage';

// Campaign context for a proof: the parent epic, linked Jira issues, linked Confluence pages, and the
// Brand Guidelines pages. Jira and Confluence REST always fill the context. Atlassian Teamwork Graph is
// read through the Atlassian GraphQL Gateway (requestGraph), which is not egress.
// When the graph returns nothing, is not permitted, or is not available, the status is 'degraded' and
// the reason says why, so the UI can show a Degraded banner. The REST context is still returned.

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
    route`/rest/api/3/issue/${issueKey}?fields=summary,parent,issuelinks,project`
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
        issueType: fields.parent.fields?.issuetype?.name || null
      }
    : null;

  const relatedIssues = [];
  for (const link of fields.issuelinks || []) {
    const other = link.outwardIssue || link.inwardIssue;
    if (!other?.key) continue;
    relatedIssues.push({
      key: other.key,
      summary: other.fields?.summary || other.key,
      status: other.fields?.status?.name || 'Unknown',
      relation: link.outwardIssue ? link.type?.outward || 'relates to' : link.type?.inward || 'relates to'
    });
  }

  return { issueId: data.id ? String(data.id) : null, summary: fields.summary || issueKey, epic, relatedIssues };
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

async function fetchGraphEntities(issueAri) {
  const client = api.asUser();
  if (typeof client.requestGraph !== 'function') {
    return { entities: [], reason: 'Teamwork Graph is not available in this runtime.' };
  }
  try {
    const res = await client.requestGraph(TWG_QUERY, { issueAri });
    const body = await res.json();
    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      return { entities: [], reason: `Teamwork Graph is not permitted or not available: ${body.errors[0]?.message || 'unknown error'}` };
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

  let issueId = null;
  try {
    const jira = await fetchJiraIssueContext(issueKey);
    issueId = jira.issueId;
    context.summary = jira.summary;
    context.epic = jira.epic;
    context.relatedIssues = jira.relatedIssues;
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

  let graphReason;
  if (!cloudId || !issueId) {
    graphReason = 'Teamwork Graph was not queried: the site cloudId or the issue ID is unknown.';
  } else {
    const graph = await fetchGraphEntities(`ari:cloud:jira:${cloudId}:issue/${issueId}`);
    context.graphEntities = graph.entities;
    graphReason = graph.reason;
  }

  if (!graphReason && problems.length === 0) {
    return { status: 'live', reason: null, source: 'teamwork-graph', context };
  }
  const reasons = graphReason ? [graphReason, ...problems] : problems;
  return {
    status: 'degraded',
    reason: `${reasons.join(' ')} Showing context from Jira and Confluence REST.`,
    source: 'jira-confluence-rest',
    context
  };
}
