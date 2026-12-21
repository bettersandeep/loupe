import type { ReactNode } from 'react';
import { CircleCheck, Info, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { LinkedIssueInfo } from './types';

export type ToolMode = 'pan' | 'pin' | 'lockbox';
export type CompareMode = 'split' | 'onion' | 'diff';
export type ToastTone = 'info' | 'success' | 'error';
export type PinSeverity = 'info' | 'change' | 'blocker';
export type BoxGeometry = { xPct: number; yPct: number; wPct: number; hPct: number };

/** A rendered certificate waiting in the preview modal for Attach or Download. */
export type CertificatePreview = {
  dataUri: string;
  issueKey: string;
  timestamp: string;
  verifiedCount: number;
  approverName: string;
  sha256: string;
};

/** Shared props for every lucide icon so stroke weight and size stay uniform. */
export const ICON = { size: 14, strokeWidth: 1.75 } as const;

/** Offline check that judges run outside Jira. File names match the downloads of the verification bundle. */
export const VERIFY_COMMAND = 'node scripts/verify-certificate.mjs proof-cert.json proof.png';

/** Saves a data URI as a file through a temporary <a download> link. */
export function downloadDataUri(filename: string, dataUri: string) {
  const link = document.createElement('a');
  link.href = dataUri;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** Saves a value as a pretty-printed JSON file. */
export function downloadJsonFile(filename: string, data: unknown) {
  const json = JSON.stringify(data, null, 2);
  downloadDataUri(filename, `data:application/json;charset=utf-8,${encodeURIComponent(json)}`);
}

/**
 * Copies text to the clipboard.
 * Forge Custom UI runs in a sandboxed iframe where `navigator.clipboard` can be blocked
 * by the host's permissions policy, so we fall back to the legacy textarea + execCommand trick.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    try {
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      ta.remove();
    }
  }
}

export const SEVERITY_LABEL: Record<PinSeverity, string> = {
  info: 'Info',
  change: 'Change',
  blocker: 'Blocker'
};

export type AuditSource = 'deterministic' | 'semantic';

export const AUDIT_SOURCE_LABEL: Record<AuditSource, string> = {
  deterministic: 'Deterministic Lock',
  semantic: 'Semantic Check'
};

/** Fields that tell an audit finding (or the Rovo pin made from it) where it came from. */
export type AuditFindingLike = { auditSource?: string; ruleId?: string; source?: string };

/**
 * Classifies an audit finding as a deterministic rule hit (regex, required term, font size)
 * or a semantic / paraphrase check. The backend can send `auditSource` explicitly.
 * Without it, a ruleId or source that names "semantic" or "paraphrase" means semantic.
 */
export function classifyAuditSource(finding: AuditFindingLike): AuditSource {
  if (finding.auditSource === 'semantic' || finding.auditSource === 'deterministic') {
    return finding.auditSource;
  }
  const hint = `${finding.ruleId || ''} ${finding.source || ''}`;
  return /semantic|paraphrase/i.test(hint) ? 'semantic' : 'deterministic';
}

/** "2 Deterministic Lock, 1 Semantic Check" for a list of audit findings. */
export function summarizeAuditSources(findings: AuditFindingLike[]): string {
  let deterministic = 0;
  let semantic = 0;
  for (const finding of findings) {
    if (classifyAuditSource(finding) === 'semantic') {
      semantic++;
    } else {
      deterministic++;
    }
  }
  const parts: string[] = [];
  if (deterministic > 0) parts.push(`${deterministic} ${AUDIT_SOURCE_LABEL.deterministic}`);
  if (semantic > 0) parts.push(`${semantic} ${AUDIT_SOURCE_LABEL.semantic}`);
  return parts.join(', ');
}

export function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

export function getStatusTone(
  status?: string,
  statusCategory?: string
): 'danger' | 'warning' | 'done' | 'progress' | 'todo' {
  const cat = (statusCategory || '').toLowerCase();
  const s = (status || '').toLowerCase();
  // Non-compliant, blocked, violated, or tampered statuses must render as danger/warning,
  // even if the label also mentions "approved" (e.g. "Approved (now non-compliant)").
  if (/non[- ]?compliant|blocked|violat|tamper|reject|fail|frozen/.test(s)) {
    return 'danger';
  }
  if (/re-?audit|pending|warn|degraded/.test(s)) {
    return 'warning';
  }
  if (cat === 'done' || /done|approved|published|closed|resolved|complete/.test(s)) {
    return 'done';
  }
  if (cat === 'indeterminate' || /progress|review|qa|active|working/.test(s)) {
    return 'progress';
  }
  return 'todo';
}

export function formatShortTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/** Jira-style status lozenge (gray = to do, blue = in progress, green = done). */
export function Lozenge({ status, category }: { status: string; category?: string }) {
  return <span className={`lozenge tone-${getStatusTone(status, category)}`}>{status}</span>;
}

/** Publish Gate badge. Green only when the gate is really clear; red only when it is blocked. */
export function GateBadge({ allowed, children }: { allowed: boolean; children: ReactNode }) {
  return (
    <span className={`gate-badge ${allowed ? 'ok' : 'blocked'}`}>
      {allowed ? <ShieldCheck size={13} strokeWidth={2} /> : <ShieldAlert size={13} strokeWidth={2} />}
      {children}
    </span>
  );
}

/** Honest notice that campaign data came from the Jira/Confluence REST fallback, not Teamwork Graph. */
export function TeamworkGraphDegradedBadge({ reason }: { reason?: string | null } = {}) {
  return (
    <span
      className="twg-badge"
      title={
        reason ||
        'Teamwork Graph did not answer, so Loupe read the campaign data from the Jira and Confluence REST APIs.'
      }
    >
      <Info size={11} strokeWidth={2} />
      Teamwork Graph degraded - using Jira/Confluence REST fallback
    </span>
  );
}

/** Linked Jira issue chip: monospace key + status lozenge, Jira-style. */
export function LinkedIssueBadge({
  linkedKey,
  linkedIssues
}: {
  linkedKey?: string | null;
  linkedIssues?: Record<string, LinkedIssueInfo>;
}) {
  if (!linkedKey) return null;
  const info = linkedIssues?.[linkedKey];
  const statusText = info?.status || 'To Do';
  return (
    <span
      className="linked-chip"
      title={info?.summary ? `${linkedKey}: ${info.summary} (${statusText})` : `${linkedKey} · ${statusText}`}
    >
      <span className="linked-key">{linkedKey}</span>
      <Lozenge status={statusText} category={info?.statusCategory} />
    </span>
  );
}

/**
 * Loupe mark: an optical loupe (lens ring + 45 degree handle at bottom right)
 * with a small corner crop mark inside the lens as the focus glint.
 * Same shapes as public/icon.svg (without the tile), drawn in currentColor so it follows the theme.
 */
export function BrandMark({ compact = false }: { compact?: boolean }) {
  const px = compact ? 18 : 20;
  return (
    <span className="brand">
      <span className="brand-mark" aria-hidden>
        <svg width={px} height={px} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="10" cy="10" r="6.5" stroke="currentColor" strokeWidth="2.25" />
          <path d="M15 15L20.5 20.5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
          <path
            d="M7.25 10.25V7.25H10.25"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      <span className="brand-name">Loupe</span>
    </span>
  );
}

/** Centered empty / loading state used by several views. */
export function EmptyState({
  icon,
  title,
  children,
  action
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">{icon}</span>
      <h2 className="empty-title">{title}</h2>
      {children && <p className="empty-body">{children}</p>}
      {action}
    </div>
  );
}

export function Toast({ msg, tone }: { msg: string; tone: ToastTone }) {
  const icon =
    tone === 'success' ? (
      <CircleCheck {...ICON} />
    ) : tone === 'error' ? (
      <TriangleAlert {...ICON} />
    ) : (
      <Info {...ICON} />
    );
  return (
    <div className={`toast ${tone}`} role="status">
      {icon}
      <span>{msg}</span>
    </div>
  );
}
