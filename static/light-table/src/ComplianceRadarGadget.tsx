import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { Button, Loader } from '@mantine/core';
import { Download, Layers, RefreshCw, TriangleAlert } from 'lucide-react';
import type { ComplianceRadarProject, ComplianceRadarResponse } from './types';
import { BrandMark, downloadJsonFile, EmptyState, formatError, ICON } from './shared';

/** Executive Compliance Radar, rendered when Jira opens the prooflock-compliance-radar dashboard gadget. */
export default function ComplianceRadarGadget() {
  const [radar, setRadar] = useState<ComplianceRadarResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadRadar = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = (await invoke('getComplianceRadar')) as ComplianceRadarResponse;
      if (res?.ok === false) {
        throw new Error(res.error || 'Could not load the Compliance Radar.');
      }
      setRadar(res);
    } catch (err: unknown) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRadar();
  }, [loadRadar]);

  const downloadAuditPack = (project: ComplianceRadarProject) => {
    // The backend can send a full pack per project. Without one, the row itself is the pack.
    const pack = project.auditPack ?? {
      format: 'prooflock-audit-pack',
      version: 1,
      generatedAt: radar?.generatedAt || new Date().toISOString(),
      project
    };
    downloadJsonFile(`prooflock-audit-pack-${project.projectKey}.json`, pack);
  };

  const header = (
    <header className="radar-head">
      <span className="radar-brand">
        <BrandMark compact />
        <span className="crumb-sep">/</span>
        <span className="radar-title">Compliance Radar</span>
      </span>
      <span className="radar-head-right">
        {radar?.generatedAt && (
          <span className="meta">Updated {new Date(radar.generatedAt).toLocaleString()}</span>
        )}
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          loading={loading && Boolean(radar)}
          leftSection={<RefreshCw size={12} strokeWidth={2} />}
          onClick={() => void loadRadar()}
        >
          Refresh
        </Button>
      </span>
    </header>
  );

  if (loading && !radar) {
    return (
      <div className="radar-gadget">
        {header}
        <EmptyState icon={<Loader size="sm" />} title="Loading the Compliance Radar..." />
      </div>
    );
  }

  if (error && !radar) {
    return (
      <div className="radar-gadget">
        {header}
        <EmptyState
          icon={<TriangleAlert size={20} strokeWidth={1.5} />}
          title="Could not load the Compliance Radar"
          action={
            <Button size="xs" variant="default" onClick={() => void loadRadar()}>
              Retry
            </Button>
          }
        >
          {error}
        </EmptyState>
      </div>
    );
  }

  const kpis = radar?.kpis;
  const clauses = radar?.topViolatedClauses || [];
  const projects = radar?.projects || [];
  let maxClauseCount = 1;
  for (const clause of clauses) {
    if (clause.count > maxClauseCount) maxClauseCount = clause.count;
  }

  return (
    <div className="radar-gadget">
      {header}
      {error && (
        <div className="card is-danger">
          <div className="card-title">Refresh failed</div>
          <div className="meta">{error}</div>
        </div>
      )}

      <div className="radar-kpis" role="list">
        <div className={`radar-kpi ${(kpis?.blockedProofs || 0) > 0 ? 'is-danger' : ''}`} role="listitem">
          <span className="radar-kpi-value num">{kpis?.blockedProofs ?? 0}</span>
          <span className="radar-kpi-label">Blocked proofs</span>
        </div>
        <div className={`radar-kpi ${(kpis?.clearedProofs || 0) > 0 ? 'is-ok' : ''}`} role="listitem">
          <span className="radar-kpi-value num">{kpis?.clearedProofs ?? 0}</span>
          <span className="radar-kpi-label">Cleared proofs</span>
        </div>
        <div className={`radar-kpi ${(kpis?.tamperedChains || 0) > 0 ? 'is-danger' : ''}`} role="listitem">
          <span className="radar-kpi-value num">{kpis?.tamperedChains ?? 0}</span>
          <span className="radar-kpi-label">Tampered chains</span>
        </div>
        <div className="radar-kpi" role="listitem">
          <span className="radar-kpi-value num">{(kpis?.meanRevisions ?? 0).toFixed(1)}</span>
          <span className="radar-kpi-label">Mean revisions</span>
        </div>
      </div>

      <section className="radar-section">
        <h3 className="section-title">Top violated legal clauses</h3>
        {clauses.length === 0 ? (
          <p className="meta">No clause violations on open proofs.</p>
        ) : (
          <ol className="radar-clauses">
            {clauses.map((clause) => (
              <li key={clause.clause} className="radar-clause-row">
                <span className="radar-clause-label" title={clause.clause}>
                  {clause.clause}
                </span>
                <span className="radar-clause-track" aria-hidden="true">
                  <span
                    className="radar-clause-bar"
                    style={{ width: `${Math.max(4, (clause.count / maxClauseCount) * 100)}%` }}
                  />
                </span>
                <span className="radar-clause-count num">{clause.count}</span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="radar-section">
        <h3 className="section-title">Project compliance</h3>
        {projects.length === 0 ? (
          <EmptyState icon={<Layers size={18} strokeWidth={1.5} />} title="No projects with proofs yet" />
        ) : (
          <div className="radar-table-wrap">
            <table className="radar-table">
              <thead>
                <tr>
                  <th>Project</th>
                  <th className="num-col">Proofs</th>
                  <th className="num-col">Blocked</th>
                  <th className="num-col">Cleared</th>
                  <th className="num-col">Tampered</th>
                  <th className="num-col">Mean rev.</th>
                  <th aria-label="Audit Pack" />
                </tr>
              </thead>
              <tbody>
                {projects.map((project) => (
                  <tr key={project.projectKey}>
                    <td>
                      <span className="issue-key">{project.projectKey}</span>
                      {project.projectName && <span className="radar-project-name">{project.projectName}</span>}
                    </td>
                    <td className="num-col num">{project.proofCount}</td>
                    <td className={`num-col num ${project.blockedCount > 0 ? 'danger' : ''}`}>
                      {project.blockedCount}
                    </td>
                    <td className="num-col num">{project.clearedCount}</td>
                    <td className={`num-col num ${project.tamperedCount > 0 ? 'danger' : ''}`}>
                      {project.tamperedCount}
                    </td>
                    <td className="num-col num">{project.meanRevisions.toFixed(1)}</td>
                    <td className="action-col">
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="gray"
                        leftSection={<Download {...ICON} />}
                        onClick={() => downloadAuditPack(project)}
                      >
                        Audit Pack
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
