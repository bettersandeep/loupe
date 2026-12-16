import { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { Drawer, Loader } from '@mantine/core';
import { BookOpen } from 'lucide-react';
import type { GuidelineImpactResponse } from './types';
import { formatError, GateBadge, Lozenge, TeamworkGraphDegradedBadge } from './shared';

interface GuidelineImpactDrawerProps {
  opened: boolean;
  onClose: () => void;
  issueKey: string;
}

/** Lists every open creative in the project that the current Confluence Brand Guidelines apply to. */
export default function GuidelineImpactDrawer({ opened, onClose, issueKey }: GuidelineImpactDrawerProps) {
  const [impact, setImpact] = useState<GuidelineImpactResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reload each time the drawer opens, so the list reflects the latest brand guide.
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = (await invoke('getGuidelineImpact', { issueKey })) as GuidelineImpactResponse;
        if (cancelled) return;
        if (res?.ok === false) {
          throw new Error(res.error || 'Could not load guideline impact.');
        }
        setImpact(res);
      } catch (err: unknown) {
        if (!cancelled) setError(formatError(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [opened, issueKey]);

  const affected = impact?.affected || [];

  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      position="right"
      size={440}
      title={
        <span className="modal-title">
          <BookOpen size={16} strokeWidth={1.75} />
          Guideline impact
          {impact && <span className="modal-title-meta">{affected.length} open</span>}
        </span>
      }
    >
      <div className="impact-body">
        {loading ? (
          <div className="meta busy-line">
            <Loader size={12} /> Finding open creatives that use the brand guide...
          </div>
        ) : error ? (
          <div className="card is-danger">
            <div className="card-title">Could not load guideline impact</div>
            <div className="meta">{error}</div>
          </div>
        ) : (
          <>
            {impact?.guideline && (
              <p className="meta">
                Brand guide: <strong>{impact.guideline.title}</strong>
                {impact.guideline.updatedAt ? ` · updated ${new Date(impact.guideline.updatedAt).toLocaleDateString()}` : ''}
              </p>
            )}
            {impact?.twgStatus === 'degraded' && <TeamworkGraphDegradedBadge />}
            {affected.length === 0 ? (
              <p className="meta">No open creatives in this project use the current brand guide.</p>
            ) : (
              affected.map((item) => {
                const trimmedSummary = (item.summary || '').trim();
                const hasDistinctSummary = Boolean(
                  trimmedSummary && trimmedSummary.toUpperCase() !== item.issueKey.trim().toUpperCase()
                );
                // Derive the compliance label cleanly from approved vs gateAllowed,
                // never showing a contradictory "Blocked" tag next to a "Cleared" gate badge.
                const rawStatus = (item.status || '').trim();
                const statusLabel = item.approved
                  ? 'Approved (now non-compliant)'
                  : item.gateAllowed === true
                    ? rawStatus && !/^blocked$/i.test(rawStatus)
                      ? rawStatus
                      : 'Needs re-audit'
                    : item.gateAllowed === false
                      ? rawStatus || 'Gate blocked'
                      : rawStatus;

                return (
                  <div
                    key={item.issueKey}
                    className={`card ${item.gateAllowed === false || item.approved ? 'is-danger' : ''}`}
                  >
                    <div className="card-row">
                      <span className="issue-key">{item.issueKey}</span>
                      {hasDistinctSummary ? (
                        <span className="card-title grow" title={trimmedSummary}>
                          {trimmedSummary}
                        </span>
                      ) : (
                        <span className="card-title grow" />
                      )}
                      {typeof item.gateAllowed === 'boolean' && (
                        <GateBadge allowed={item.gateAllowed}>{item.gateAllowed ? 'Cleared' : 'Blocked'}</GateBadge>
                      )}
                    </div>
                    {(statusLabel || item.reason) && (
                      <div className="meta card-tags">
                        {statusLabel && <Lozenge status={statusLabel} />}
                        {item.reason && <span>{item.reason}</span>}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
