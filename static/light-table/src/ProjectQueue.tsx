import type { ReactNode } from 'react';
import { Button, Loader } from '@mantine/core';
import { ChevronRight, Image as ImageIcon, Layers, Plus } from 'lucide-react';
import type { ProjectProofItem } from './types';
import { BrandMark, EmptyState, GateBadge, ICON, Lozenge } from './shared';

interface ProjectQueueProps {
  shellClass: string;
  resolvedProjectKey: string | null;
  loading: boolean;
  busyMsg: string | null;
  projectItems: ProjectProofItem[];
  onSeedDemo: () => void;
  onSeedSuite?: () => void;
  onOpenIssue: (issueKey: string) => void;
  toastNode: ReactNode;
}

/** Global / Project page campaign queue shown when opened outside a single work item. */
export default function ProjectQueue({
  shellClass,
  resolvedProjectKey,
  loading,
  busyMsg,
  projectItems,
  onSeedDemo,
  onSeedSuite,
  onOpenIssue,
  toastNode
}: ProjectQueueProps) {
  return (
    <div className={shellClass}>
      <header className="topbar">
        <div className="topbar-left">
          <BrandMark />
          {resolvedProjectKey && (
            <>
              <span className="crumb-sep">/</span>
              <span className="issue-key">{resolvedProjectKey}</span>
            </>
          )}
        </div>
      </header>

      {loading ? (
        <EmptyState icon={<Loader size="sm" />} title="Loading the proof queue…" />
      ) : projectItems.length > 0 ? (
        <main className="queue">
          <div className="queue-head">
            <div>
              <h1 className="queue-title">Creative proof queue</h1>
              <p className="queue-sub">
                Open a work item to compare versions, inspect legal Lock Boxes, and run a Rovo brand audit.
              </p>
            </div>
            <div className="queue-head-actions">
              {onSeedSuite && (
                <Button size="xs" variant="default" onClick={onSeedSuite} loading={Boolean(busyMsg)}>
                  Seed 3 demo tickets
                </Button>
              )}
              <Button size="xs" onClick={onSeedDemo} loading={Boolean(busyMsg)} leftSection={<Plus {...ICON} />}>
                Create demo proof
              </Button>
            </div>
          </div>
          <div className="queue-list" role="list">
            {projectItems.map((item) => (
              <div key={item.issueKey} className="queue-row" role="listitem">
                <div className="queue-main">
                  <div className="queue-line">
                    <span className="issue-key">{item.issueKey}</span>
                    <span className="queue-summary" title={item.summary}>
                      {item.summary}
                    </span>
                  </div>
                  <div className="meta">
                    <ImageIcon size={12} strokeWidth={1.75} /> {item.imageCount ?? 0} proof
                    {(item.imageCount ?? 0) === 1 ? '' : 's'}
                    {item.gate?.summary ? ` · ${item.gate.summary}` : ' · No proofs yet'}
                  </div>
                </div>
                <div className="queue-aside">
                  {item.status && <Lozenge status={item.status} />}
                  {item.gate && typeof item.gate.allowed === 'boolean' && (
                    <GateBadge allowed={item.gate.allowed}>{item.gate.allowed ? 'Cleared' : 'Blocked'}</GateBadge>
                  )}
                  <Button
                    size="xs"
                    variant="default"
                    rightSection={<ChevronRight {...ICON} />}
                    onClick={() => onOpenIssue(item.issueKey)}
                  >
                    Open
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </main>
      ) : (
        <EmptyState
          icon={<Layers size={20} strokeWidth={1.5} />}
          title="No creative proofs yet"
          action={
            <Button onClick={onSeedDemo} loading={Boolean(busyMsg)}>
              Launch the NovaCard Pro demo
            </Button>
          }
        >
          Create a demo work item with a baseline banner, an agency edit, and two legal Lock Boxes.
        </EmptyState>
      )}
      {toastNode}
    </div>
  );
}
