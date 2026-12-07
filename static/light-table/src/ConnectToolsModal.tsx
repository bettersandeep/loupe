import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@forge/bridge';
import { ActionIcon, Button, Loader, Modal, Tabs, Tooltip } from '@mantine/core';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Frame,
  MessageSquare,
  Plug,
  RefreshCw,
  Terminal
} from 'lucide-react';
import type { IngestConfigResponse, SeedConfluenceResponse } from './types';

type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

/**
 * Copy text to the clipboard.
 * Forge Custom UI runs in a sandboxed iframe where `navigator.clipboard` can be blocked
 * by the host's permissions policy, so we fall back to the legacy textarea + execCommand trick.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  }
}

/** Show only the last 4 characters of a secret until the user explicitly reveals it. */
function maskSecret(secret: string): string {
  return secret.length <= 4 ? '••••' : `${'•'.repeat(20)}${secret.slice(-4)}`;
}

/**
 * Small copy button with a 1.5s "copied" check state.
 * `value` is what lands on the clipboard (it may differ from what is displayed, e.g. masked tokens).
 */
function CopyAction({ value, label, notify }: { value: string; label: string; notify: Notify }) {
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    if (await copyText(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } else {
      notify(`Could not copy ${label}. Select the text and copy it manually.`, 'error');
    }
  };
  return (
    <Tooltip label={copied ? 'Copied' : `Copy ${label}`} withArrow>
      <ActionIcon
        variant="default"
        size="md"
        onClick={onCopy}
        aria-label={`Copy ${label}`}
        color={copied ? 'teal' : undefined}
      >
        {copied ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.75} />}
      </ActionIcon>
    </Tooltip>
  );
}

/** A labelled read-only monospace value with a copy action and optional extra controls. */
function CredentialField({
  label,
  display,
  value,
  notify,
  extra
}: {
  label: string;
  display: string;
  value: string;
  notify: Notify;
  extra?: ReactNode;
}) {
  return (
    <div className="cred-field">
      <span className="field-label">{label}</span>
      <div className="cred-row">
        <code className="cred-value" title={display}>
          {display}
        </code>
        {extra}
        <CopyAction value={value} label={label.toLowerCase()} notify={notify} />
      </div>
    </div>
  );
}

/** Code block with a header bar and copy action. */
function Snippet({
  title,
  display,
  value,
  notify
}: {
  title: string;
  display: string;
  value: string;
  notify: Notify;
}) {
  return (
    <div className="snippet">
      <div className="snippet-bar">
        <span>{title}</span>
        <CopyAction value={value} label={title.toLowerCase()} notify={notify} />
      </div>
      <pre className="snippet-code">{display}</pre>
    </div>
  );
}

/** Builds the curl command. The JSON is piped through stdin so large files never hit ARG_MAX. */
function buildCurl(url: string, token: string, issueKey: string): string {
  return [
    'FILE=./banner.png   # any .png, .jpg, .webp or .pdf up to 4.5 MB',
    '',
    `printf '{"issueKey":"%s","filename":"%s","source":"Agency CLI","base64Data":"%s"}' \\`,
    `  "${issueKey}" "$(basename "$FILE")" "$(base64 < "$FILE" | tr -d '\\n')" \\`,
    `| curl -sS -X POST "${url}" \\`,
    `    -H "Authorization: Bearer ${token}" \\`,
    `    -H "Content-Type: application/json" \\`,
    '    --data-binary @-'
  ].join('\n');
}

// Real Jira Cloud Automation component names (Project settings -> Automation).
// There is no "issue property updated" trigger, so the rule fires when a proof is attached,
// re-fetches the work item (ProofLock's Forge trigger writes the property moments later),
// and then checks the property through a smart values condition.
const RECIPE_TRIGGER = 'Field value changed';
const RECIPE_TRIGGER_FIELD = 'Attachment';
const RECIPE_REFETCH = 'Re-fetch work item data';
const RECIPE_CONDITION_VALUE = '{{issue.properties.prooflock.allowed}}';
const RECIPE_MESSAGE =
  'PROOFLOCK blocked {{issue.key}}: {{issue.properties.prooflock.summary}}';
const RECIPE_FULL = [
  'Jira Automation rule: PROOFLOCK Publish Gate alert',
  '',
  `1. When: ${RECIPE_TRIGGER} -> Field: ${RECIPE_TRIGGER_FIELD}`,
  '   (Alternative: "Work item transitioned" to alert on gated transitions)',
  `2. Then: ${RECIPE_REFETCH}`,
  `3. If: Smart values condition: ${RECIPE_CONDITION_VALUE} equals false`,
  '4. Then: Send Slack message / Send Microsoft Teams message',
  `   Message = ${RECIPE_MESSAGE}`
].join('\n');

/**
 * "Connect Tools" modal.
 * Owns its own data: the ingest config is fetched lazily the first time the modal opens
 * for a given issue (the parent remounts this component with `key={issueKey}`).
 */
export default function ConnectToolsModal({
  opened,
  onClose,
  issueKey,
  notify
}: {
  opened: boolean;
  onClose: () => void;
  issueKey: string;
  notify: Notify;
}) {
  const [tab, setTab] = useState<string | null>('figma');
  const [config, setConfig] = useState<IngestConfigResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealToken, setRevealToken] = useState(false);
  // Rotating breaks every existing Figma plugin / CLI setup, so it needs a second click.
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [seedResult, setSeedResult] = useState<SeedConfluenceResponse | null>(null);

  // Calls the `getIngestConfig` resolver. `regenerate: true` issues a new per-issue token.
  const loadConfig = useCallback(
    async (regenerate = false) => {
      setError(null);
      try {
        const res = (await invoke('getIngestConfig', {
          issueKey,
          ...(regenerate ? { regenerate: true } : {})
        })) as IngestConfigResponse;
        setConfig(res);
        return true;
      } catch (err: any) {
        setError(err?.message || String(err));
        return false;
      }
    },
    [issueKey]
  );

  useEffect(() => {
    if (!opened || config || loading) return;
    setLoading(true);
    void loadConfig().finally(() => setLoading(false));
  }, [opened, config, loading, loadConfig]);

  // Disarm the rotate confirmation automatically after a few seconds.
  useEffect(() => {
    if (!confirmRotate) return;
    const t = setTimeout(() => setConfirmRotate(false), 4000);
    return () => clearTimeout(t);
  }, [confirmRotate]);

  const onRotate = async () => {
    if (!confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    setConfirmRotate(false);
    setRotating(true);
    const ok = await loadConfig(true);
    setRotating(false);
    if (ok) notify('Ingest token rotated. Update the Figma plugin and any scripts.', 'success');
  };

  // Calls the `seedConfluenceBrandGuide` resolver (no payload).
  const onSeedConfluence = async () => {
    setSeeding(true);
    try {
      const res = (await invoke('seedConfluenceBrandGuide')) as SeedConfluenceResponse;
      setSeedResult(res);
    } catch (err: any) {
      setSeedResult({ ok: false, error: err?.message || String(err) });
    } finally {
      setSeeding(false);
    }
  };

  const url = config?.url || '';
  const token = config?.token || '';
  const tokenDisplay = revealToken ? token : maskSecret(token);
  const ready = Boolean(config && url && token);

  // Shared states shown by the tabs that need credentials.
  const credentialGate = loading ? (
    <div className="modal-state">
      <Loader size="sm" />
      <span>Loading connection details…</span>
    </div>
  ) : error ? (
    <div className="callout danger">
      <AlertTriangle size={16} strokeWidth={1.75} />
      <div>
        <strong>Could not load connection details.</strong>
        <div>{error}</div>
        <Button size="xs" variant="default" mt={8} onClick={() => void loadConfig()}>
          Try again
        </Button>
      </div>
    </div>
  ) : config && !url ? (
    <div className="callout warning">
      <AlertTriangle size={16} strokeWidth={1.75} />
      <div>
        The inbound web trigger URL is not available in this environment. Deploy the app, then reopen this
        dialog.
      </div>
    </div>
  ) : null;

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      size={640}
      centered
      radius="lg"
      title={
        <span className="modal-title">
          <Plug size={16} strokeWidth={1.75} />
          Connect tools
          <span className="modal-title-meta">{issueKey}</span>
        </span>
      }
      classNames={{ content: 'studio-modal', header: 'studio-modal-header', body: 'studio-modal-body' }}
    >
      <Tabs value={tab} onChange={setTab} classNames={{ list: 'connect-tabs' }}>
        <Tabs.List grow>
          <Tabs.Tab value="figma" leftSection={<Frame size={14} strokeWidth={1.75} />}>
            Figma plugin
          </Tabs.Tab>
          <Tabs.Tab value="alerts" leftSection={<MessageSquare size={14} strokeWidth={1.75} />}>
            Slack &amp; Teams
          </Tabs.Tab>
          <Tabs.Tab value="cli" leftSection={<Terminal size={14} strokeWidth={1.75} />}>
            Agency / CLI
          </Tabs.Tab>
          <Tabs.Tab value="confluence" leftSection={<BookOpen size={14} strokeWidth={1.75} />}>
            Brand guide
          </Tabs.Tab>
        </Tabs.List>

        {/* Tab 1: Figma plugin. Designers push frames in; the app makes no outbound calls. */}
        <Tabs.Panel value="figma" className="connect-panel">
          <p className="panel-lead">
            <span className="tag-neutral">Zero egress</span>
            Designers push frames from Figma into this work item. The plugin posts to the app's inbound web
            trigger, so ProofLock never calls out to the internet.
          </p>
          {credentialGate}
          {ready && (
            <div className="cred-stack">
              <CredentialField label="Web trigger URL" display={url} value={url} notify={notify} />
              <CredentialField label="Issue key" display={issueKey} value={issueKey} notify={notify} />
              <CredentialField
                label="Ingest token"
                display={tokenDisplay}
                value={token}
                notify={notify}
                extra={
                  <>
                    <Tooltip label={revealToken ? 'Hide token' : 'Show token'} withArrow>
                      <ActionIcon
                        variant="default"
                        size="md"
                        onClick={() => setRevealToken((v) => !v)}
                        aria-label={revealToken ? 'Hide token' : 'Show token'}
                      >
                        {revealToken ? <EyeOff size={14} strokeWidth={1.75} /> : <Eye size={14} strokeWidth={1.75} />}
                      </ActionIcon>
                    </Tooltip>
                    <Button
                      size="compact-sm"
                      h={28}
                      variant={confirmRotate ? 'light' : 'default'}
                      color={confirmRotate ? 'red' : undefined}
                      loading={rotating}
                      leftSection={<RefreshCw size={14} strokeWidth={1.75} />}
                      onClick={onRotate}
                    >
                      {confirmRotate ? 'Confirm rotate' : 'Rotate'}
                    </Button>
                  </>
                }
              />
            </div>
          )}
          <ol className="steps">
            <li>
              <strong>Load the plugin.</strong> In Figma Desktop, open <em>Plugins → Development → Import plugin
              from manifest…</em> and select <code className="inline-code">figma-plugin/manifest.json</code>.
            </li>
            <li>
              <strong>Paste the credentials.</strong> Select a frame, run <em>PROOFLOCK – Send Frame to Jira</em>,
              and paste the URL, issue key, and token above. The plugin remembers them.
            </li>
            <li>
              <strong>Send.</strong> Click <em>Send Selected Frame to Jira</em>. The frame appears here as a new
              version and every Freeze-Magnet is checked again.
            </li>
          </ol>
        </Tabs.Panel>

        {/* Tab 2: Native Jira Automation recipe. No app egress; Jira sends the message. */}
        <Tabs.Panel value="alerts" className="connect-panel">
          <p className="panel-lead">
            ProofLock writes its gate result to the <code className="inline-code">prooflock</code> issue property.
            Create this rule in <em>Project settings → Automation</em> to alert a channel when a proof is blocked.
          </p>
          <div className="recipe">
            <div className="recipe-step">
              <span className="step-index">1</span>
              <div className="recipe-body">
                <span className="recipe-heading">When</span>
                <div className="recipe-kv">
                  <span>Trigger</span>
                  <span className="recipe-value">
                    <code className="inline-code">{RECIPE_TRIGGER}</code>
                    <span className="recipe-op">field</span>
                    <code className="inline-code">{RECIPE_TRIGGER_FIELD}</code>
                    <CopyAction value={RECIPE_TRIGGER} label="trigger" notify={notify} />
                  </span>
                </div>
                <div className="recipe-kv">
                  <span>Alternative</span>
                  <span className="recipe-value">Work item transitioned, to alert on gated transitions</span>
                </div>
              </div>
            </div>
            <div className="recipe-step">
              <span className="step-index">2</span>
              <div className="recipe-body">
                <span className="recipe-heading">Then</span>
                <div className="recipe-kv">
                  <span>Action</span>
                  <span className="recipe-value">
                    <code className="inline-code">{RECIPE_REFETCH}</code>
                    <CopyAction value={RECIPE_REFETCH} label="action" notify={notify} />
                  </span>
                </div>
              </div>
            </div>
            <div className="recipe-step">
              <span className="step-index">3</span>
              <div className="recipe-body">
                <span className="recipe-heading">If</span>
                <div className="recipe-kv">
                  <span>Smart values condition</span>
                  <span className="recipe-value">
                    <code className="inline-code">{RECIPE_CONDITION_VALUE}</code>
                    <span className="recipe-op">equals</span>
                    <code className="inline-code">false</code>
                    <CopyAction value={RECIPE_CONDITION_VALUE} label="condition" notify={notify} />
                  </span>
                </div>
              </div>
            </div>
            <div className="recipe-step">
              <span className="step-index">4</span>
              <div className="recipe-body">
                <span className="recipe-heading">Then</span>
                <div className="recipe-kv">
                  <span>Action</span>
                  <span className="recipe-value">Send Slack message or Send Microsoft Teams message</span>
                </div>
                <div className="recipe-kv">
                  <span>Message</span>
                  <span className="recipe-value">
                    <code className="inline-code">{RECIPE_MESSAGE}</code>
                    <CopyAction value={RECIPE_MESSAGE} label="message" notify={notify} />
                  </span>
                </div>
              </div>
            </div>
          </div>
          <Snippet title="Full recipe" display={RECIPE_FULL} value={RECIPE_FULL} notify={notify} />
        </Tabs.Panel>

        {/* Tab 3: curl snippet so agencies or Canva exports can push files without a Jira seat. */}
        <Tabs.Panel value="cli" className="connect-panel">
          <p className="panel-lead">
            Agencies, Canva exports, and build scripts can push a PNG, JPG, WebP, or PDF into {issueKey} without a
            Jira seat. The file type comes from the file extension.
          </p>
          {credentialGate}
          {ready && (
            <>
              <Snippet
                title="curl"
                display={buildCurl(url, tokenDisplay, issueKey)}
                value={buildCurl(url, token, issueKey)}
                notify={notify}
              />
              <p className="panel-note">
                The token in the copied command is the real token. Treat it like a password.
              </p>
            </>
          )}
        </Tabs.Panel>

        {/* Tab 4: Confluence brand guide that the Rovo auditor reads. */}
        <Tabs.Panel value="confluence" className="connect-panel">
          <p className="panel-lead">
            The Rovo brand audit reads its rules from a Confluence page. Create the NovaCard Brand &amp;
            Regulatory Compliance Guidelines page in your first available space. If the page exists, nothing
            changes.
          </p>
          <div>
            <Button
              loading={seeding}
              leftSection={<BookOpen size={14} strokeWidth={1.75} />}
              onClick={onSeedConfluence}
            >
              Seed Confluence brand guidelines
            </Button>
          </div>
          {seedResult &&
            (seedResult.ok ? (
              <div className="callout success">
                <CheckCircle2 size={16} strokeWidth={1.75} />
                <div>
                  <strong>
                    {seedResult.alreadyExists ? 'Brand guide already exists.' : 'Brand guide created.'}
                  </strong>
                  <div>
                    {seedResult.page?.title || 'Brand guidelines page'}
                    {seedResult.page?.id ? ` · page ${seedResult.page.id}` : ''}
                  </div>
                </div>
              </div>
            ) : (
              <div className={`callout ${seedResult.fallback ? 'warning' : 'danger'}`}>
                <AlertTriangle size={16} strokeWidth={1.75} />
                <div>
                  <strong>
                    {seedResult.fallback ? 'Confluence is not available.' : 'Could not create the brand guide.'}
                  </strong>
                  <div>{seedResult.error}</div>
                </div>
              </div>
            ))}
        </Tabs.Panel>
      </Tabs>
    </Modal>
  );
}
