import type { ReactNode } from 'react';
import { Button, Loader } from '@mantine/core';
import { Lock, Sparkles, TriangleAlert, Upload } from 'lucide-react';
import type { ProofStateResponse } from './types';
import { BrandMark, GateBadge, ICON, LinkedIssueBadge } from './shared';

interface IssueContextSidebarProps {
  state: ProofStateResponse;
  busyMsg: string | null;
  confirmSeedOverwrite?: boolean;
  onSeedDemo: () => void;
  onRunBrandAudit: () => void;
  onUploadV3Fix: () => void;
  toastNode: ReactNode;
}

/** Compact always-visible sidebar rendered inside the jira:issueContext module. */
export default function IssueContextSidebar({
  state,
  busyMsg,
  confirmSeedOverwrite = false,
  onSeedDemo,
  onRunBrandAudit,
  onUploadV3Fix,
  toastNode
}: IssueContextSidebarProps) {
  const rec = state.record;
  const g = rec?.gate;
  const atts = state.attachments || [];
  const hasV2 = atts.some((a) => a.filename === 'novacard_banner_v2_agency.png');
  const hasV3 = atts.some((a) => a.filename === 'novacard_banner_v3_fixed.png');
  const openPins = (rec?.pins || []).filter((p) => !p.resolved).length;

  return (
    <div className="sidebar">
      <div className="sidebar-head">
        <BrandMark compact />
        {g && <GateBadge allowed={g.allowed}>{g.allowed ? 'Cleared' : 'Blocked'}</GateBadge>}
      </div>

      <div className={`card ${g && !g.allowed ? 'is-danger' : ''}`}>
        <div className="card-title">{g?.summary || 'No proofs on this work item yet.'}</div>
        <div className="meta">
          {atts.length} proof{atts.length === 1 ? '' : 's'} · {rec?.freezeZones?.length || 0}{' '}
          {(rec?.freezeZones?.length || 0) === 1 ? 'Lock Box' : 'Lock Boxes'} · {openPins} open pin
          {openPins === 1 ? '' : 's'}
        </div>
      </div>

      {(rec?.freezeZones || []).length > 0 && (
        <div className="sidebar-list">
          {(rec?.freezeZones || []).map((z) => (
            <div key={z.id} className="sidebar-row">
              <span className={`zone-icon ${z.violated ? 'danger' : 'ok'}`}>
                {z.violated ? <TriangleAlert size={13} strokeWidth={2} /> : <Lock size={13} strokeWidth={2} />}
              </span>
              <span className="sidebar-row-label">{z.label}</span>
              <span className={`drift ${z.violated ? 'danger' : ''}`}>{Number(z.driftPct ?? 0).toFixed(1)}%</span>
              {z.linkedIssueKey && (
                <div className="sidebar-row-link">
                  <LinkedIssueBadge linkedKey={z.linkedIssueKey} linkedIssues={state.linkedIssues} />
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="sidebar-actions">
        {atts.length === 0 ? (
          <Button
            fullWidth
            size="xs"
            color={confirmSeedOverwrite ? 'red' : undefined}
            variant={confirmSeedOverwrite ? 'light' : 'filled'}
            onClick={onSeedDemo}
            loading={Boolean(busyMsg)}
          >
            {confirmSeedOverwrite ? 'Confirm overwrite & seed' : 'Seed golden demo'}
          </Button>
        ) : (
          <>
            <Button
              size="xs"
              variant="light"
              color="violet"
              leftSection={<Sparkles {...ICON} />}
              onClick={onRunBrandAudit}
              disabled={Boolean(busyMsg)}
              style={{ flex: 1 }}
            >
              {busyMsg === 'Checking brand rules...' ? 'Checking brand rules...' : 'Brand audit'}
            </Button>
            {hasV2 && !hasV3 && (
              <Button
                size="xs"
                variant="default"
                leftSection={<Upload {...ICON} />}
                onClick={onUploadV3Fix}
                disabled={Boolean(busyMsg)}
                style={{ flex: 1 }}
              >
                Upload v3 fix
              </Button>
            )}
          </>
        )}
      </div>
      {busyMsg && (
        <div className="meta busy-line">
          <Loader size={12} /> {busyMsg}
        </div>
      )}

      <p className="meta sidebar-help">
        Open the full canvas from <strong>Apps</strong> next to the issue title &rarr; <strong>Loupe Light-Table</strong>,
        or from <strong>Apps &rarr; Loupe Studio</strong> in the sidebar.
      </p>
      {toastNode}
    </div>
  );
}
