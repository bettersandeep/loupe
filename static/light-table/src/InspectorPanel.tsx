import { useState, type MutableRefObject } from 'react';
import { ActionIcon, Button, Kbd, Switch, Textarea, TextInput, Tooltip } from '@mantine/core';
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Eye,
  Lock,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert
} from 'lucide-react';
import type { AuditChainStatus, FreezeZone, LinkedIssueInfo, ProofPin, ProofRecord } from './types';
import type { VisualPreflightResult } from './pixelDiff';
import {
  AUDIT_SOURCE_LABEL,
  classifyAuditSource,
  formatShortTime,
  LinkedIssueBadge,
  SEVERITY_LABEL,
  summarizeAuditSources,
  type ToolMode
} from './shared';

interface InspectorPanelProps {
  record: ProofRecord | undefined;
  linkedIssues?: Record<string, LinkedIssueInfo>;
  gatedActiveId?: string | null;
  isMultiPagePdf?: boolean;
  visualPreflight?: VisualPreflightResult | null;
  hasCopyLayer?: boolean;
  auditingPastedCopy?: boolean;
  auditChain?: AuditChainStatus | null;
  verifyingChain?: boolean;
  tamperFrozen?: boolean;
  runningTamperDrill?: boolean;
  strictSod?: boolean;
  savingSod?: boolean;
  selectedZoneId: string | null;
  selectedPinId: string | null;
  replyDrafts: Record<string, string>;
  submittingReplyFor: string | null;
  creatingTaskFor: string | null;
  zoneCardRefs: MutableRefObject<Record<string, HTMLDivElement | null>>;
  pinCardRefs: MutableRefObject<Record<string, HTMLDivElement | null>>;
  onSetTool: (tool: ToolMode) => void;
  onFocusZone: (zoneId: string) => void;
  onDeleteLockBox: (zoneId: string) => void;
  onCreateLinkedTaskForZone: (zone: FreezeZone) => void;
  onFocusPin: (pinId: string) => void;
  onTogglePinResolved: (pinId: string) => void;
  onDeletePin: (pinId: string) => void;
  onCreateLinkedTaskForPin: (pin: ProofPin) => void;
  onReplyDraftChange: (pinId: string, value: string) => void;
  onAddPinReply: (pinId: string) => void;
  onAuditPastedCopy?: (text: string) => void;
  onVerifyAuditChain?: () => void;
  onRunTamperDrill?: () => void;
  onClearTamperDrill?: () => void;
  onToggleStrictSod?: (strict: boolean) => void;
}

/** Right-hand Light-Table inspector: Publish Gate, Visual Preflight, Freeze-Magnets, Pins, and Audit trail. */
export default function InspectorPanel({
  record,
  linkedIssues,
  gatedActiveId = null,
  isMultiPagePdf = false,
  visualPreflight = null,
  hasCopyLayer = false,
  auditingPastedCopy = false,
  auditChain = null,
  verifyingChain = false,
  tamperFrozen = false,
  runningTamperDrill = false,
  strictSod = false,
  savingSod = false,
  selectedZoneId,
  selectedPinId,
  replyDrafts,
  submittingReplyFor,
  creatingTaskFor,
  zoneCardRefs,
  pinCardRefs,
  onSetTool,
  onFocusZone,
  onDeleteLockBox,
  onCreateLinkedTaskForZone,
  onFocusPin,
  onTogglePinResolved,
  onDeletePin,
  onCreateLinkedTaskForPin,
  onReplyDraftChange,
  onAddPinReply,
  onAuditPastedCopy,
  onVerifyAuditChain,
  onRunTamperDrill,
  onClearTamperDrill,
  onToggleStrictSod
}: InspectorPanelProps) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastedCopy, setPastedCopy] = useState('');

  const gate = record?.gate;
  const pendingVerification = Boolean(record?.pendingVerification || gate?.pendingVerification);
  const chainTampered = tamperFrozen || auditChain?.valid === false;
  // Only a tamper drill keeps a backup of the edited entry. Any other break cannot be restored from here.
  const drillRestorable = Boolean(record?.tamperDrill);
  const brokenChainIndex = auditChain?.brokenIndex ?? null;
  const openRovoPins = (record?.pins || []).filter((p) => p.authorType === 'rovo' && !p.resolved);
  const auditSourceSummary = summarizeAuditSources(openRovoPins);

  return (
    <aside className="inspector">
      <section className="inspector-section">
        <h3 className="section-title">Publish gate</h3>
        <div className={`card gate-card ${gate?.allowed ? 'is-ok' : 'is-danger'}`}>
          <span className={`zone-icon ${gate?.allowed ? 'ok' : 'danger'}`}>
            {gate?.allowed ? <ShieldCheck size={15} strokeWidth={1.75} /> : <ShieldAlert size={15} strokeWidth={1.75} />}
          </span>
          <div>
            <div className="card-title">{gate?.allowed ? 'Ready to publish' : 'Transition blocked'}</div>
            <div className="meta">{gate?.summary}</div>
          </div>
        </div>
        {chainTampered && (
          <div className="tamper-banner" role="alert">
            <ShieldAlert size={16} strokeWidth={2} />
            <div>
              <div className="tamper-banner-title">TAMPER DETECTED - PUBLISH GATE FROZEN</div>
              <div className="tamper-banner-detail">
                {brokenChainIndex !== null
                  ? `SHA-256 chain broken at index ${brokenChainIndex} (entry #${brokenChainIndex + 1}).`
                  : 'SHA-256 chain broken. Run Verify chain to locate the index.'}
              </div>
              {!drillRestorable && (
                <div className="tamper-banner-detail">
                  This break did not come from a tamper drill, so there is no backup to restore. The ledger is not
                  trustworthy. Investigate the audit log with your Jira admin before you publish.
                </div>
              )}
            </div>
          </div>
        )}
        {onToggleStrictSod && (
          <div className="sod-row">
            <Switch
              size="xs"
              label="Strict separation of duties"
              checked={strictSod}
              disabled={savingSod}
              onChange={(e) => onToggleStrictSod(e.currentTarget.checked)}
            />
          </div>
        )}
      </section>

      {(visualPreflight || (!hasCopyLayer && onAuditPastedCopy)) && (
        <section className="inspector-section">
          <h3 className="section-title">
            <span>
              <Eye size={11} strokeWidth={2} style={{ verticalAlign: -1, marginRight: 5 }} />
              Visual preflight
            </span>
            {visualPreflight && (
              <span className="num preflight-dims">
                {visualPreflight.width} x {visualPreflight.height} px
              </span>
            )}
          </h3>
          {visualPreflight && (
            <div className="card preflight-card">
              <div className="preflight-row">
                <div className="preflight-swatches" aria-label="Dominant palette">
                  {visualPreflight.dominantHexes.map((hex) => (
                    <Tooltip key={hex} label={hex} withArrow>
                      <span
                        className="preflight-swatch"
                        style={{ backgroundColor: hex }}
                        aria-label={`Dominant color ${hex}`}
                      />
                    </Tooltip>
                  ))}
                </div>
                <div className="preflight-contrast">
                  <span className="num">{visualPreflight.contrastRatio.toFixed(1)}:1</span>
                  <span className={`wcag-badge ${visualPreflight.wcagAaPass ? 'pass' : 'warn'}`}>
                    {visualPreflight.wcagAaPass ? 'WCAG AA pass' : 'WCAG AA warn'}
                  </span>
                </div>
              </div>
            </div>
          )}
          {!hasCopyLayer && onAuditPastedCopy && (
            <div className="paste-audit-wrap">
              <Button
                size="compact-xs"
                variant="subtle"
                color="gray"
                leftSection={
                  pasteOpen ? (
                    <ChevronDown size={12} strokeWidth={2} />
                  ) : (
                    <ChevronRight size={12} strokeWidth={2} />
                  )
                }
                onClick={() => setPasteOpen((prev) => !prev)}
              >
                Paste copy to audit
              </Button>
              {pasteOpen && (
                <div className="paste-audit-box">
                  <Textarea
                    size="xs"
                    placeholder="Paste headline, offer, or disclaimer copy from this image..."
                    autosize
                    minRows={2}
                    maxRows={5}
                    value={pastedCopy}
                    disabled={auditingPastedCopy}
                    onChange={(e) => setPastedCopy(e.currentTarget.value)}
                  />
                  <div className="paste-audit-actions">
                    <Button
                      size="compact-xs"
                      variant="light"
                      color="violet"
                      loading={auditingPastedCopy}
                      disabled={!pastedCopy.trim()}
                      leftSection={<Sparkles size={12} strokeWidth={2} />}
                      onClick={() => onAuditPastedCopy(pastedCopy)}
                    >
                      Audit pasted copy
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      <section className="inspector-section">
        <h3 className="section-title">
          <span>
            Freeze-Magnets <span className="count">{record?.freezeZones?.length || 0}</span>
          </span>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<Plus size={12} strokeWidth={2} />}
            onClick={() => onSetTool('lockbox')}
          >
            Draw
          </Button>
        </h3>
        {(record?.freezeZones || []).length === 0 ? (
          <p className="meta">
            Choose <strong>Lock box</strong> (or press <Kbd size="xs">L</Kbd>) and drag over a disclaimer, price,
            or logo to lock its pixels.
          </p>
        ) : (
          (record?.freezeZones || []).map((z) => {
            const isSelected = selectedZoneId === z.id;
            const isCreating = creatingTaskFor === `zone:${z.id}`;
            const zonePage = z.page || 1;
            const isPendingPage = Boolean(
              gatedActiveId &&
                ((z.evaluatedAttachmentId && z.evaluatedAttachmentId !== gatedActiveId) ||
                  (!z.evaluatedAttachmentId && pendingVerification))
            );
            return (
              <div
                key={z.id}
                ref={(el) => {
                  zoneCardRefs.current[z.id] = el;
                }}
                className={`card clickable ${z.violated ? 'is-danger' : ''} ${isSelected ? 'selected' : ''}`}
                onClick={() => onFocusZone(z.id)}
              >
                <div className="card-row">
                  <span className={`zone-icon ${z.violated ? 'danger' : 'ok'}`}>
                    {z.violated ? <TriangleAlert size={13} strokeWidth={2} /> : <Lock size={13} strokeWidth={2} />}
                  </span>
                  <span className="card-title grow">{z.label}</span>
                  {isPendingPage ? (
                    <span
                      className="tag-pending"
                      title={`Open page ${zonePage} to verify this Lock Box against the latest version`}
                    >
                      Pending p.{zonePage}
                    </span>
                  ) : (
                    ((z.page && z.page > 1) || isMultiPagePdf) && (
                      <span className="tag-neutral">p.{zonePage}</span>
                    )
                  )}
                  <Tooltip label="Remove lock box" withArrow>
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      aria-label="Remove lock box"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteLockBox(z.id);
                      }}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </ActionIcon>
                  </Tooltip>
                </div>
                <div className="meta">
                  Drift <span className={`num ${z.violated ? 'danger' : ''}`}>{z.driftPct.toFixed(2)}%</span> of{' '}
                  {z.tolerancePct}% allowed · {z.owner}
                </div>
                {z.linkedIssueKey && (
                  <div className="card-foot">
                    <LinkedIssueBadge linkedKey={z.linkedIssueKey} linkedIssues={linkedIssues} />
                  </div>
                )}
                {z.violated && !z.linkedIssueKey && (
                  <div className="card-foot">
                    <Button
                      size="compact-xs"
                      variant="light"
                      color="red"
                      loading={isCreating}
                      disabled={creatingTaskFor !== null && !isCreating}
                      leftSection={<Plus size={12} strokeWidth={2} />}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCreateLinkedTaskForZone(z);
                      }}
                    >
                      Create fix ticket
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>

      <section className="inspector-section">
        <h3 className="section-title">
          <span>
            Pins <span className="count">{record?.pins?.length || 0}</span>
          </span>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<Plus size={12} strokeWidth={2} />}
            onClick={() => onSetTool('pin')}
          >
            Pin
          </Button>
        </h3>
        {(record?.pins || []).length === 0 ? (
          <p className="meta">
            Press <Kbd size="xs">P</Kbd>, double-click the proof, or run a Brand audit to add findings.
          </p>
        ) : (
          <>
          {auditSourceSummary && (
            <p className="meta audit-source-summary">Open audit findings: {auditSourceSummary}</p>
          )}
          {(record?.pins || []).map((p, idx) => {
            const isSelected = selectedPinId === p.id;
            const replies = p.replies || [];
            const draft = replyDrafts[p.id] || '';
            const isReplying = submittingReplyFor === p.id;
            const isCreating = creatingTaskFor === `pin:${p.id}`;
            const isRovo = p.authorType === 'rovo';
            return (
              <div
                key={p.id}
                ref={(el) => {
                  pinCardRefs.current[p.id] = el;
                }}
                className={`card clickable ${isRovo ? 'is-rovo' : ''} ${
                  !p.resolved && p.severity === 'blocker' ? 'is-danger' : ''
                } ${isSelected ? 'selected' : ''} ${p.resolved ? 'is-resolved' : ''}`}
                onClick={() => onFocusPin(p.id)}
              >
                <div className="card-row">
                  <span className={`pin-dot ${isRovo ? 'rovo' : p.severity}`}>
                    {isRovo ? <Sparkles size={10} strokeWidth={2.25} /> : idx + 1}
                  </span>
                  <span className="card-title grow">{p.title}</span>
                  <Tooltip label={p.resolved ? 'Reopen' : 'Resolve'} withArrow>
                    <ActionIcon
                      variant="subtle"
                      color={p.resolved ? 'teal' : 'gray'}
                      size="sm"
                      aria-label={p.resolved ? 'Reopen pin' : 'Resolve pin'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePinResolved(p.id);
                      }}
                    >
                      <CircleCheck size={14} strokeWidth={1.75} />
                    </ActionIcon>
                  </Tooltip>
                  <Tooltip label="Delete pin" withArrow>
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      aria-label="Delete pin"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeletePin(p.id);
                      }}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </ActionIcon>
                  </Tooltip>
                </div>
                <div className="card-text">{p.text}</div>
                <div className="meta card-tags">
                  {isRovo ? (
                    <span className={`audit-source ${classifyAuditSource(p)}`}>
                      {AUDIT_SOURCE_LABEL[classifyAuditSource(p)]}
                    </span>
                  ) : (
                    <span className={`sev ${p.severity}`}>{SEVERITY_LABEL[p.severity]}</span>
                  )}
                  <span>{p.author}</span>
                  {replies.length > 0 && (
                    <span>
                      · {replies.length} repl{replies.length === 1 ? 'y' : 'ies'}
                    </span>
                  )}
                  {p.resolved && <span>· Resolved</span>}
                </div>

                {p.linkedIssueKey && (
                  <div className="card-foot">
                    <LinkedIssueBadge linkedKey={p.linkedIssueKey} linkedIssues={linkedIssues} />
                  </div>
                )}

                {isSelected ? (
                  <div className="thread" onClick={(e) => e.stopPropagation()}>
                    {!p.linkedIssueKey && (
                      <div>
                        <Button
                          size="compact-xs"
                          variant="default"
                          loading={isCreating}
                          disabled={creatingTaskFor !== null && !isCreating}
                          leftSection={<Plus size={12} strokeWidth={2} />}
                          onClick={() => onCreateLinkedTaskForPin(p)}
                        >
                          Create Jira task
                        </Button>
                      </div>
                    )}

                    {replies.length > 0 ? (
                      replies.map((r) => (
                        <div key={r.id} className="reply">
                          <div className="reply-meta">
                            <strong>{r.author}</strong>
                            <span>{formatShortTime(r.createdAt)}</span>
                          </div>
                          <div>{r.text}</div>
                        </div>
                      ))
                    ) : (
                      <div className="meta">No replies yet.</div>
                    )}

                    <form
                      className="reply-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        onAddPinReply(p.id);
                      }}
                    >
                      <TextInput
                        size="xs"
                        placeholder="Write a reply…"
                        value={draft}
                        disabled={isReplying}
                        onChange={(e) => onReplyDraftChange(p.id, e.currentTarget.value)}
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <Button type="submit" size="xs" loading={isReplying} disabled={!draft.trim()}>
                        Reply
                      </Button>
                    </form>
                  </div>
                ) : (
                  <div className="card-foot">
                    {!p.linkedIssueKey && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="gray"
                        loading={isCreating}
                        disabled={creatingTaskFor !== null && !isCreating}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCreateLinkedTaskForPin(p);
                        }}
                      >
                        Create Jira task
                      </Button>
                    )}
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="gray"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFocusPin(p.id);
                      }}
                    >
                      {replies.length > 0 ? `Thread (${replies.length})` : 'Reply'}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
          </>
        )}
      </section>

      {(record?.auditLog || []).length > 0 && (
        <section className="inspector-section">
          <h3 className="section-title">
            <span className="audit-title-group">
              <span>Audit trail</span>
              <span
                className={`chain-badge ${chainTampered ? 'tampered' : 'verified'}`}
                title={
                  chainTampered
                    ? `Audit chain tampered at entry #${(auditChain?.brokenIndex ?? 0) + 1}`
                    : auditChain
                      ? `Hash-chained audit ledger verified (${auditChain.count} entries)`
                      : 'Hash-chained audit ledger verified'
                }
              >
                {chainTampered ? (
                  <ShieldAlert size={11} strokeWidth={2} />
                ) : (
                  <ShieldCheck size={11} strokeWidth={2} />
                )}
                {chainTampered ? 'Chain tampered' : 'Chain verified'}
              </span>
            </span>
            <span className="audit-actions">
              {onVerifyAuditChain && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  loading={verifyingChain}
                  onClick={onVerifyAuditChain}
                >
                  Verify chain
                </Button>
              )}
              {drillRestorable
                ? onClearTamperDrill && (
                    <Button
                      size="compact-xs"
                      variant="light"
                      color="teal"
                      loading={runningTamperDrill}
                      leftSection={<ShieldCheck size={12} strokeWidth={2} />}
                      onClick={onClearTamperDrill}
                    >
                      Restore verified chain
                    </Button>
                  )
                : chainTampered
                  ? (
                      <Tooltip label="No tamper drill backup exists for this break" withArrow>
                        <span className="chain-badge tampered">
                          <ShieldAlert size={11} strokeWidth={2} />
                          Not restorable
                        </span>
                      </Tooltip>
                    )
                  : onRunTamperDrill && (
                    <Tooltip label="Corrupts one audit entry to prove the SHA-256 chain catches it" withArrow>
                      <Button
                        size="compact-xs"
                        variant="light"
                        color="red"
                        loading={runningTamperDrill}
                        leftSection={<ShieldAlert size={12} strokeWidth={2} />}
                        onClick={onRunTamperDrill}
                      >
                        Run tamper drill
                      </Button>
                    </Tooltip>
                  )}
            </span>
          </h3>
          <ol className="audit">
            {(record?.auditLog || []).slice(0, 6).map((a, i) => (
              <li key={i}>
                <span className="audit-action">{a.action}</span>
                <span className="meta">
                  {a.actor} · {a.detail}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </aside>
  );
}
