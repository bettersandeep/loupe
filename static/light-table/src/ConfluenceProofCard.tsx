import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import { Button, Loader, NativeSelect, TextInput } from '@mantine/core';
import {
  Award,
  Image as ImageIcon,
  Layers,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react';
import type { AuditChainStatus, ProjectProofItem, ProofStateResponse } from './types';
import { BrandMark, EmptyState, formatError, GateBadge, ICON, Lozenge } from './shared';

interface ConfluenceProofCardProps {
  initialIssueKey?: string | null;
}

/** The backend writes approvedSha256 and logs CERTIFICATE_EXPORTED. The older names stay as fallbacks. */
function extractSha256FromState(state: ProofStateResponse): string | null {
  const recordSha = state.record?.approvedSha256 || state.record?.certificateSha256;
  if (recordSha) return recordSha;
  const certEntry = (state.record?.auditLog || []).find(
    (entry) =>
      entry.action === 'CERTIFICATE_EXPORTED' ||
      entry.action === 'CERTIFICATE_ATTACHED' ||
      /sha-?256/i.test(entry.detail || '')
  );
  if (!certEntry?.detail) return null;
  const match = certEntry.detail.match(/\b([a-f0-9]{16,64})\b/i);
  return match ? match[1] : null;
}

/** Live Confluence macro card showing campaign proof Publish Gate, Lock Boxes, SHA-256 stamp, and Audit Chain status. */
export default function ConfluenceProofCard({ initialIssueKey = null }: ConfluenceProofCardProps) {
  const [items, setItems] = useState<ProjectProofItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>(initialIssueKey || '');
  const [filterText, setFilterText] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [detailByKey, setDetailByKey] = useState<
    Record<
      string,
      {
        freezeZoneCount: number;
        certificateSha256: string | null;
        auditChain: AuditChainStatus | null;
      }
    >
  >({});

  const hydratedKeysRef = useRef<Set<string>>(new Set());

  const loadProofs = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    hydratedKeysRef.current.clear();
    setDetailByKey({});
    try {
      const res = (await invoke('listProjectProofs', {})) as {
        items?: ProjectProofItem[];
      };
      const nextItems = Array.isArray(res?.items) ? res.items : [];
      setItems(nextItems);
    } catch (err: unknown) {
      setError(formatError(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadProofs(false);
  }, [loadProofs]);

  const issueOptions = useMemo(() => {
    return [
      { value: '', label: `All campaign proofs (${items.length})` },
      ...items.map((item) => ({
        value: item.issueKey,
        label: `${item.issueKey} - ${item.summary}`
      }))
    ];
  }, [items]);

  const visibleItems = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return items.filter((item) => {
      if (selectedKey && item.issueKey !== selectedKey) return false;
      if (!q) return true;
      return (
        item.issueKey.toLowerCase().includes(q) ||
        (item.summary || '').toLowerCase().includes(q)
      );
    });
  }, [items, selectedKey, filterText]);

  // The list resolver does not send the audit chain and sometimes omits freezeZoneCount,
  // so load the full proof state for every visible card once.
  // ponytail: one getProofState call per visible card; add a batch resolver if pages show many proofs.
  useEffect(() => {
    for (const item of visibleItems) {
      const issueKey = item.issueKey;
      if (hydratedKeysRef.current.has(issueKey)) continue;
      hydratedKeysRef.current.add(issueKey);
      void (async () => {
        try {
          const res = (await invoke('getProofState', { issueKey })) as ProofStateResponse;
          if (!res?.record || !hydratedKeysRef.current.has(issueKey)) return;
          setDetailByKey((prev) => ({
            ...prev,
            [issueKey]: {
              freezeZoneCount: (res.record.freezeZones || []).length,
              certificateSha256: extractSha256FromState(res),
              auditChain: res.auditChain || null
            }
          }));
        } catch {
          // Keep the list-level summary if single-issue hydration is unavailable.
        }
      })();
    }
  }, [visibleItems]);

  return (
    <div className="confluence-macro">
      <header className="confluence-macro-head">
        <div className="confluence-macro-brand">
          <BrandMark compact />
          <span className="crumb-sep">/</span>
          <span className="confluence-macro-title">Live campaign proofs</span>
        </div>
        <div className="confluence-macro-controls">
          <NativeSelect
            size="xs"
            aria-label="Filter by Jira issue key"
            value={selectedKey}
            onChange={(e) => setSelectedKey(e.currentTarget.value)}
            data={issueOptions}
            className="confluence-issue-select"
          />
          <TextInput
            size="xs"
            placeholder="Filter issue key..."
            aria-label="Search Jira issue key"
            value={filterText}
            onChange={(e) => setFilterText(e.currentTarget.value)}
            leftSection={<Search size={12} strokeWidth={1.75} />}
            className="confluence-issue-search"
          />
          <Button
            size="xs"
            variant="default"
            loading={refreshing}
            leftSection={<RefreshCw {...ICON} />}
            onClick={() => void loadProofs(true)}
          >
            Refresh
          </Button>
        </div>
      </header>

      {loading ? (
        <EmptyState icon={<Loader size="sm" />} title="Loading live campaign proofs..." />
      ) : error ? (
        <div className="card is-danger">
          <div className="card-title">Could not load campaign proofs</div>
          <div className="meta">{error}</div>
        </div>
      ) : visibleItems.length === 0 ? (
        <EmptyState
          icon={<Layers size={18} strokeWidth={1.5} />}
          title={items.length === 0 ? 'No active campaign proofs yet' : 'No matching proofs'}
        >
          {items.length === 0
            ? 'Open any Jira work item in ProofLock to upload a proof or seed the NovaCard Pro demo.'
            : 'Clear the issue key filter to see all active campaign proofs.'}
        </EmptyState>
      ) : (
        <div className="confluence-proof-grid" role="list">
          {visibleItems.map((item) => {
            const detail = detailByKey[item.issueKey];
            const gateAllowed = item.gate?.allowed;
            const hasGate = typeof gateAllowed === 'boolean';
            // null means "not loaded yet". Never show 0 locks or a verified chain without data.
            const freezeCount = detail?.freezeZoneCount ?? item.freezeZoneCount ?? null;
            const certSha = detail?.certificateSha256 ?? item.certificateSha256 ?? null;
            const auditChain = detail?.auditChain ?? item.auditChain ?? null;
            const chainTampered = auditChain?.valid === false;
            const chainVerified = auditChain?.valid === true;

            return (
              <article
                key={item.issueKey}
                className={`card confluence-proof-card ${hasGate && !gateAllowed ? 'is-danger' : ''}`}
                role="listitem"
              >
                <div className="confluence-proof-top">
                  <div className="confluence-proof-id">
                    <button
                      type="button"
                      className="confluence-key-btn"
                      onClick={() =>
                        setSelectedKey((curr) => (curr === item.issueKey ? '' : item.issueKey))
                      }
                      title={
                        selectedKey === item.issueKey
                          ? 'Show all campaign proofs'
                          : `Focus ${item.issueKey}`
                      }
                    >
                      <span className="issue-key">{item.issueKey}</span>
                    </button>
                    {item.status && <Lozenge status={item.status} />}
                  </div>
                  {hasGate ? (
                    <GateBadge allowed={gateAllowed}>
                      {gateAllowed ? 'CLEARED' : 'BLOCKED'}
                    </GateBadge>
                  ) : (
                    <span className="tag-neutral">NO GATE</span>
                  )}
                </div>

                <div className="confluence-proof-summary" title={item.summary}>
                  {item.summary}
                </div>

                {item.gate?.summary && <div className="meta">{item.gate.summary}</div>}

                <div className="confluence-proof-metrics">
                  <span className="confluence-metric">
                    <Lock size={12} strokeWidth={1.75} />
                    <span>
                      <strong className="num">{freezeCount ?? '-'}</strong>{' '}
                      {freezeCount === 1 ? 'Lock Box' : 'Lock Boxes'}
                    </span>
                  </span>

                  <span className="confluence-metric">
                    <ImageIcon size={12} strokeWidth={1.75} />
                    <span>
                      <strong className="num">{item.imageCount ?? 0}</strong> proof
                      {(item.imageCount ?? 0) === 1 ? '' : 's'}
                    </span>
                  </span>

                  {chainVerified || chainTampered ? (
                    <span
                      className={`chain-badge ${chainTampered ? 'tampered' : 'verified'}`}
                      title={
                        chainTampered
                          ? `Audit chain integrity failure at index ${auditChain?.brokenIndex ?? 0}`
                          : `Hash-chained audit ledger verified (${auditChain?.count ?? 0} entries)`
                      }
                    >
                      {chainTampered ? (
                        <ShieldAlert size={11} strokeWidth={2} />
                      ) : (
                        <ShieldCheck size={11} strokeWidth={2} />
                      )}
                      {chainTampered ? 'Tampered' : 'Verified'}
                    </span>
                  ) : (
                    <span className="tag-neutral" title="Audit chain status is not loaded yet">
                      Chain not checked
                    </span>
                  )}
                </div>

                {gateAllowed && certSha && (
                  <div className="confluence-cert-stamp" title={`SHA-256: ${certSha}`}>
                    <Award size={12} strokeWidth={1.75} />
                    <span>Certificate SHA-256:</span>
                    <code className="inline-code">{certSha.slice(0, 16)}...</code>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
