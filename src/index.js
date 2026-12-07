import Resolver from '@forge/resolver';
import api, { route, webTrigger } from '@forge/api';
import crypto from 'node:crypto';
import { kvs } from '@forge/kvs';
import {
  loadProofRecord,
  saveProofRecord,
  loadProjectIndex,
  fetchConfluenceBrandGuidelines,
  runDeterministicBrandAudit,
  BUILT_IN_RULES_SOURCE
} from './storage';
import { DEMO_BANNERS, DEMO_COPY_LAYERS } from './demoAssets';
import {
  isProofAttachment,
  getProofAttachmentKind,
  normalizeCopyBlocks,
  extractAddedAttachmentNames,
  appendPinReply,
  collectLinkedIssueKeys,
  mapLinkedIssuesResponse,
  isGatedTransition,
  buildAdfDescription,
  gateViolationSignature
} from './proofHelpers';
import { getWebhookSettings, saveWebhookSettings, dispatchAlert } from './notify';

export { extractAddedAttachmentNames, isProofAttachment };

const resolver = new Resolver();

async function uploadPngAttachment(issueKey, filename, base64Data) {
  const boundary = `----ProofLockBoundary${Date.now()}${Math.random().toString(16).slice(2)}`;
  const fileBuf = Buffer.from(base64Data, 'base64');
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
    'utf8'
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([header, fileBuf, footer]);

  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/attachments`,
    {
      method: 'POST',
      headers: {
        'X-Atlassian-Token': 'no-check',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Accept: 'application/json'
      },
      body
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Attachment upload failed (${res.status}): ${errText}`);
  }
  const uploaded = await res.json();
  return Array.isArray(uploaded) ? uploaded[0] : uploaded;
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
      const kind = getProofAttachmentKind(a);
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

  const safeKeys = keys.filter((k) => /^[A-Z][A-Z0-9_]*-\d+$/i.test(k));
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

resolver.define('getContextInfo', async (req) => {
  const ext = req.context?.extension || {};
  return {
    moduleType: ext.type || 'unknown',
    issueKey: ext.issue?.key || null,
    projectKey: ext.project?.key || null,
    accountId: req.context?.accountId || null
  };
});

resolver.define('getProofState', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!issueKey) {
    return { error: 'No issueKey provided.' };
  }
  const issueInfo = await fetchIssueSummaryAndAttachments(issueKey);
  const record = await loadProofRecord(issueKey);

  // Auto-select baseline (first image) and active (latest image) if unset
  if (issueInfo.attachments.length > 0) {
    let changed = false;
    const validIds = new Set(issueInfo.attachments.map((a) => a.id));
    if (!record.baselineAttachmentId || !validIds.has(record.baselineAttachmentId)) {
      record.baselineAttachmentId = issueInfo.attachments[0].id;
      changed = true;
    }
    if (!record.activeAttachmentId || !validIds.has(record.activeAttachmentId)) {
      record.activeAttachmentId = issueInfo.attachments[issueInfo.attachments.length - 1].id;
      changed = true;
    }
    if (changed) {
      await saveProofRecord(issueKey, record, { projectKey: issueInfo.projectKey });
    }
  }

  const linkedIssues = await fetchLinkedIssues(record);

  return {
    ...issueInfo,
    record,
    linkedIssues
  };
});

resolver.define('getAttachmentData', async (req) => {
  const { attachmentId, mimeType } = req.payload || {};
  if (!attachmentId) {
    throw new Error('attachmentId is required');
  }
  const res = await api.asUser().requestJira(
    route`/rest/api/3/attachment/content/${attachmentId}`
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Failed to fetch attachment ${attachmentId} (${res.status}): ${txt}`);
  }
  const arrayBuf = await res.arrayBuffer();
  const base64 = Buffer.from(arrayBuf).toString('base64');
  const safeMime = mimeType || res.headers.get('content-type') || 'image/png';
  return {
    attachmentId: String(attachmentId),
    mimeType: safeMime,
    sizeBytes: arrayBuf.byteLength,
    dataUri: `data:${safeMime};base64,${base64}`
  };
});

resolver.define('saveProofMutations', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('issueKey is required');
  }
  const record = await loadProofRecord(issueKey);

  if (req.payload.baselineAttachmentId !== undefined) {
    record.baselineAttachmentId = req.payload.baselineAttachmentId;
  }
  if (req.payload.activeAttachmentId !== undefined) {
    record.activeAttachmentId = req.payload.activeAttachmentId;
  }
  if (Array.isArray(req.payload.freezeZones)) {
    record.freezeZones = req.payload.freezeZones;
    record.pendingVerification = false;
  }
  if (Array.isArray(req.payload.pins)) {
    record.pins = req.payload.pins;
  }
  if (req.payload.auditEntry) {
    record.auditLog = [
      {
        at: new Date().toISOString(),
        actor: req.payload.auditEntry.actor || 'Reviewer',
        action: req.payload.auditEntry.action || 'UPDATE',
        detail: req.payload.auditEntry.detail || ''
      },
      ...(record.auditLog || [])
    ].slice(0, 30);
  }
  if (req.payload.clearApproval) {
    record.approvedAt = null;
    record.approvedBy = null;
  }

  // Webhook alert bookkeeping. `sig` fingerprints the current violations ('' when clean).
  // We alert only when a NEW fingerprint appears (clean -> blocked, or a different set of
  // violations), and remember it in record.lastNotifiedSig so the same problem never spams.
  const projectKey = issueKey.split('-')[0];
  const sig = gateViolationSignature(record);
  let shouldAlert = false;
  if (!sig) {
    record.lastNotifiedSig = null;
  } else if (sig !== record.lastNotifiedSig) {
    try {
      const settings = await getWebhookSettings(projectKey);
      shouldAlert = settings.configured && settings.enabled;
    } catch (err) {
      console.warn(`Webhook settings lookup failed for ${projectKey}:`, err.message);
    }
    if (shouldAlert) record.lastNotifiedSig = sig;
  }

  const saved = await saveProofRecord(issueKey, record);

  // Best effort, AFTER the save: a slow or failing webhook must never block or undo saving.
  // dispatchAlert never throws, the try/catch is only a last safety net.
  if (shouldAlert) {
    try {
      // Read the issue summary from Jira (not from the client) for the alert text.
      const summaryRes = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
      const summary = summaryRes.ok ? (await summaryRes.json())?.fields?.summary || '' : '';
      const result = await dispatchAlert(projectKey, {
        issueKey,
        summary,
        gate: saved.gate,
        violatedZones: (saved.freezeZones || []).filter((z) => z.violated),
        siteUrl: req.context?.siteUrl
      });
      if (!result.ok) console.warn(`Webhook alert for ${issueKey} failed:`, result.error);
    } catch (err) {
      console.warn(`Webhook alert for ${issueKey} failed:`, err.message);
    }
  }
  return { ok: true, record: saved };
});

// ---------------------------------------------------------------------------
// Slack / Teams webhook configuration (per Jira project)
// ---------------------------------------------------------------------------

// Resolves the project key from the payload, the module context, or the issue key prefix.
function resolveWebhookProjectKey(req) {
  const issueKey = String(req.payload?.issueKey || req.context?.extension?.issue?.key || '');
  const projectKey = String(
    req.payload?.projectKey || req.context?.extension?.project?.key || issueKey.split('-')[0] || ''
  )
    .trim()
    .toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(projectKey)) {
    throw new Error('A valid projectKey or issueKey is required.');
  }
  return projectKey;
}

// The webhook secret and the outbound call are handled with app permissions, so we check the
// CURRENT USER's real Jira permissions first: only people who can edit issues or administer
// the project may change the webhook or fire test alerts.
async function assertCanConfigureWebhook(projectKey) {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=EDIT_ISSUES,ADMINISTER_PROJECTS`
  );
  if (!res.ok) {
    throw new Error(`Cannot verify your access to project ${projectKey} (${res.status}).`);
  }
  const perms = (await res.json())?.permissions || {};
  if (!perms.EDIT_ISSUES?.havePermission && !perms.ADMINISTER_PROJECTS?.havePermission) {
    throw new Error(`You need Edit Issues or Administer Projects permission in ${projectKey} to manage webhooks.`);
  }
}

resolver.define('getWebhookConfig', async (req) => {
  const projectKey = resolveWebhookProjectKey(req);
  return { projectKey, ...(await getWebhookSettings(projectKey)) };
});

resolver.define('saveWebhookConfig', async (req) => {
  const projectKey = resolveWebhookProjectKey(req);
  await assertCanConfigureWebhook(projectKey);
  const { url, enabled } = req.payload || {};
  if (url !== undefined && typeof url !== 'string') {
    return { ok: false, error: 'url must be a string.' };
  }
  return { projectKey, ...(await saveWebhookSettings(projectKey, { url, enabled })) };
});

resolver.define('sendTestWebhook', async (req) => {
  const projectKey = resolveWebhookProjectKey(req);
  await assertCanConfigureWebhook(projectKey);
  const issueKey = String(req.payload?.issueKey || req.context?.extension?.issue?.key || `${projectKey}-0`);
  return dispatchAlert(projectKey, {
    issueKey,
    summary: 'Test alert from PROOFLOCK. Your webhook is connected.',
    gate: {
      allowed: false,
      blockerPinCount: 0,
      summary: 'Blocked: 1 Lock Box violation(s): FDIC Disclaimer (4.2% drift). This is a test message.'
    },
    violatedZones: [{ label: 'FDIC Disclaimer', driftPct: 4.2 }],
    siteUrl: req.context?.siteUrl,
    isTest: true
  });
});

resolver.define('saveCopyLayers', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const { attachmentId, blocks, force = false } = req.payload || {};
  if (!issueKey || !attachmentId) {
    throw new Error('issueKey and attachmentId are required');
  }

  const attKey = String(attachmentId);
  const normalized = normalizeCopyBlocks(blocks);
  const record = await loadProofRecord(issueKey);
  const existing = record.copyLayers?.[attKey];

  if (!force && Array.isArray(existing?.blocks) && existing.blocks.length > 0) {
    return { ok: true, skipped: true, record };
  }

  if (existing && JSON.stringify(existing.blocks || []) === JSON.stringify(normalized)) {
    return { ok: true, skipped: true, record };
  }

  record.copyLayers = {
    ...(record.copyLayers || {}),
    [attKey]: { blocks: normalized }
  };

  const saved = await saveProofRecord(issueKey, record);
  return { ok: true, skipped: false, record: saved };
});

resolver.define('addPinReply', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const { pinId, text, author } = req.payload || {};
  if (!issueKey) {
    throw new Error('issueKey is required');
  }
  const record = await loadProofRecord(issueKey);
  const { pins, reply } = appendPinReply(record.pins, { pinId, text, author });
  record.pins = pins;
  record.auditLog = [
    {
      at: reply.createdAt,
      actor: reply.author,
      action: 'PIN_REPLY',
      detail: `Replied on pin ${pinId}: "${reply.text.slice(0, 80)}"`
    },
    ...(record.auditLog || [])
  ].slice(0, 30);

  const saved = await saveProofRecord(issueKey, record);
  return { ok: true, reply, record: saved };
});

resolver.define('createLinkedJiraTask', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const { pinId, freezeZoneId, summary, description } = req.payload || {};
  if (!issueKey) {
    throw new Error('issueKey is required');
  }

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
      ? `Source Pin (${targetPin.severity || 'info'}): ${targetPin.title || 'Feedback Pin'} — ${targetPin.text || ''}`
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

  // Link newly created task back to the parent proof issue (graceful fallback if link type differs)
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

  record.auditLog = [
    {
      at: new Date().toISOString(),
      actor: 'ProofLock Studio',
      action: 'LINKED_TASK_CREATED',
      detail: `Created linked Jira task ${created.key}: "${taskSummary}"`
    },
    ...(record.auditLog || [])
  ].slice(0, 30);

  const saved = await saveProofRecord(issueKey, record, { projectKey });
  return {
    ok: true,
    linkedIssueKey: created.key,
    linkedIssueStatus: 'To Do',
    record: saved
  };
});

resolver.define('getIssueTransitions', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('issueKey is required');
  }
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

resolver.define('runIssueTransition', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const { transitionId, transitionName = '', toName = '', toCategory = '' } = req.payload || {};
  if (!issueKey || !transitionId) {
    throw new Error('issueKey and transitionId are required');
  }

  const record = await loadProofRecord(issueKey);
  let targetCategory = toCategory;
  let targetName = toName;

  if (!record.gate.allowed) {
    if (isGatedTransition({ transitionName, toName: targetName, toCategory: targetCategory })) {
      return {
        ok: false,
        blocked: true,
        error: record.gate.summary
      };
    }

    // If caller omitted toCategory, inspect live Jira transition metadata to catch done-category statuses
    if (!targetCategory) {
      try {
        const metaRes = await api.asUser().requestJira(
          route`/rest/api/3/issue/${issueKey}/transitions`
        );
        if (metaRes.ok) {
          const metaData = await metaRes.json();
          const matched = (metaData.transitions || []).find(
            (t) => String(t.id) === String(transitionId)
          );
          if (matched) {
            targetName = matched.to?.name || targetName;
            targetCategory = matched.to?.statusCategory?.key || '';
            if (
              isGatedTransition({
                transitionName: transitionName || matched.name,
                toName: targetName,
                toCategory: targetCategory
              })
            ) {
              return {
                ok: false,
                blocked: true,
                error: record.gate.summary
              };
            }
          }
        }
      } catch (err) {
        console.warn(`runIssueTransition metadata check skipped (${issueKey}):`, err.message);
      }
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

  let newStatus = targetName || transitionName || 'Updated';
  try {
    const statusRes = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=status`
    );
    if (statusRes.ok) {
      const statusData = await statusRes.json();
      newStatus = statusData.fields?.status?.name || newStatus;
    }
  } catch (err) {
    console.warn(`runIssueTransition post-status lookup skipped (${issueKey}):`, err.message);
  }

  return { ok: true, newStatus };
});

resolver.define('runBrandAudit', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('issueKey is required');
  }
  const result = await runDeterministicBrandAudit(issueKey, { useApp: false });
  const record = await loadProofRecord(issueKey);
  return { ok: true, result, record };
});

resolver.define('seedGoldenDemo', async (req) => {
  let issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const projectKey = req.payload?.projectKey || req.context?.extension?.project?.key;

  // If invoked from Project Page without an issueKey, create a fresh demo campaign ticket!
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
  }

  if (!issueKey) {
    throw new Error('Open a Jira issue or project to seed the Golden Demo.');
  }

  const v1 = await uploadPngAttachment(
    issueKey,
    'novacard_banner_v1.png',
    DEMO_BANNERS['novacard_banner_v1.png']
  );
  const v2 = await uploadPngAttachment(
    issueKey,
    'novacard_banner_v2_agency.png',
    DEMO_BANNERS['novacard_banner_v2_agency.png']
  );

  const v1Id = String(v1.id);
  const v2Id = String(v2.id);

  const record = await loadProofRecord(issueKey);
  record.baselineAttachmentId = v1Id;
  record.activeAttachmentId = v2Id;
  record.pendingVerification = false;
  record.approvedAt = null;
  record.approvedBy = null;

  // Coordinates match the exact rendered 960x540 NovaCard Pro banner regions (in percentages)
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

  record.copyLayers = {
    ...(record.copyLayers || {}),
    [v1Id]: DEMO_COPY_LAYERS['novacard_banner_v1.png'],
    [v2Id]: DEMO_COPY_LAYERS['novacard_banner_v2_agency.png']
  };

  record.pins = [
    {
      id: `pin-seed-1`,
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

  // Best-effort: link (or create) the Confluence Brand Guide so the audit reads real rules
  // on a brand-new site. This must NEVER break seeding, e.g. when Confluence is not
  // installed, so every failure is caught and the built-in rules stay in effect.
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
  record.auditLog = [
    {
      at: now,
      actor: 'PROOFLOCK Demo Seeder',
      action: 'CONFLUENCE_BRAND_GUIDE',
      detail:
        confluenceBrandGuide.status === 'unavailable'
          ? `Confluence Brand Guide not available; using ${BUILT_IN_RULES_SOURCE}.`
          : `${confluenceBrandGuide.status === 'created' ? 'Created' : 'Linked'} Confluence Brand Guide "${confluenceBrandGuide.page?.title}".`
    },
    {
      at: now,
      actor: 'PROOFLOCK Demo Seeder',
      action: 'SEEDED_DEMO',
      detail: 'Uploaded NovaCard Pro v1 (baseline) + v2 (agency revision) and locked 2 Legal Freeze-Magnets.'
    }
  ];

  const saved = await saveProofRecord(issueKey, record);
  const issueInfo = await fetchIssueSummaryAndAttachments(issueKey);
  return { ok: true, issueKey, ...issueInfo, record: saved, confluenceBrandGuide };
});

resolver.define('uploadFixedV3', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('issueKey is required');
  }
  const v3 = await uploadPngAttachment(
    issueKey,
    'novacard_banner_v3_fixed.png',
    DEMO_BANNERS['novacard_banner_v3_fixed.png']
  );
  const v3Id = String(v3.id);

  const record = await loadProofRecord(issueKey);
  record.activeAttachmentId = v3Id;
  record.pendingVerification = false;
  record.copyLayers = {
    ...(record.copyLayers || {}),
    [v3Id]: DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png']
  };
  // Auto-resolve Rovo pins from v2 since we moved to compliant v3
  record.pins = (record.pins || []).map((p) =>
    p.authorType === 'rovo' ? { ...p, resolved: true } : p
  );
  record.auditLog = [
    {
      at: new Date().toISOString(),
      actor: 'Agency Upload',
      action: 'UPLOADED_V3',
      detail: 'Uploaded novacard_banner_v3_fixed.png with restored FDIC disclaimer & compliant copy.'
    },
    ...(record.auditLog || [])
  ].slice(0, 30);

  const saved = await saveProofRecord(issueKey, record);
  const issueInfo = await fetchIssueSummaryAndAttachments(issueKey);
  return { ok: true, ...issueInfo, record: saved };
});

resolver.define('attachCertificate', async (req) => {
  const issueKey = req.payload?.issueKey || req.context?.extension?.issue?.key;
  const { dataUri } = req.payload || {};
  if (!issueKey || !dataUri) {
    throw new Error('issueKey and dataUri are required');
  }
  const base64 = dataUri.replace(/^data:image\/\w+;base64,/, '');
  const filename = `PROOFLOCK_CERTIFICATE_${issueKey}_${Date.now()}.png`;
  const uploaded = await uploadPngAttachment(issueKey, filename, base64);

  const record = await loadProofRecord(issueKey);
  record.approvedAt = new Date().toISOString();
  record.approvedBy = 'ProofLock Studio Reviewer';
  record.auditLog = [
    {
      at: record.approvedAt,
      actor: 'ProofLock Studio',
      action: 'CERTIFICATE_EXPORTED',
      detail: `Attached immutable proof certificate ${filename} to ${issueKey}.`
    },
    ...(record.auditLog || [])
  ].slice(0, 30);
  const saved = await saveProofRecord(issueKey, record);
  return { ok: true, attachment: uploaded, record: saved };
});

// Returns the key of a project the current user can create issues in, or null.
// action=create filters to projects with the CREATE_ISSUES permission (works for both
// company-managed and team-managed projects). Service desk projects are the last choice
// because their request types make a plain "Task" demo issue less likely to succeed.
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
  const projectKey = req.payload?.projectKey || req.context?.extension?.project?.key;
  const indexed = projectKey ? await loadProjectIndex(projectKey) : {};

  // Also fetch recent Jira issues via JQL so Global Page & empty queues always show real tickets
  let jiraIssues = [];
  let defaultProjectKey = projectKey || null;
  try {
    // The enhanced /search/jql endpoint rejects unbounded JQL (a bare "ORDER BY ...") with
    // a 400, so the site-wide query needs a restriction. Ten years covers any real site.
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

  // Brand-new site (0 issues) or a failed search: still discover a project so the
  // "Create & Seed NovaCard Pro Demo" button has somewhere to create its issue.
  if (!defaultProjectKey) {
    defaultProjectKey = await findCreatableProjectKey();
  }

  // Enrich with KVS proof state for the top issues so gate pills are always fresh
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
  const issueKey = String(req.payload?.issueKey || req.context?.extension?.issue?.key || '')
    .trim()
    .toUpperCase();
  const regenerate = Boolean(req.payload?.regenerate);
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) {
    throw new Error('A valid issueKey (e.g. MKT-12) is required');
  }

  // Authorization check: the ingest webtrigger uploads attachments with asApp(), so a token
  // effectively grants "create attachment" on this issue. Only hand a token to users who
  // already hold that permission themselves (asUser() enforces their real Jira access).
  const permRes = await api.asUser().requestJira(
    route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=CREATE_ATTACHMENTS`
  );
  if (!permRes.ok) {
    throw new Error(`Cannot verify access to ${issueKey} (${permRes.status}).`);
  }
  const perms = await permRes.json();
  if (!perms?.permissions?.CREATE_ATTACHMENTS?.havePermission) {
    throw new Error(`You do not have permission to add attachments to ${issueKey}.`);
  }

  const tokenKey = `ingest_token:${issueKey}`;
  let token = regenerate ? null : await kvs.get(tokenKey);
  if (!token || typeof token !== 'string') {
    token = crypto.randomBytes(24).toString('hex');
    await kvs.set(tokenKey, token);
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

// Finds the NovaCard Brand Guide in Confluence, or creates it in the first accessible space.
// Returns { ok, alreadyExists | created, page }. Throws when Confluence cannot be reached
// (for example when Confluence is not installed on the site), so callers decide how to fail.
async function ensureConfluenceBrandGuide() {
  const existing = await fetchConfluenceBrandGuidelines(false);
  if (Array.isArray(existing.pages) && existing.pages.length > 0) {
    return {
      ok: true,
      alreadyExists: true,
      page: existing.pages[0],
      source: existing.source
    };
  }

  // Only current (non-archived) spaces can receive new pages.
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

  const title = 'NovaCard Brand & Regulatory Compliance Guidelines';

  // fetchConfluenceBrandGuidelines() only scans the first page of results site-wide, so the
  // guide can exist without being detected. Confluence rejects duplicate titles in a space,
  // so look the exact title up in the target space first to keep this call idempotent.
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
    '<p>Every promotional banner, card art, and paid acquisition asset must display the full <strong>Member FDIC</strong> and <strong>variable APR</strong> disclosure footer. Legal Freeze-Magnets enforce a strict 1.5% pixel-drift tolerance on all approved disclaimer zones.</p>',
    '<h3>2. Approved Q1 Commercial Pricing</h3>',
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

// Never throws: when Confluence is not installed (or the user has no access), the UI gets
// a clear message instead of a raw HTTP error, and the audit keeps using the built-in rules.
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

export const handler = resolver.getDefinitions();

export async function onIssueUpdated(event) {
  try {
    const issueKey = event?.issue?.key;
    if (!issueKey) return;
    const addedNames = extractAddedAttachmentNames(event?.changelog?.items);
    if (addedNames.length === 0) return;

    const record = await loadProofRecord(issueKey);
    if ((record.freezeZones || []).length === 0) return;

    // Ignore certificate uploads
    if (addedNames.every((n) => n.startsWith('PROOFLOCK_CERTIFICATE_'))) return;

    record.pendingVerification = true;
    record.approvedAt = null;
    record.auditLog = [
      {
        at: new Date().toISOString(),
        actor: 'Jira Trigger',
        action: 'NEW_ATTACHMENT_DETECTED',
        detail: `New attachment (${addedNames.join(', ')}) locked Publish Gate until Freeze-Magnets verify.`
      },
      ...(record.auditLog || [])
    ].slice(0, 30);
    await saveProofRecord(issueKey, record, { useApp: true });
  } catch (err) {
    console.warn('onIssueUpdated error:', err.message);
  }
}
