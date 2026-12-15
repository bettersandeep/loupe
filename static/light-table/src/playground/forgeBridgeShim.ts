// In-browser stand-in for '@forge/bridge' (aliased only by vite.playground.config.ts).
// It runs the resolver logic of src/index.js, src/storage.js and src/rovo.js against an in-memory store,
// pre-seeded exactly like seedGoldenDemo on MKT-101. Nothing leaves the browser.
import type {
  CampaignContext,
  ComplianceRadarProject,
  ComplianceRadarResponse,
  CopyBlock,
  CopyLayer,
  FreezeZone,
  GateState,
  GuidelineImpactItem,
  GuidelineImpactResponse,
  JiraTransition,
  LinkedIssueInfo,
  LockBoxTemplate,
  ProofAttachment,
  ProofPin,
  ProofRecord
} from '../types';
import {
  appendHashedAuditEntry,
  verifyAuditChain,
  verifyAuditChainDetailed,
  type ChainEntry,
  type DetailedChainVerdict
} from './browserAuditChain';
import { auditCopyBlocks, parseBrandGuide, pinBrandFindings, type BrandFinding } from './browserBrandAudit';
import {
  handleMcpJsonRpc,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpStore,
  type OpenProofSummary
} from './browserMcpServer';

export interface PlaygroundGate extends GateState {
  tamperFrozen: boolean;
}

export interface PlaygroundRecord extends Omit<ProofRecord, 'auditLog' | 'gate' | 'copyLayers'> {
  auditLog: ChainEntry[];
  gate: PlaygroundGate;
  copyLayers: Record<string, CopyLayer>;
  approvedAt: string | null;
  approvedBy: string | null;
  approvedSha256: string | null;
  uploadedByAccountId: string | null;
  tamperFrozen: boolean;
  tamperDrill: { entryHash: string; originalDetail: string; startedAt?: string; startedBy: string } | null;
}

export interface BrandAuditResult {
  issueKey: string;
  guidelineSource: string;
  findingCount: number;
  findings: BrandFinding[];
  audited?: boolean;
  message?: string;
  gate?: PlaygroundGate;
}

export type TourStep = 1 | 2 | 3 | 4;

export interface PlaygroundEventDetail {
  type: 'tamper' | 'restore' | 'reset' | 'mcp';
  verdict?: DetailedChainVerdict;
}

interface IssueState {
  issueKey: string;
  projectKey: string;
  summary: string;
  status: string;
  attachments: ProofAttachment[];
  record: PlaygroundRecord;
}

type TemplateZone = Pick<FreezeZone, 'label' | 'owner' | 'xPct' | 'yPct' | 'wPct' | 'hPct' | 'tolerancePct'>;

interface StoredLockBoxTemplate {
  id: string;
  name: string;
  zones: TemplateZone[];
  createdBy: string;
  createdAt: string;
}

interface PlaygroundDb {
  issue: IssueState;
  linkedIssues: Record<string, LinkedIssueInfo>;
  nextIssueNumber: number;
  strictSod: boolean;
  uploadedData: Record<string, string>;
  uploadChunks: Record<string, string[]>;
  lockBoxTemplates: StoredLockBoxTemplate[];
}

export const PLAYGROUND_ISSUE_KEY = 'MKT-101';
const PROJECT_KEY = 'MKT';
const ISSUE_SUMMARY = 'NovaCard Pro Q1 Launch Banner - Legal & Brand Creative Proof';
const CURRENT_USER_NAME = 'Playground Judge';
const CURRENT_ACCOUNT_ID = 'playground-judge';
const AGENCY_ACCOUNT_ID = 'agency-uploader';
const TAMPER_DRILL_MARK = ' [UNAUTHORIZED EDIT: approval record forged by tamper drill]';

/** Other open MKT creatives. They are static samples: only MKT-101 is live in the playground. */
const SAMPLE_OPEN_CREATIVES: GuidelineImpactItem[] = [
  {
    issueKey: 'MKT-104',
    summary: 'NovaCard Pro spring cashback email header (sample)',
    status: 'In Progress',
    gateAllowed: true,
    reason: 'Must carry the MANDATORY "Member FDIC" disclosure.'
  },
  {
    issueKey: 'MKT-109',
    summary: 'NovaCard Pro airport billboard (sample)',
    status: 'In Review',
    gateAllowed: false,
    reason: 'Copy uses the BANNED claim "zero risk".'
  }
];

/** Static sample projects for the Compliance Radar. Only the MKT row is computed from the live store. */
const SAMPLE_RADAR_PROJECTS: ComplianceRadarProject[] = [
  {
    projectKey: 'BRND',
    projectName: 'Brand Studio (sample)',
    proofCount: 6,
    blockedCount: 2,
    clearedCount: 4,
    tamperedCount: 0,
    meanRevisions: 2.3
  },
  {
    projectKey: 'RTL',
    projectName: 'Retail Promotions (sample)',
    proofCount: 4,
    blockedCount: 2,
    clearedCount: 2,
    tamperedCount: 1,
    meanRevisions: 3
  }
];

const SAMPLE_RADAR_CLAUSES: Record<string, number> = {
  'MANDATORY: Member FDIC disclosure missing': 3,
  'BANNED: "guaranteed" claim': 2,
  'RETIRED_PRICE: $49/mo': 1
};

/** Workflow statuses for MKT-101. Each status lists the transitions Jira would offer from it. */
const WORKFLOW: Record<string, JiraTransition[]> = {
  'In Review': [
    { id: '31', name: 'Approve', toName: 'Approved' },
    { id: '21', name: 'Request changes', toName: 'In Progress' }
  ],
  'In Progress': [{ id: '11', name: 'Submit for review', toName: 'In Review' }],
  Approved: [{ id: '41', name: 'Publish', toName: 'Published' }],
  Published: []
};

function emitTourStep(step: TourStep) {
  window.dispatchEvent(new CustomEvent('prooflock:tour', { detail: { step } }));
}

function emitPlaygroundEvent(detail: PlaygroundEventDetail) {
  window.dispatchEvent(new CustomEvent<PlaygroundEventDetail>('prooflock:playground-event', { detail }));
}

/**
 * Mirror of computeGate in src/storage.js, plus a live SHA-256 chain check.
 * A broken chain blocks the gate even when no tamper drill set tamperFrozen.
 */
async function computeGate(record: PlaygroundRecord): Promise<PlaygroundGate> {
  const violatedZones = record.freezeZones.filter((z) => z.violated);
  const openBlockers = record.pins.filter((p) => !p.resolved && p.severity === 'blocker');
  const pending = Boolean(record.pendingVerification);
  const tamperFrozen = record.tamperFrozen === true;
  const chain = await verifyAuditChain(record.auditLog);
  const allowed =
    !tamperFrozen && chain.valid && violatedZones.length === 0 && openBlockers.length === 0 && !pending;

  const reasons: string[] = [];
  if (tamperFrozen) {
    reasons.push('Audit chain tamper detected, Publish Gate frozen until the verified SHA-256 chain is restored');
  } else if (!chain.valid) {
    reasons.push(`Audit chain broken at entry ${chain.brokenIndex}, the SHA-256 ledger cannot be trusted`);
  }
  if (pending) reasons.push('New attachment pending Lock Box verification');
  if (violatedZones.length > 0) {
    const names = violatedZones.map((z) => `${z.label} (${Number(z.driftPct || 0).toFixed(1)}% drift)`).join(', ');
    reasons.push(`${violatedZones.length} Lock Box violation(s): ${names}`);
  }
  if (openBlockers.length > 0) reasons.push(`${openBlockers.length} open Compliance Blocker pin(s)`);

  let summary = `Blocked: ${reasons.join('; ')}.`;
  if (allowed) {
    summary =
      record.freezeZones.length > 0
        ? `Cleared: all ${record.freezeZones.length} Lock Box(es) verified and 0 blocker pins open.`
        : 'Cleared: no active blocks.';
  }
  return {
    allowed,
    violationCount: violatedZones.length,
    blockerPinCount: openBlockers.length,
    pendingVerification: pending,
    tamperFrozen,
    summary
  };
}

function demoAttachment(id: string, filename: string, versionNumber: number): ProofAttachment {
  return { id, filename, mimeType: 'image/png', kind: 'image', versionNumber };
}

async function loadDemoAssets() {
  return import('prooflock-demo-assets');
}

/**
 * Builds MKT-101 like seedGoldenDemo leaves it: v1 baseline, v2 agency revision, 2 Lock Boxes.
 * Strict separation of duties starts ON so judges see the hardened default.
 */
async function buildSeededDb(): Promise<PlaygroundDb> {
  const { DEMO_COPY_LAYERS } = await loadDemoAssets();
  const v1Id = 'att-v1';
  const v2Id = 'att-v2';
  const now = new Date().toISOString();
  const zone = (z: Pick<FreezeZone, 'id' | 'label' | 'owner' | 'xPct' | 'yPct' | 'wPct' | 'hPct'>): FreezeZone => ({
    ...z,
    tolerancePct: 1.5,
    driftPct: 0,
    violated: false,
    baselineAttachmentId: v1Id
  });

  let auditLog = await appendHashedAuditEntry([], {
    at: now,
    actor: 'PROOFLOCK Demo Seeder',
    action: 'SEEDED_DEMO',
    detail: 'Uploaded NovaCard Pro v1 (baseline) + v2 (agency revision) and locked 2 legal Lock Boxes.'
  });
  auditLog = await appendHashedAuditEntry(auditLog, {
    at: now,
    actor: 'PROOFLOCK Demo Seeder',
    action: 'CONFLUENCE_BRAND_GUIDE',
    detail: `Linked Confluence Brand Guide "${parseBrandGuide().pages[0].title}".`
  });

  const record: PlaygroundRecord = {
    issueKey: PLAYGROUND_ISSUE_KEY,
    baselineAttachmentId: v1Id,
    activeAttachmentId: v2Id,
    freezeZones: [
      zone({ id: 'fz-fdic-disclaimer', label: 'FDIC & APR Legal Disclaimer', owner: 'Legal Compliance', xPct: 4.3, yPct: 84.4, wPct: 91.4, hPct: 11.4 }),
      zone({ id: 'fz-price-badge', label: 'Approved $59/mo Price Badge', owner: 'Finance & Pricing', xPct: 5.2, yPct: 55.2, wPct: 21.8, hPct: 14.6 })
    ],
    pins: [
      {
        id: 'pin-seed-1',
        attachmentId: v2Id,
        xPct: 40,
        yPct: 62,
        severity: 'info',
        author: 'Maya (Brand Lead)',
        authorType: 'human',
        title: 'Larger CTA looks sharper',
        text: 'Love the bolder CTA weight in v2 - check that the footer disclaimer did not shift.',
        resolved: false,
        createdAt: now
      }
    ],
    copyLayers: {
      [v1Id]: structuredClone(DEMO_COPY_LAYERS['novacard_banner_v1.png']),
      [v2Id]: structuredClone(DEMO_COPY_LAYERS['novacard_banner_v2_agency.png'])
    },
    auditLog,
    pendingVerification: true,
    approvedAt: null,
    approvedBy: null,
    approvedSha256: null,
    uploadedByAccountId: AGENCY_ACCOUNT_ID,
    strictSod: true,
    certificateSha256: null,
    tamperFrozen: false,
    tamperDrill: null,
    gate: {
      allowed: false,
      violationCount: 0,
      blockerPinCount: 0,
      pendingVerification: true,
      tamperFrozen: false,
      summary: ''
    }
  };
  record.gate = await computeGate(record);

  return {
    issue: {
      issueKey: PLAYGROUND_ISSUE_KEY,
      projectKey: PROJECT_KEY,
      summary: ISSUE_SUMMARY,
      status: 'In Review',
      attachments: [
        demoAttachment(v1Id, 'novacard_banner_v1.png', 1),
        demoAttachment(v2Id, 'novacard_banner_v2_agency.png', 2)
      ],
      record
    },
    linkedIssues: {},
    nextIssueNumber: 102,
    strictSod: true,
    uploadedData: {},
    uploadChunks: {},
    lockBoxTemplates: []
  };
}

let dbPromise: Promise<PlaygroundDb> = buildSeededDb();

// ponytail: one global queue serializes every resolver call; per-issue queues only matter with many issues.
let queueTail: Promise<unknown> = Promise.resolve();
function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = queueTail.catch(() => undefined).then(task);
  queueTail = next;
  return next;
}

async function requireIssue(payload: Record<string, unknown>): Promise<IssueState> {
  const db = await dbPromise;
  const key = String(payload.issueKey ?? '').trim().toUpperCase();
  if (key !== db.issue.issueKey) {
    throw new Error(`Issue ${key || '(none)'} does not exist in the playground. Use ${PLAYGROUND_ISSUE_KEY}.`);
  }
  return db.issue;
}

async function saveRecord(issue: IssueState, record: PlaygroundRecord): Promise<PlaygroundRecord> {
  record.gate = await computeGate(record);
  issue.record = record;
  return record;
}

function latestAttachmentId(issue: IssueState): string | null {
  return issue.attachments[issue.attachments.length - 1]?.id ?? null;
}

async function buildProofState(issue: IssueState) {
  const db = await dbPromise;
  const record = structuredClone(issue.record);
  const latest = latestAttachmentId(issue);
  if (latest) record.activeAttachmentId = latest;
  return {
    issueKey: issue.issueKey,
    projectKey: issue.projectKey,
    summary: issue.summary,
    status: issue.status,
    attachments: structuredClone(issue.attachments),
    latestAttachmentId: latest,
    currentUserName: CURRENT_USER_NAME,
    record,
    linkedIssues: structuredClone(db.linkedIssues),
    auditChain: await verifyAuditChain(record.auditLog),
    strictSod: db.strictSod,
    selfApprovalWarning: record.uploadedByAccountId === CURRENT_ACCOUNT_ID,
    campaignContext: buildCampaignContext()
  };
}

/**
 * The playground has no Teamwork Graph, so it reports 'degraded' exactly like the backend does
 * when Teamwork Graph does not answer and the campaign data comes from the REST fallback.
 */
function buildCampaignContext(): CampaignContext {
  return {
    epic: { key: 'MKT-100', summary: 'NovaCard Pro Q1 Launch Campaign', status: 'In Progress' },
    reviewers: ['Maya (Brand Lead)', 'Legal Compliance', 'Finance & Pricing'],
    brandGuide: { title: parseBrandGuide().pages[0].title, status: 'Current' },
    twgStatus: 'degraded'
  };
}

function isOpenStatus(status: string): boolean {
  return status !== 'Published';
}

function buildGuidelineImpact(db: PlaygroundDb): GuidelineImpactResponse {
  const issue = db.issue;
  const affected: GuidelineImpactItem[] = [];
  if (isOpenStatus(issue.status)) {
    affected.push({
      issueKey: issue.issueKey,
      summary: issue.summary,
      status: issue.status,
      gateAllowed: issue.record.gate.allowed,
      reason: issue.record.gate.summary
    });
  }
  for (const sample of SAMPLE_OPEN_CREATIVES) {
    affected.push(structuredClone(sample));
  }
  return {
    ok: true,
    guideline: { title: parseBrandGuide().pages[0].title },
    affected,
    twgStatus: 'degraded'
  };
}

function listOpenProofsIn(db: PlaygroundDb, projectKey: string | null): { projectKey: string; proofs: OpenProofSummary[] } {
  const key = projectKey || PROJECT_KEY;
  const issue = db.issue;
  const proofs: OpenProofSummary[] = [];
  if (key === issue.projectKey && isOpenStatus(issue.status)) {
    proofs.push({
      issueKey: issue.issueKey,
      summary: issue.summary,
      status: issue.status,
      publishAllowed: issue.record.gate.allowed,
      gateSummary: issue.record.gate.summary,
      lockBoxCount: issue.record.freezeZones.length
    });
  }
  return { projectKey: key, proofs };
}

/** KPIs and clause counts add the live MKT-101 numbers to the static sample projects. */
async function buildComplianceRadar(db: PlaygroundDb): Promise<ComplianceRadarResponse> {
  const issue = db.issue;
  const record = issue.record;
  const chain = await verifyAuditChain(record.auditLog);
  const generatedAt = new Date().toISOString();
  const liveTampered = !chain.valid || record.tamperFrozen ? 1 : 0;

  const liveProject: ComplianceRadarProject = {
    projectKey: PROJECT_KEY,
    projectName: 'Marketing (live)',
    proofCount: 1,
    blockedCount: record.gate.allowed ? 0 : 1,
    clearedCount: record.gate.allowed ? 1 : 0,
    tamperedCount: liveTampered,
    meanRevisions: issue.attachments.length,
    auditPack: {
      format: 'prooflock-audit-pack',
      version: 1,
      generatedAt,
      projectKey: PROJECT_KEY,
      proofs: [
        {
          issueKey: issue.issueKey,
          summary: issue.summary,
          status: issue.status,
          gate: structuredClone(record.gate),
          auditChain: chain,
          approvedSha256: record.approvedSha256,
          auditLog: structuredClone(record.auditLog)
        }
      ]
    }
  };
  const projects = [liveProject, ...structuredClone(SAMPLE_RADAR_PROJECTS)];

  let blockedProofs = 0;
  let clearedProofs = 0;
  let tamperedChains = 0;
  let proofTotal = 0;
  let revisionTotal = 0;
  for (const project of projects) {
    blockedProofs += project.blockedCount;
    clearedProofs += project.clearedCount;
    tamperedChains += project.tamperedCount;
    proofTotal += project.proofCount;
    revisionTotal += project.meanRevisions * project.proofCount;
  }

  const clauseCounts: Record<string, number> = { ...SAMPLE_RADAR_CLAUSES };
  for (const zone of record.freezeZones) {
    if (!zone.violated) continue;
    const clause = `Lock Box: ${zone.label}`;
    clauseCounts[clause] = (clauseCounts[clause] || 0) + 1;
  }
  for (const pin of record.pins) {
    if (pin.resolved || pin.authorType !== 'rovo') continue;
    clauseCounts[pin.title] = (clauseCounts[pin.title] || 0) + 1;
  }
  const topViolatedClauses = Object.entries(clauseCounts)
    .map(([clause, count]) => ({ clause, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return {
    ok: true,
    generatedAt,
    kpis: {
      blockedProofs,
      clearedProofs,
      tamperedChains,
      meanRevisions: proofTotal > 0 ? Number((revisionTotal / proofTotal).toFixed(1)) : 0
    },
    topViolatedClauses,
    projects
  };
}

function toTemplateSummary(template: StoredLockBoxTemplate): LockBoxTemplate {
  return {
    id: template.id,
    name: template.name,
    zoneCount: template.zones.length,
    createdBy: template.createdBy,
    createdAt: template.createdAt
  };
}

/** Allows float rounding from the canvas (round2 of a clamped value can overshoot 100 by 0.005). */
const ZONE_BOUNDS_EPSILON_PCT = 0.01;

/**
 * Rejects a Lock Box that does not sit fully inside the proof. A zone outside the image covers
 * no pixels, so it could never detect drift and would silently pass the Publish Gate.
 */
function assertFreezeZoneInBounds(zone: FreezeZone) {
  const { xPct, yPct, wPct, hPct } = zone;
  const allFinite = [xPct, yPct, wPct, hPct].every((v) => typeof v === 'number' && Number.isFinite(v));
  const inBounds =
    allFinite &&
    xPct >= 0 &&
    yPct >= 0 &&
    wPct > 0 &&
    hPct > 0 &&
    xPct + wPct <= 100 + ZONE_BOUNDS_EPSILON_PCT &&
    yPct + hPct <= 100 + ZONE_BOUNDS_EPSILON_PCT;
  if (!inBounds) {
    throw new Error(
      `Lock Box "${zone.label || zone.id}" is outside the proof (x ${xPct}%, y ${yPct}%, w ${wPct}%, h ${hPct}%). ` +
        'Draw it inside the image.'
    );
  }
}

/** Mirror of assertSeparationOfDuties in src/storage.js. Fails closed when the approver is unknown. */
function assertSeparationOfDuties(db: PlaygroundDb, record: PlaygroundRecord, approverAccountId: string) {
  if (!db.strictSod || !record.uploadedByAccountId) return;
  if (!approverAccountId || !approverAccountId.trim()) {
    throw new Error('Separation of duties: the approving account could not be verified, so approval is refused.');
  }
  if (approverAccountId === record.uploadedByAccountId) {
    throw new Error('Separation of duties: the account that uploaded this proof cannot self-approve it.');
  }
}

/** Mirror of auditAndPinBrandViolations in src/storage.js, with the seeded Confluence page as the source. */
async function runBrandAuditOn(issue: IssueState): Promise<BrandAuditResult> {
  const record = structuredClone(issue.record);
  const guide = parseBrandGuide();
  const activeId = record.activeAttachmentId;
  const copyLayer = activeId ? record.copyLayers[activeId] : null;
  if (!copyLayer || copyLayer.blocks.length === 0) {
    return {
      issueKey: issue.issueKey,
      guidelineSource: guide.source,
      findingCount: 0,
      findings: [],
      audited: false,
      message: 'No creative copy layers found on this proof yet. Upload a proof or seed the Golden Demo.'
    };
  }
  const findings = auditCopyBlocks(copyLayer.blocks, guide);
  record.pins = pinBrandFindings(record.pins, findings, activeId);
  record.auditLog = await appendHashedAuditEntry(record.auditLog, {
    actor: 'ProofLock Rovo Auditor',
    action: 'BRAND_AUDIT',
    detail: `Checked against ${guide.source}: ${findings.length} finding(s).`
  });
  const saved = await saveRecord(issue, record);
  emitTourStep(2);
  return {
    issueKey: issue.issueKey,
    guidelineSource: guide.source,
    findingCount: findings.length,
    findings,
    gate: saved.gate
  };
}

async function readStagedPayload(db: PlaygroundDb, payload: Record<string, unknown>, directField: string): Promise<string> {
  if (payload.uploadId === undefined || payload.uploadId === null) {
    const direct = payload[directField];
    if (typeof direct !== 'string' || !direct) throw new Error(`${directField} or uploadId is required`);
    return direct;
  }
  const uploadId = String(payload.uploadId);
  const chunks = db.uploadChunks[uploadId] || [];
  const total = Number(payload.totalChunks);
  for (let i = 0; i < total; i += 1) {
    if (typeof chunks[i] !== 'string') throw new Error(`Upload chunk ${i + 1} of ${total} is missing.`);
  }
  delete db.uploadChunks[uploadId];
  return chunks.slice(0, total).join('');
}

type Resolver = (payload: Record<string, unknown>) => Promise<unknown>;

const RESOLVERS: Record<string, Resolver> = {
  async getContextInfo() {
    return {
      moduleType: 'jira:issuePanel',
      issueKey: PLAYGROUND_ISSUE_KEY,
      projectKey: PROJECT_KEY,
      accountId: CURRENT_ACCOUNT_ID
    };
  },

  async getProofState(payload) {
    return buildProofState(await requireIssue(payload));
  },

  async listProjectProofs() {
    const db = await dbPromise;
    const issue = db.issue;
    return {
      projectKey: PROJECT_KEY,
      items: [
        {
          issueKey: issue.issueKey,
          projectKey: PROJECT_KEY,
          summary: issue.summary,
          status: issue.status,
          imageCount: issue.attachments.length,
          gate: issue.record.gate,
          freezeZoneCount: issue.record.freezeZones.length,
          pinCount: issue.record.pins.length,
          auditChain: await verifyAuditChain(issue.record.auditLog)
        }
      ]
    };
  },

  async getAttachmentData(payload) {
    const db = await dbPromise;
    const attachmentId = String(payload.attachmentId ?? '');
    const att = db.issue.attachments.find((a) => a.id === attachmentId);
    if (!att) throw new Error(`Attachment ${attachmentId} does not exist.`);
    if (db.uploadedData[att.id]) {
      return { attachmentId, mimeType: att.mimeType, dataUri: db.uploadedData[att.id] };
    }
    const { DEMO_BANNERS } = await loadDemoAssets();
    const base64 = DEMO_BANNERS[att.filename];
    if (!base64) throw new Error(`No bundled banner for ${att.filename}.`);
    return { attachmentId, mimeType: 'image/png', dataUri: `data:image/png;base64,${base64}` };
  },

  async saveProofMutations(payload) {
    const issue = await requireIssue(payload);
    const record = structuredClone(issue.record);
    const latest = latestAttachmentId(issue);
    record.activeAttachmentId = latest;

    if (payload.baselineAttachmentId !== undefined) {
      const requestedBase = payload.baselineAttachmentId ? String(payload.baselineAttachmentId) : null;
      if (requestedBase && requestedBase === latest) {
        if (record.freezeZones.some((z) => z.violated)) {
          throw new Error('Cannot set baseline to the active proof while a Lock Box is violated. Resolve or reset Lock Boxes first.');
        }
        if (issue.attachments.length > 1 && record.freezeZones.length > 0 && payload.confirmBaselineReset !== true) {
          throw new Error('Cannot set baseline to the newest proof while Lock Boxes exist. Pass confirmBaselineReset: true to reset Lock Boxes.');
        }
      }
      if (!requestedBase || issue.attachments.some((a) => a.id === requestedBase)) {
        record.baselineAttachmentId = requestedBase;
      }
    }

    if (Array.isArray(payload.freezeZones)) {
      const existingZoneIds = new Set(record.freezeZones.map((z) => z.id));
      const zones: FreezeZone[] = [];
      for (const raw of payload.freezeZones as FreezeZone[]) {
        assertFreezeZoneInBounds(raw);
        const isNew = !existingZoneIds.has(raw.id) && raw.owner === 'Reviewer';
        zones.push(isNew ? { ...raw, owner: CURRENT_USER_NAME } : raw);
      }
      record.freezeZones = zones;
      const zonesEvaluated = zones.every((z) => typeof z.violated === 'boolean' && Number.isFinite(z.driftPct));
      if (zonesEvaluated) {
        const evaluatedMatch = Boolean(latest) && String(payload.evaluatedAttachmentId ?? '') === String(latest);
        const validComparison = issue.attachments.length <= 1 || String(record.baselineAttachmentId ?? '') !== String(latest ?? '');
        const allEvaluatedForLatest = zones.every((z) => Boolean(z.evaluatedAttachmentId) && String(z.evaluatedAttachmentId) === String(latest));
        if (evaluatedMatch && validComparison && allEvaluatedForLatest) {
          record.pendingVerification = false;
        }
      }
    }

    if (Array.isArray(payload.pins)) {
      const existingPinIds = new Set(record.pins.map((p) => p.id));
      const pins: ProofPin[] = [];
      for (const raw of payload.pins as ProofPin[]) {
        const isNew = !existingPinIds.has(raw.id) && (!raw.author || raw.author === 'Reviewer');
        pins.push(isNew ? { ...raw, author: CURRENT_USER_NAME } : raw);
      }
      record.pins = pins;
    }

    const auditEntry = payload.auditEntry as { actor?: string; action?: string; detail?: string } | undefined;
    if (auditEntry) {
      const rawActor = typeof auditEntry.actor === 'string' ? auditEntry.actor.trim() : '';
      const actor = !rawActor || rawActor === 'Reviewer' || rawActor === 'ProofLock Studio' ? CURRENT_USER_NAME : rawActor;
      record.auditLog = await appendHashedAuditEntry(record.auditLog, {
        actor,
        action: auditEntry.action || 'UPDATE',
        detail: auditEntry.detail || ''
      });
    }
    if (payload.clearApproval) {
      record.approvedAt = null;
      record.approvedBy = null;
      record.approvedSha256 = null;
    }
    return { ok: true, record: structuredClone(await saveRecord(issue, record)) };
  },

  async saveCopyLayers(payload) {
    const issue = await requireIssue(payload);
    const attachmentId = String(payload.attachmentId ?? '').trim();
    if (!attachmentId) throw new Error('attachmentId is required');
    // Mirror of normalizeCopyBlocks in src/proofHelpers.js.
    const clampPct = (value: unknown): number => {
      const n = Number(value);
      if (value === null || value === '' || !Number.isFinite(n)) return 50;
      return Number(Math.max(0, Math.min(100, n)).toFixed(1));
    };
    const rawBlocks = (Array.isArray(payload.blocks) ? payload.blocks : []) as (CopyBlock & { fontSize?: number })[];
    const blocks: (CopyBlock & { fontSize?: number })[] = [];
    for (const b of rawBlocks.slice(0, 300)) {
      if (!b || typeof b.text !== 'string' || !b.text.trim()) continue;
      const block: CopyBlock & { fontSize?: number } = { text: b.text.trim().slice(0, 1000), xPct: clampPct(b.xPct), yPct: clampPct(b.yPct) };
      if (typeof b.fontSize === 'number' && Number.isFinite(b.fontSize) && b.fontSize > 0) {
        block.fontSize = Number(b.fontSize.toFixed(2));
      }
      blocks.push(block);
    }
    const record = structuredClone(issue.record);
    const existing = record.copyLayers[attachmentId];
    if (!payload.force && existing && existing.blocks.length > 0) {
      return { ok: true, skipped: true, record };
    }
    record.copyLayers[attachmentId] = { blocks };
    return { ok: true, skipped: false, record: structuredClone(await saveRecord(issue, record)) };
  },

  async runBrandAudit(payload) {
    const issue = await requireIssue(payload);
    const result = await runBrandAuditOn(issue);
    return { ok: true, result, record: structuredClone(issue.record) };
  },

  async verifyAuditLedger(payload) {
    const issue = await requireIssue(payload);
    return { ok: true, ...(await verifyAuditChain(issue.record.auditLog)) };
  },

  async runTamperDrill(payload) {
    const issue = await requireIssue(payload);
    const record = structuredClone(issue.record);
    if (record.tamperDrill) throw new Error(`A tamper drill is already active on ${issue.issueKey}. Clear it first.`);
    const before = await verifyAuditChain(record.auditLog);
    if (!before.valid) {
      throw new Error(`The audit chain on ${issue.issueKey} is already broken at entry ${before.brokenIndex}. A drill cannot run on a broken chain.`);
    }
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: CURRENT_USER_NAME,
      action: 'TAMPER_DRILL_STARTED',
      detail: 'Tamper drill started: one historical audit entry will be edited without re-hashing.'
    });
    // Index 0 is the drill marker, so index 1 is the newest historical entry.
    const tamperedIndex = 1;
    const target = record.auditLog[tamperedIndex];
    const targetHash = target?.entryHash;
    if (!target || !targetHash) throw new Error(`The newest historical audit entry on ${issue.issueKey} has no SHA-256 hash.`);
    record.tamperDrill = {
      entryHash: targetHash,
      originalDetail: target.detail,
      startedAt: record.auditLog[0].at,
      startedBy: CURRENT_USER_NAME
    };
    record.auditLog[tamperedIndex] = { ...target, detail: `${target.detail}${TAMPER_DRILL_MARK}` };
    record.tamperFrozen = true;

    const verdict = await verifyAuditChainDetailed(record.auditLog);
    const saved = await saveRecord(issue, record);
    emitTourStep(3);
    emitPlaygroundEvent({ type: 'tamper', verdict });
    return {
      ok: true,
      issueKey: issue.issueKey,
      tamperedIndex,
      tamperedEntryHash: targetHash,
      detected: !verdict.valid && verdict.brokenIndex === tamperedIndex,
      tamperFrozen: true,
      auditChain: { valid: verdict.valid, count: verdict.count, brokenIndex: verdict.brokenIndex },
      record: structuredClone(saved)
    };
  },

  async clearTamperDrill(payload) {
    const issue = await requireIssue(payload);
    const record = structuredClone(issue.record);
    const drill = record.tamperDrill;
    if (!drill) throw new Error(`No tamper drill is active on ${issue.issueKey}.`);
    let restored = false;
    record.auditLog = record.auditLog.map((entry) => {
      if (entry.entryHash !== drill.entryHash) return entry;
      restored = true;
      return { ...entry, detail: drill.originalDetail };
    });
    const chain = await verifyAuditChain(record.auditLog);
    record.tamperDrill = null;
    record.tamperFrozen = !chain.valid;
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: CURRENT_USER_NAME,
      action: 'TAMPER_DRILL_CLEARED',
      detail: record.tamperFrozen
        ? `Tamper drill cleared, but the audit chain is still broken at entry ${chain.brokenIndex}. Publish Gate stays frozen.`
        : 'Tamper drill cleared: forged entry restored and SHA-256 chain verified. Publish Gate unfrozen.'
    });
    const saved = await saveRecord(issue, record);
    const verdict = await verifyAuditChainDetailed(saved.auditLog);
    emitPlaygroundEvent({ type: 'restore', verdict });
    return {
      ok: !saved.tamperFrozen,
      issueKey: issue.issueKey,
      restored,
      tamperFrozen: saved.tamperFrozen,
      auditChain: { valid: verdict.valid, count: verdict.count, brokenIndex: verdict.brokenIndex },
      record: structuredClone(saved)
    };
  },

  async getSodPolicy() {
    const db = await dbPromise;
    return { projectKey: PROJECT_KEY, strict: db.strictSod };
  },

  async saveSodPolicy(payload) {
    const db = await dbPromise;
    db.strictSod = Boolean(payload.strict);
    return { ok: true, projectKey: PROJECT_KEY, strict: db.strictSod, strictSod: db.strictSod };
  },

  async addPinReply(payload) {
    const issue = await requireIssue(payload);
    const pinId = String(payload.pinId ?? '');
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!pinId) throw new Error('pinId is required');
    if (!text) throw new Error('Reply text is required');
    const record = structuredClone(issue.record);
    const pin = record.pins.find((p) => p.id === pinId);
    if (!pin) throw new Error(`Pin ${pinId} not found`);
    const rawAuthor = typeof payload.author === 'string' ? payload.author.trim() : '';
    const reply = {
      id: `reply-${crypto.randomUUID()}`,
      author: !rawAuthor || rawAuthor === 'Reviewer' ? CURRENT_USER_NAME : rawAuthor,
      text,
      createdAt: new Date().toISOString()
    };
    pin.replies = [...(pin.replies || []), reply];
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      at: reply.createdAt,
      actor: reply.author,
      action: 'PIN_REPLY',
      detail: `Replied on pin ${pinId}: "${reply.text.slice(0, 80)}"`
    });
    return { ok: true, reply, record: structuredClone(await saveRecord(issue, record)) };
  },

  async createLinkedJiraTask(payload) {
    const db = await dbPromise;
    const issue = await requireIssue(payload);
    const record = structuredClone(issue.record);
    const pinId = payload.pinId ? String(payload.pinId) : null;
    const zoneId = payload.freezeZoneId ? String(payload.freezeZoneId) : null;
    const pin = pinId ? record.pins.find((p) => p.id === pinId) : undefined;
    const zone = zoneId ? record.freezeZones.find((z) => z.id === zoneId) : undefined;

    let defaultSummary = `[PROOFLOCK] Creative Fix for ${issue.issueKey}`;
    if (pin) defaultSummary = `[PROOFLOCK] Fix: ${pin.title || pin.text.slice(0, 60) || 'Proof feedback'} (${issue.issueKey})`;
    else if (zone) defaultSummary = `[PROOFLOCK] Restore Lock Box: ${zone.label} (${issue.issueKey})`;
    const summary = typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : defaultSummary;

    const key = `${PROJECT_KEY}-${db.nextIssueNumber}`;
    db.nextIssueNumber += 1;
    db.linkedIssues[key] = { key, summary, status: 'To Do', statusCategory: 'new' };
    if (pin) pin.linkedIssueKey = key;
    if (zone) zone.linkedIssueKey = key;
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: 'ProofLock Studio',
      action: 'LINKED_TASK_CREATED',
      detail: `Created linked Jira task ${key}: "${summary}"`
    });
    return {
      ok: true,
      linkedIssueKey: key,
      linkedIssueStatus: 'To Do',
      record: structuredClone(await saveRecord(issue, record))
    };
  },

  async getIssueTransitions(payload) {
    const issue = await requireIssue(payload);
    return { transitions: structuredClone(WORKFLOW[issue.status] || []) };
  },

  /** Runs the same checks as validatePublishGate (the jira:workflowValidator) before a gated move. */
  async runIssueTransition(payload) {
    const issue = await requireIssue(payload);
    const matched = (WORKFLOW[issue.status] || []).find((t) => t.id === String(payload.transitionId ?? ''));
    if (!matched) {
      return { ok: false, blocked: true, error: `Transition ${String(payload.transitionId)} is not available for ${issue.issueKey}.` };
    }
    const gated = /approve|publish|done|complete/i.test(`${matched.name} ${matched.toName}`);
    if (gated) {
      const record = issue.record;
      const latest = latestAttachmentId(issue);
      if (latest && String(record.activeAttachmentId ?? '') !== latest) {
        return { ok: false, blocked: true, error: 'PROOFLOCK Blocked: a newer proof attachment has not been verified yet.' };
      }
      const chain = await verifyAuditChain(record.auditLog);
      if (!chain.valid) {
        return { ok: false, blocked: true, error: 'PROOFLOCK Blocked: audit chain tamper detected.' };
      }
      const gate = await computeGate(record);
      if (!gate.allowed) {
        return { ok: false, blocked: true, error: `PROOFLOCK Blocked: ${gate.summary}` };
      }
    }
    issue.status = matched.toName;
    return { ok: true, newStatus: matched.toName };
  },

  async seedGoldenDemo() {
    dbPromise = buildSeededDb();
    const db = await dbPromise;
    emitPlaygroundEvent({ type: 'reset' });
    return { ok: true, ...(await buildProofState(db.issue)) };
  },

  async uploadFixedV3(payload) {
    const issue = await requireIssue(payload);
    const { DEMO_COPY_LAYERS } = await loadDemoAssets();
    if (!issue.attachments.some((a) => a.filename === 'novacard_banner_v3_fixed.png')) {
      issue.attachments.push(demoAttachment('att-v3', 'novacard_banner_v3_fixed.png', issue.attachments.length + 1));
    }
    const record = structuredClone(issue.record);
    record.copyLayers['att-v3'] = structuredClone(DEMO_COPY_LAYERS['novacard_banner_v3_fixed.png']);
    record.activeAttachmentId = 'att-v3';
    // The agency uploads the fix (see the audit actor below), so the judge can still approve under strict SoD.
    record.uploadedByAccountId = AGENCY_ACCOUNT_ID;
    record.pendingVerification = false;
    record.pins = record.pins.map((p) => (p.authorType === 'rovo' ? { ...p, resolved: true } : p));
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: 'Agency Upload',
      action: 'UPLOADED_V3',
      detail: 'Uploaded novacard_banner_v3_fixed.png with restored FDIC disclaimer & compliant copy.'
    });
    await saveRecord(issue, record);
    return { ok: true, ...(await buildProofState(issue)) };
  },

  async stageUploadChunk(payload) {
    const db = await dbPromise;
    const uploadId = String(payload.uploadId ?? '');
    const chunkIndex = Number(payload.chunkIndex);
    if (!uploadId || !Number.isInteger(chunkIndex) || typeof payload.data !== 'string') {
      throw new Error('uploadId, chunkIndex and data are required.');
    }
    const chunks = db.uploadChunks[uploadId] || [];
    chunks[chunkIndex] = payload.data;
    db.uploadChunks[uploadId] = chunks;
    return { ok: true };
  },

  async uploadProofFile(payload) {
    const db = await dbPromise;
    const issue = await requireIssue(payload);
    const dataUri = await readStagedPayload(db, payload, 'base64Data');
    const mimeType = String(payload.mimeType || 'image/png');
    if (!/^image\/(png|jpeg|webp|gif)$|^application\/pdf$/.test(mimeType)) {
      throw new Error(`Unsupported proof type ${mimeType}. Upload a PNG, JPEG, WebP, GIF or PDF.`);
    }
    const filename = String(payload.filename || 'proof.png').slice(0, 120);
    const id = `att-up-${issue.attachments.length + 1}`;
    const kind = mimeType === 'application/pdf' ? 'pdf' : 'image';
    issue.attachments.push({ id, filename, mimeType, kind, versionNumber: issue.attachments.length + 1 });
    db.uploadedData[id] = dataUri.startsWith('data:') ? dataUri : `data:${mimeType};base64,${dataUri}`;

    const record = structuredClone(issue.record);
    if (!record.baselineAttachmentId) record.baselineAttachmentId = id;
    record.activeAttachmentId = id;
    record.uploadedByAccountId = CURRENT_ACCOUNT_ID;
    record.pendingVerification = Boolean(record.baselineAttachmentId !== id && record.freezeZones.length > 0);
    record.approvedAt = null;
    record.approvedBy = null;
    record.approvedSha256 = null;
    const sizeKb = Math.max(1, Math.round((dataUri.length * 0.75) / 1024));
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: CURRENT_USER_NAME,
      action: 'PROOF_UPLOADED',
      detail: `Uploaded ${filename} (${sizeKb} KB) as new proof version.`
    });
    return { ok: true, attachment: { id, filename, mimeType }, record: structuredClone(await saveRecord(issue, record)) };
  },

  async attachCertificate(payload) {
    const db = await dbPromise;
    const issue = await requireIssue(payload);
    const dataUri = await readStagedPayload(db, payload, 'dataUri');
    if (!/^data:image\/png;base64,/i.test(dataUri)) throw new Error('Certificate payload is not a valid PNG image.');
    const sha256 = typeof payload.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(payload.sha256) ? payload.sha256.toLowerCase() : null;
    const record = structuredClone(issue.record);
    if (!record.gate.allowed) {
      throw new Error(`Cannot attach certificate while Publish Gate is blocked: ${record.gate.summary || 'Gate blocked.'}`);
    }
    assertSeparationOfDuties(db, record, CURRENT_ACCOUNT_ID);
    const filename = `PROOFLOCK_CERTIFICATE_${issue.issueKey}_${Date.now()}.png`;
    record.approvedAt = new Date().toISOString();
    record.approvedBy = CURRENT_USER_NAME;
    record.approvedSha256 = sha256;
    record.certificateSha256 = sha256;
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      at: record.approvedAt,
      actor: CURRENT_USER_NAME,
      action: 'CERTIFICATE_EXPORTED',
      detail: `Attached immutable proof certificate ${filename} to ${issue.issueKey} by ${CURRENT_USER_NAME}${sha256 ? ` (SHA-256: ${sha256})` : ''}.`
    });
    return {
      ok: true,
      attachment: { id: `cert-${Date.now()}`, filename },
      record: structuredClone(await saveRecord(issue, record))
    };
  },

  async getIngestConfig() {
    return {
      ok: false,
      url: '',
      token: '',
      error: 'The web playground has no live Forge web trigger. Install PROOFLOCK on Jira Cloud to connect design tools.'
    };
  },

  async seedConfluenceBrandGuide() {
    const guide = parseBrandGuide();
    return { ok: true, alreadyExists: true, page: guide.pages[0], source: guide.source };
  },

  async getComplianceRadar() {
    return buildComplianceRadar(await dbPromise);
  },

  async getGuidelineImpact(payload) {
    await requireIssue(payload);
    return buildGuidelineImpact(await dbPromise);
  },

  async listLockBoxTemplates() {
    const db = await dbPromise;
    return { ok: true, templates: db.lockBoxTemplates.map(toTemplateSummary) };
  },

  /** Reads the Lock Boxes from the stored record, never from the payload. */
  async saveLockBoxTemplate(payload) {
    const db = await dbPromise;
    const issue = await requireIssue(payload);
    const name = typeof payload.name === 'string' ? payload.name.trim().slice(0, 80) : '';
    if (!name) throw new Error('A template name is required.');
    if (issue.record.freezeZones.length === 0) {
      throw new Error(`${issue.issueKey} has no Lock Boxes to save as a template.`);
    }
    const zones: TemplateZone[] = [];
    for (const z of issue.record.freezeZones) {
      zones.push({ label: z.label, owner: z.owner, xPct: z.xPct, yPct: z.yPct, wPct: z.wPct, hPct: z.hPct, tolerancePct: z.tolerancePct });
    }
    const template: StoredLockBoxTemplate = {
      id: `tpl-${crypto.randomUUID()}`,
      name,
      zones,
      createdBy: CURRENT_USER_NAME,
      createdAt: new Date().toISOString()
    };
    db.lockBoxTemplates.push(template);
    return { ok: true, template: toTemplateSummary(template) };
  },

  /** Adds the template's Lock Boxes on page 1. A label that already exists on the proof is skipped. */
  async applyLockBoxTemplate(payload) {
    const db = await dbPromise;
    const issue = await requireIssue(payload);
    const templateId = String(payload.templateId ?? '');
    const template = db.lockBoxTemplates.find((t) => t.id === templateId);
    if (!template) throw new Error(`Lock Box template ${templateId || '(none)'} does not exist.`);
    const record = structuredClone(issue.record);
    const baselineId = record.baselineAttachmentId;
    if (!baselineId) throw new Error('Upload a baseline proof before you apply a Lock Box template.');

    const existingLabels = new Set(record.freezeZones.map((z) => z.label));
    let added = 0;
    for (const templateZone of template.zones) {
      if (existingLabels.has(templateZone.label)) continue;
      const zone: FreezeZone = {
        ...templateZone,
        id: `fz-tpl-${crypto.randomUUID()}`,
        driftPct: 0,
        violated: false,
        baselineAttachmentId: baselineId,
        page: 1
      };
      assertFreezeZoneInBounds(zone);
      record.freezeZones.push(zone);
      added += 1;
    }
    // New Lock Boxes are unverified until the canvas diffs them against the latest version.
    if (added > 0 && issue.attachments.length > 1) record.pendingVerification = true;
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: CURRENT_USER_NAME,
      action: 'LOCK_BOX_TEMPLATE_APPLIED',
      detail: `Applied Lock Box template "${template.name}": ${added} new Lock Box(es).`
    });
    return { ok: true, added, record: structuredClone(await saveRecord(issue, record)) };
  }
};

function mcpStoreFor(db: PlaygroundDb): McpStore {
  return {
    callerAccountId: CURRENT_ACCOUNT_ID,
    async loadRecord(issueKey) {
      return issueKey === db.issue.issueKey ? structuredClone(db.issue.record) : null;
    },
    async saveRecord(issueKey, record) {
      if (issueKey !== db.issue.issueKey) throw new Error(`Issue ${issueKey} does not exist in the playground.`);
      return structuredClone(await saveRecord(db.issue, record));
    },
    async runBrandAudit(issueKey) {
      if (issueKey !== db.issue.issueKey) throw new Error(`Issue ${issueKey} does not exist in the playground.`);
      return runBrandAuditOn(db.issue);
    },
    assertSeparationOfDuties(record, approverAccountId) {
      assertSeparationOfDuties(db, record, approverAccountId);
    },
    async listOpenProofs(projectKey) {
      return listOpenProofsIn(db, projectKey);
    },
    async getGuidelineImpact(issueKey) {
      if (issueKey !== db.issue.issueKey) throw new Error(`Issue ${issueKey} does not exist in the playground.`);
      return buildGuidelineImpact(db);
    }
  };
}

/** Drop-in for invoke() from '@forge/bridge'. Payloads and results are deep-copied like the real bridge. */
export function invoke<T = unknown>(functionKey: string, payload?: Record<string, unknown>): Promise<T> {
  // Object.hasOwn so keys like "constructor" or "__proto__" never resolve to inherited properties.
  const resolver = Object.hasOwn(RESOLVERS, functionKey) ? RESOLVERS[functionKey] : undefined;
  if (!resolver) {
    return Promise.reject(new Error(`Resolver "${functionKey}" is not available in the web playground.`));
  }
  const input = structuredClone(payload ?? {});
  return runSerialized(async () => structuredClone(await resolver(input)) as T);
}

/** Sends one JSON-RPC 2.0 request to the in-browser prooflock-mcp server. */
export function playgroundMcpCall(request: JsonRpcRequest): Promise<JsonRpcResponse> {
  const input = structuredClone(request);
  return runSerialized(async () => {
    const db = await dbPromise;
    const response = await handleMcpJsonRpc(input, mcpStoreFor(db));
    emitTourStep(4);
    emitPlaygroundEvent({ type: 'mcp' });
    return response;
  });
}

/** Rebuilds the seeded MKT-101 store from scratch. */
export function playgroundResetDemo(): Promise<void> {
  return runSerialized(async () => {
    dbPromise = buildSeededDb();
    await dbPromise;
    emitPlaygroundEvent({ type: 'reset' });
  });
}

export const view = {
  async getContext() {
    // Open the playground with ?view=radar to see the Compliance Radar dashboard gadget.
    const showRadar = new URLSearchParams(window.location.search).get('view') === 'radar';
    return {
      accountId: CURRENT_ACCOUNT_ID,
      moduleKey: showRadar ? 'prooflock-compliance-radar' : 'prooflock-light-table',
      extension: { type: 'jira:issuePanel', issue: { key: PLAYGROUND_ISSUE_KEY }, project: { key: PROJECT_KEY } },
      theme: { colorMode: document.documentElement.dataset.prooflockTheme === 'light' ? 'light' : 'dark' }
    };
  },
  theme: {
    async enable() {
      return undefined;
    }
  }
};
