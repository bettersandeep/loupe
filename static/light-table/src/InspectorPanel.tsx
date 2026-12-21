import { useState, type MutableRefObject } from 'react';
import { ActionIcon, Button, Kbd, Menu, Switch, Textarea, TextInput, Tooltip } from '@mantine/core';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Copy,
  Download,
  Layers,
  Lock,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert
} from 'lucide-react';
import type {
  AuditChainStatus,
  CampaignContext,
  FreezeZone,
  LinkedIssueInfo,
  LockBoxTemplate,
  ProofPin,
  ProofRecord,
  TeamworkGraphStatus
} from './types';
import type { VisualPreflightResult } from './pixelDiff';
import GuidelineImpactDrawer from './GuidelineImpactDrawer';
import {
  AUDIT_SOURCE_LABEL,
  classifyAuditSource,
  copyText,
  formatShortTime,
  LinkedIssueBadge,
  Lozenge,
  SEVERITY_LABEL,
  summarizeAuditSources,
  TeamworkGraphDegradedBadge,
  VERIFY_COMMAND,
  type ToolMode
} from './shared';

interface InspectorPanelProps {
  record: ProofRecord | undefined;
  linkedIssues?: Record<string, LinkedIssueInfo>;
  gatedActiveId?: string | null;
  isMultiPagePdf?: boolean;
  visualPreflight?: VisualPreflightResult | null;
  hasCopyLayer?: boolean;
  /** true for a flat raster image with no text layer: Brand audit will run local OCR first. */
  ocrReady?: boolean;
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
  campaignContext?: CampaignContext | null;
  twgStatus?: TeamworkGraphStatus;
  lockBoxTemplates?: LockBoxTemplate[] | null;
  lockBoxTemplatesError?: string | null;
  templateBusy?: boolean;
  onLoadLockBoxTemplates?: () => void;
  onSaveLockBoxTemplate?: (name: string) => Promise<boolean>;
  onApplyLockBoxTemplate?: (template: LockBoxTemplate) => void;
  onDownloadProofImage?: () => void;
  onDownloadVerificationBundle?: () => void;
}

/** Right-hand Light-Table inspector: Publish Gate, Campaign Context, Visual Preflight, Lock Boxes, Pins, and Audit trail. */
export default function InspectorPanel({
  record,
  linkedIssues,
  gatedActiveId = null,
  isMultiPagePdf = false,
  visualPreflight = null,
  hasCopyLayer = false,
  ocrReady = false,
  auditingPastedCopy = false,
  auditChain = null,
  verifyingChain = false,
  tamperFrozen = false,
  runningTamperDrill = false,
  strictSod = true,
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
  onToggleStrictSod,
  campaignContext = null,
  twgStatus,
  lockBoxTemplates = null,
  lockBoxTemplatesError = null,
  templateBusy = false,
  onLoadLockBoxTemplates,
  onSaveLockBoxTemplate,
  onApplyLockBoxTemplate,
  onDownloadProofImage,
  onDownloadVerificationBundle
}: InspectorPanelProps) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastedCopy, setPastedCopy] = useState('');
  const [impactOpen, setImpactOpen] = useState(false);
  const [templateFormOpen, setTemplateFormOpen] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [commandCopied, setCommandCopied] = useState(false);

  const twgDegraded = (campaignContext?.twgStatus ?? twgStatus) === 'degraded';
  const epic = campaignContext?.epic ?? null;
  const reviewers = campaignContext?.reviewers || [];
  const brandGuide = campaignContext?.brandGuide ?? null;
  // Approval is cleared by the backend when a newer proof version arrives, so this is never stale.
  const approvedSha256 = record?.approvedSha256 || null;
  const zoneCount = record?.freezeZones?.length || 0;

  const submitTemplate = async () => {
    if (!onSaveLockBoxTemplate || !templateName.trim()) return;
    const saved = await onSaveLockBoxTemplate(templateName);
    if (saved) {
      setTemplateName('');
      setTemplateFormOpen(false);
    }
  };

  const copyVerifyCommand = async () => {
    if (await copyText(VERIFY_COMMAND)) {
      setCommandCopied(true);
    }
  };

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
        {approvedSha256 && (
          <div className="card verify-card">
            <div className="card-title">Verify this certificate offline</div>
            <div className="meta">
              Download the verification bundle and proof.png, then run this outside Jira:
            </div>
            <code className="verify-command" title={`Certificate SHA-256: ${approvedSha256}`}>
              {VERIFY_COMMAND}
            </code>
            <div className="card-foot">
              <Button
                size="compact-xs"
                variant="subtle"
                color="gray"
                className="ghost-btn"
                leftSection={commandCopied ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={2} />}
                onClick={() => void copyVerifyCommand()}
              >
                {commandCopied ? 'Copied' : 'Copy command'}
              </Button>
              {onDownloadVerificationBundle && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  className="ghost-btn"
                  leftSection={<Download size={12} strokeWidth={2} />}
                  onClick={onDownloadVerificationBundle}
                >
                  Download proof-cert.json
                </Button>
              )}
              {onDownloadProofImage && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  className="ghost-btn"
                  leftSection={<Download size={12} strokeWidth={2} />}
                  onClick={onDownloadProofImage}
                >
                  Download proof.png
                </Button>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="inspector-section">
        <h3 className="section-title">
          <span className="section-heading">
            Campaign context
            <span className="tag-neutral section-tag" title="Data from Atlassian Teamwork Graph">
              TWG
            </span>
          </span>
          {record?.issueKey && (
            <Button
              size="compact-xs"
              variant="subtle"
              color="gray"
              className="ghost-btn"
              leftSection={<BookOpen size={12} strokeWidth={2} />}
              onClick={() => setImpactOpen(true)}
            >
              Guideline impact
            </Button>
          )}
        </h3>
        {twgDegraded && <TeamworkGraphDegradedBadge reason={campaignContext?.reason} />}
        <div className="card">
          <dl className="context-list">
            <div>
              <dt>Campaign epic</dt>
              <dd>
                {epic ? (
                  <span className="context-epic" title={epic.summary}>
                    <span className="linked-key">{epic.key}</span>
                    <span className="context-epic-summary">{epic.summary}</span>
                    {epic.status && <Lozenge status={epic.status} />}
                  </span>
                ) : (
                  <span className="meta">No campaign epic linked</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Reviewers</dt>
              <dd>{reviewers.length > 0 ? reviewers.join(', ') : <span className="meta">None assigned</span>}</dd>
            </div>
            <div>
              <dt>Brand Guide</dt>
              <dd>
                {brandGuide ? (
                  <span className="context-epic">
                    <span className="context-epic-summary" title={brandGuide.title}>
                      {brandGuide.title}
                    </span>
                    {brandGuide.status && <span className="tag-neutral">{brandGuide.status}</span>}
                  </span>
                ) : (
                  <span className="meta">No Confluence Brand Guide found</span>
                )}
              </dd>
            </div>
          </dl>
        </div>
        {record?.issueKey && (
          <GuidelineImpactDrawer
            opened={impactOpen}
            onClose={() => setImpactOpen(false)}
            issueKey={record.issueKey}
          />
        )}
      </section>

      {(visualPreflight || ocrReady || (!hasCopyLayer && onAuditPastedCopy)) && (
        <section className="inspector-section">
          <h3 className="section-title">
            <span>Visual preflight</span>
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
          {ocrReady && (
            <p
              className="ocr-note"
              title="This image has no text layer. Brand audit reads its text in your browser with bundled WASM OCR. No external requests."
            >
              Local WASM OCR ready
            </p>
          )}
          {!hasCopyLayer && onAuditPastedCopy && (
            <div className="paste-audit-wrap">
              <Button
                size="compact-xs"
                variant="subtle"
                color="gray"
                className="ghost-btn"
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
            Lock Boxes <span className="count">{zoneCount}</span>
          </span>
          <span className="section-actions">
            {onLoadLockBoxTemplates && (
              <Menu position="bottom-end" shadow="md" width={240} onOpen={onLoadLockBoxTemplates}>
                <Menu.Target>
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="gray"
                    className="ghost-btn"
                    loading={templateBusy}
                    leftSection={<Layers size={12} strokeWidth={2} />}
                    rightSection={<ChevronDown size={12} strokeWidth={2} />}
                  >
                    Templates
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Label>Apply template</Menu.Label>
                  {lockBoxTemplatesError ? (
                    <Menu.Item disabled title={lockBoxTemplatesError}>
                      Templates are not available on this site
                    </Menu.Item>
                  ) : lockBoxTemplates === null ? (
                    <Menu.Item disabled>Loading templates...</Menu.Item>
                  ) : lockBoxTemplates.length === 0 ? (
                    <Menu.Item disabled>No saved templates yet</Menu.Item>
                  ) : (
                    lockBoxTemplates.map((template) => (
                      <Menu.Item
                        key={template.id}
                        disabled={!onApplyLockBoxTemplate}
                        onClick={() => onApplyLockBoxTemplate?.(template)}
                      >
                        {template.name}
                        {typeof template.zoneCount === 'number' && (
                          <span className="menu-meta">
                            {' '}
                            · {template.zoneCount} {template.zoneCount === 1 ? 'Lock Box' : 'Lock Boxes'}
                          </span>
                        )}
                      </Menu.Item>
                    ))
                  )}
                  {onSaveLockBoxTemplate && (
                    <>
                      <Menu.Divider />
                      <Menu.Item
                        disabled={zoneCount === 0 || Boolean(lockBoxTemplatesError)}
                        onClick={() => setTemplateFormOpen(true)}
                      >
                        Save as template
                      </Menu.Item>
                    </>
                  )}
                </Menu.Dropdown>
              </Menu>
            )}
            <Button
              size="compact-xs"
              variant="subtle"
              color="gray"
              className="ghost-btn"
              leftSection={<Plus size={12} strokeWidth={2} />}
              onClick={() => onSetTool('lockbox')}
            >
              Draw
            </Button>
          </span>
        </h3>
        {templateFormOpen && onSaveLockBoxTemplate && (
          <form
            className="template-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitTemplate();
            }}
          >
            <TextInput
              size="xs"
              autoFocus
              placeholder="Template name, e.g. Credit card banner legal set"
              aria-label="Lock Box template name"
              value={templateName}
              disabled={templateBusy}
              onChange={(e) => setTemplateName(e.currentTarget.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <Button type="submit" size="xs" loading={templateBusy} disabled={!templateName.trim()}>
              Save
            </Button>
            <Button
              size="xs"
              variant="subtle"
              color="gray"
              disabled={templateBusy}
              onClick={() => setTemplateFormOpen(false)}
            >
              Cancel
            </Button>
          </form>
        )}
        {zoneCount === 0 ? (
          <p className="meta">
            Choose <strong>Lock Box</strong> (or press <Kbd size="xs">L</Kbd>) and drag over a disclaimer, price,
            or logo to lock its pixels. You can also apply a saved template.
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
                  <Tooltip label="Remove Lock Box" withArrow>
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="sm"
                      aria-label="Remove Lock Box"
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
                  Drift <span className={`num ${z.violated ? 'danger' : ''}`}>{Number(z.driftPct ?? 0).toFixed(2)}%</span> of{' '}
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
            className="ghost-btn"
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
                        className="ghost-btn"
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
                      className="ghost-btn"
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
                  className="ghost-btn"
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
