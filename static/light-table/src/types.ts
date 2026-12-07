export interface ProofAttachment {
  id: string;
  filename: string;
  mimeType: string;
  kind?: 'pdf' | 'image';
  size: number;
  created: string;
  author: string;
  versionNumber: number;
}

export interface CopyBlock {
  text: string;
  xPct: number;
  yPct: number;
}

export interface CopyLayer {
  blocks: CopyBlock[];
}

export interface PinReply {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface LinkedIssueInfo {
  key: string;
  summary: string;
  status: string;
  statusCategory?: string;
  assignee?: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  toName: string;
  toCategory: string;
}

export interface FreezeZone {
  id: string;
  label: string;
  owner: string;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  tolerancePct: number;
  driftPct: number;
  violated: boolean;
  baselineAttachmentId: string;
  linkedIssueKey?: string | null;
}

export interface ProofPin {
  id: string;
  attachmentId: string | null;
  xPct: number;
  yPct: number;
  severity: 'info' | 'change' | 'blocker';
  author: string;
  authorType: 'human' | 'rovo';
  title: string;
  text: string;
  resolved: boolean;
  createdAt: string;
  replies?: PinReply[];
  linkedIssueKey?: string | null;
}

export interface GateState {
  allowed: boolean;
  violationCount: number;
  blockerPinCount: number;
  pendingVerification: boolean;
  summary: string;
}

export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  detail: string;
}

export interface ProofRecord {
  issueKey: string;
  baselineAttachmentId: string | null;
  activeAttachmentId: string | null;
  freezeZones: FreezeZone[];
  pins: ProofPin[];
  copyLayers?: Record<string, CopyLayer>;
  auditLog: AuditEntry[];
  approvedAt: string | null;
  approvedBy: string | null;
  pendingVerification: boolean;
  gate: GateState;
}

export interface ProofStateResponse {
  issueKey: string;
  projectKey: string;
  summary: string;
  status: string;
  attachments: ProofAttachment[];
  record: ProofRecord;
  linkedIssues?: Record<string, LinkedIssueInfo>;
  error?: string;
}

export interface IngestConfigResponse {
  ok: boolean;
  issueKey: string;
  url: string;
  token: string;
  error?: string;
}

export interface SeedConfluenceResponse {
  ok: boolean;
  created?: boolean;
  alreadyExists?: boolean;
  page?: {
    id: string;
    title: string;
  };
  source?: string;
  /** true when Confluence is unavailable and the built-in rules stay in effect */
  fallback?: boolean;
  error?: string;
}

/** Chat providers supported by live webhook alerts. */
export type WebhookProvider = 'slack' | 'teams' | 'gchat';

/** Display-safe webhook settings returned by getWebhookConfig / saveWebhookConfig. */
export interface WebhookConfigResponse {
  ok?: boolean;
  projectKey?: string;
  configured: boolean;
  enabled: boolean;
  provider: WebhookProvider | null;
  maskedUrl: string | null;
  error?: string;
}

/** Result of sendTestWebhook. */
export interface WebhookTestResponse {
  ok: boolean;
  status: number;
  provider: WebhookProvider | null;
  error?: string;
}
