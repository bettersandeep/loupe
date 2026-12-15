export interface ProofAttachment {
  id: string;
  filename: string;
  mimeType: string;
  kind?: 'pdf' | 'image';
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
}

export interface JiraTransition {
  id: string;
  name: string;
  toName: string;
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
  evaluatedAttachmentId?: string | null;
  linkedIssueKey?: string | null;
  page?: number;
  /** Pixel shift (within +/- 2px) that gave the lowest drift in the last local diff. */
  bestShift?: { dx: number; dy: number };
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
  /** Brand rule that produced a Rovo pin. */
  ruleId?: string;
  /** Explicit finding source from the backend, when sent. */
  auditSource?: 'deterministic' | 'semantic';
}

export interface GateState {
  allowed: boolean;
  violationCount: number;
  blockerPinCount: number;
  pendingVerification: boolean;
  summary: string;
}

export interface AuditEntry {
  actor: string;
  action: string;
  detail: string;
  timestamp?: string;
  entryHash?: string;
  prevHash?: string;
}

export interface AuditChainStatus {
  valid: boolean;
  count: number;
  brokenIndex: number | null;
}

export interface ProofRecord {
  issueKey: string;
  baselineAttachmentId: string | null;
  activeAttachmentId: string | null;
  freezeZones: FreezeZone[];
  pins: ProofPin[];
  copyLayers?: Record<string, CopyLayer>;
  auditLog: AuditEntry[];
  pendingVerification: boolean;
  gate: GateState;
  strictSod?: boolean;
  certificateSha256?: string | null;
  /** SHA-256 of the exported certificate, written by attachCertificate. */
  approvedSha256?: string | null;
  /** true while a tamper drill has broken the audit chain and frozen the Publish Gate */
  tamperFrozen?: boolean;
  /** Backup of the entry a tamper drill edited. Only present while a drill can be restored. */
  tamperDrill?: { entryHash: string; originalDetail: string; startedAt?: string; startedBy: string } | null;
}

export interface ProofStateResponse {
  issueKey: string;
  status: string;
  attachments: ProofAttachment[];
  record: ProofRecord;
  latestAttachmentId?: string | null;
  currentUserName?: string;
  linkedIssues?: Record<string, LinkedIssueInfo>;
  auditChain?: AuditChainStatus;
  tamperFrozen?: boolean;
  strictSod?: boolean;
  selfApprovalWarning?: boolean;
  error?: string;
}

export interface ProjectProofItem {
  issueKey: string;
  summary: string;
  status?: string;
  imageCount?: number;
  freezeZoneCount?: number;
  pinCount?: number;
  certificateSha256?: string | null;
  auditChain?: AuditChainStatus | null;
  gate?: {
    allowed?: boolean;
    summary?: string;
  } | null;
}

export interface IngestConfigResponse {
  ok: boolean;
  url: string;
  token: string;
  error?: string;
}

export interface SeedConfluenceResponse {
  ok: boolean;
  alreadyExists?: boolean;
  page?: {
    id: string;
    title: string;
  };
  /** true when Confluence is unavailable and the built-in rules stay in effect */
  fallback?: boolean;
  error?: string;
}
