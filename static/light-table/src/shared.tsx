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

export const SEVERITY_LABEL: Record<PinSeverity, string> = {
  info: 'Info',
  change: 'Change',
  blocker: 'Blocker'
};

export function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

export function getStatusTone(status?: string, statusCategory?: string): 'done' | 'progress' | 'todo' {
  const cat = (statusCategory || '').toLowerCase();
  const s = (status || '').toLowerCase();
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

/** Bespoke ProofLock mark: two interlocking crop-frame clamps locking a center registration pixel. */
export function BrandMark({ compact = false }: { compact?: boolean }) {
  const px = compact ? 18 : 20;
  return (
    <span className="brand">
      <span className="brand-mark" aria-hidden>
        <svg width={px} height={px} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M3 13V4.5A1.5 1.5 0 0 1 4.5 3H15v3.5H6.5V13H3Z" fill="currentColor" />
          <path d="M21 11v8.5a1.5 1.5 0 0 1-1.5 1.5H9v-3.5h8.5V11H21Z" fill="currentColor" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="0.75" className="brand-mark-seal" />
        </svg>
      </span>
      <span className="brand-name">ProofLock</span>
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
