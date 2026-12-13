import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@forge/bridge';
import {
  ActionIcon,
  Badge,
  Button,
  Loader,
  Modal,
  SegmentedControl,
  Switch,
  Tabs,
  TextInput,
  Tooltip
} from '@mantine/core';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  Frame,
  MessageSquare,
  Plug,
  RefreshCw,
  Save,
  Send,
  Terminal,
  Trash2,
  Webhook
} from 'lucide-react';
import type {
  IngestConfigResponse,
  SeedConfluenceResponse,
  WebhookConfigResponse,
  WebhookTestResponse
} from './types';

type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

/** Auto-disarms a two-step confirmation flag after `ms` milliseconds. */
function useAutoDisarm(active: boolean, disarm: () => void, ms = 4000) {
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(disarm, ms);
    return () => clearTimeout(t);
  }, [active, disarm, ms]);
}

/** Single-quote escapes a value for safe interpolation in POSIX shells. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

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
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const onCopy = async () => {
    if (await copyText(value)) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1500);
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
    <div>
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
    'FILE=./banner.png   # any .png, .jpg, .webp or .pdf up to 3 MB',
    `COPY_BLOCKS='[]'    # optional: '[{"text":"Only $59/mo","xPct":12,"yPct":80}]'`,
    '',
    `printf '{"issueKey":%s,"filename":"%s","source":"Agency CLI","copyBlocks":%s,"base64Data":"%s"}' \\`,
    `  ${shellQuote(JSON.stringify(issueKey))} "$(basename "$FILE" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')" "$COPY_BLOCKS" "$(base64 < "$FILE" | tr -d '\\n')" \\`,
    `| curl -sS -X POST ${shellQuote(url)} \\`,
    `    -H ${shellQuote(`Authorization: Bearer ${token}`)} \\`,
    `    -H 'Content-Type: application/json' \\`,
    '    --data-binary @-'
  ].join('\n');
}

/** One-line raw binary upload: the file bytes are the body, metadata travels in headers. */
function buildBinaryCurl(url: string, token: string, issueKey: string): string {
  return (
    `curl -sS -X POST ${shellQuote(url)} -H ${shellQuote(`Authorization: Bearer ${token}`)} -H ${shellQuote(`X-ProofLock-Issue: ${issueKey}`)} ` +
    `-H 'X-ProofLock-Filename: banner_v2.png' -H 'X-ProofLock-Source: cli' -H 'Content-Type: image/png' ` +
    '--data-binary @banner_v2.png'
  );
}

/** HTTP request settings to paste into Zapier, Make, n8n, Power Automate or a CI step. */
function buildHttpConfig(url: string, token: string, issueKey: string): string {
  return [
    'Method   POST',
    `URL      ${url}`,
    'Headers',
    `  Authorization: Bearer ${token}`,
    `  X-ProofLock-Issue: ${issueKey}`,
    '  X-ProofLock-Filename: banner_v2.png',
    '  X-ProofLock-Source: zapier',
    '  Content-Type: image/png   (or application/pdf)',
    'Body     Raw file bytes, up to 3 MB'
  ].join('\n');
}

const CLOUD_CONNECTORS = [
  'Dropbox',
  'Box',
  'Google Drive',
  'SharePoint',
  'Canva',
  'Zapier',
  'Make',
  'n8n',
  'Power Automate',
  'GitHub Actions',
  'Bitbucket Pipelines'
];

// Rule format the Rovo auditor parses from the Confluence brand guide.
const BRAND_RULES = [
  'BANNED: guaranteed, zero risk, 0% forever, risk-free, free forever',
  'MANDATORY: Member FDIC and variable APR disclosure footer on every asset',
  'PRICING: NovaCard Pro is $59/mo (retired: $49/mo, $39/mo)',
  'LEGIBILITY: disclaimer text below 11px is a Compliance Blocker'
].join('\n');

const DESIGN_PLUGINS = {
  figma: {
    manifest: 'figma-plugin/manifest.json',
    extracts: 'the selected frame, its text layers, and any disclaimer text set below 11px',
    steps: [
      <>
        <strong>Load the plugin.</strong> In Figma Desktop, open <em>Plugins → Development → Import plugin from
        manifest…</em> and select <code className="inline-code">figma-plugin/manifest.json</code>.
      </>,
      <>
        <strong>Paste the credentials.</strong> Select a frame, run <em>PROOFLOCK - Send Frame to Jira</em>, and
        paste the URL, issue key, and token above. The plugin remembers them.
      </>,
      <>
        <strong>Send.</strong> Click <em>Send Selected Frame to Jira</em>. The frame appears here as a new version
        and every Freeze-Magnet is checked again.
      </>
    ]
  },
  uxp: {
    manifest: 'adobe-uxp-plugin/manifest.json',
    extracts: 'the active document as PNG, its Photoshop text layers, and any disclaimer text set below 11px',
    steps: [
      <>
        <strong>Load the plugin.</strong> In the Adobe UXP Developer Tool, click <em>Add Plugin</em>, select{' '}
        <code className="inline-code">adobe-uxp-plugin/manifest.json</code>, then click <em>Load</em> with
        Photoshop open.
      </>,
      <>
        <strong>Paste the credentials.</strong> Open <em>Plugins → PROOFLOCK</em> in Photoshop and paste the URL,
        issue key, and token above. The panel remembers them.
      </>,
      <>
        <strong>Send.</strong> Click <em>Send Active Document to Jira</em>. The document appears here as a new
        version and every Freeze-Magnet is checked again.
      </>
    ]
  }
} as const;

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
  '4. Then: Send Slack message / Send Microsoft Teams message / Send web request (Google Chat)',
  `   Message = ${RECIPE_MESSAGE}`
].join('\n');

type Feedback = { tone: 'success' | 'danger' | 'warning'; text: string } | null;

const PROVIDER_LABEL = { slack: 'Slack', teams: 'Teams', gchat: 'Google Chat' } as const;

/**
 * "Live Webhook Alerts" section.
 * The raw webhook URL is write-only: it goes to the backend once on save and the backend only
 * ever returns a masked copy. Settings are per Jira project (derived from the issue key).
 */
function WebhookAlerts({ issueKey, active }: { issueKey: string; active: boolean }) {
  const [settings, setSettings] = useState<WebhookConfigResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const applySettings = (res: WebhookConfigResponse) => {
    setSettings(res);
    setEnabled(res.configured ? res.enabled : true);
  };

  // Load once, the first time the Chat alerts tab becomes visible.
  useEffect(() => {
    if (!active || settings || loadError) return;
    let cancelled = false;
    (invoke('getWebhookConfig', { issueKey }) as Promise<WebhookConfigResponse>)
      .then((res) => {
        if (cancelled) return;
        if (res.ok === false) {
          setLoadError(res.error || 'Could not load webhook settings.');
          return;
        }
        applySettings(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(formatError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [active, settings, loadError, issueKey]);

  const disarmRemove = useCallback(() => setConfirmRemove(false), []);
  useAutoDisarm(confirmRemove, disarmRemove);

  // Shared wrapper: runs one resolver call with a busy flag and turns errors into inline feedback.
  const executeAction = async (kind: 'save' | 'test' | 'remove', fn: () => Promise<void>) => {
    setBusy(kind);
    setFeedback(null);
    try {
      await fn();
    } catch (err: unknown) {
      setFeedback({ tone: 'danger', text: formatError(err) });
    } finally {
      setBusy(null);
    }
  };

  const configured = Boolean(settings?.configured);
  const newUrl = urlInput.trim();
  // Save is useful when a new URL is typed, or when only the switch changed on an existing webhook.
  const canSave = newUrl.length > 0 || (configured && enabled !== settings?.enabled);

  const onSave = () =>
    executeAction('save', async () => {
      const res = (await invoke('saveWebhookConfig', {
        issueKey,
        ...(newUrl ? { url: newUrl } : {}),
        enabled
      })) as WebhookConfigResponse;
      if (res.ok === false) {
        setFeedback({ tone: 'danger', text: res.error || 'Could not save the webhook.' });
        return;
      }
      applySettings(res);
      setUrlInput('');
      setFeedback({
        tone: 'success',
        text: res.enabled
          ? 'Webhook saved. Blocked proofs in this project now send an alert.'
          : 'Webhook saved. Alerts are disabled until you switch them on.'
      });
    });

  const onTest = () =>
    executeAction('test', async () => {
      const res = (await invoke('sendTestWebhook', { issueKey })) as WebhookTestResponse;
      setFeedback(
        res.ok
          ? { tone: 'success', text: `Test alert delivered to ${res.provider ? PROVIDER_LABEL[res.provider] : 'the channel'}.` }
          : { tone: 'danger', text: res.error || `Test alert failed (HTTP ${res.status}).` }
      );
    });

  const onRemove = () => {
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setConfirmRemove(false);
    void executeAction('remove', async () => {
      const res = (await invoke('saveWebhookConfig', { issueKey, url: '' })) as WebhookConfigResponse;
      if (res.ok === false) {
        setFeedback({ tone: 'danger', text: res.error || 'Could not remove the webhook.' });
        return;
      }
      applySettings(res);
      setFeedback({ tone: 'success', text: 'Webhook removed. No more alerts are sent.' });
    });
  };

  return (
    <section className="webhook-section">
      <div className="webhook-head">
        <span className="webhook-title">
          <Webhook size={14} strokeWidth={1.75} />
          Live webhook alerts
        </span>
        {settings && (
          <Badge
            variant="light"
            radius="sm"
            color={configured ? (settings.enabled ? 'teal' : 'yellow') : 'gray'}
          >
            {configured
              ? `Configured (${settings.provider ? PROVIDER_LABEL[settings.provider] : 'Webhook'})${settings.enabled ? '' : ' - disabled'}`
              : 'Not configured'}
          </Badge>
        )}
      </div>
      <p className="panel-note webhook-note">
        Post to a Slack, Microsoft Teams, or Google Chat space when a proof in this project becomes blocked. Each
        new set of violations sends one alert.
      </p>

      {!settings && !loadError && (
        <div className="modal-state">
          <Loader size="sm" />
          <span>Loading webhook settings…</span>
        </div>
      )}
      {loadError && (
        <div className="callout danger">
          <AlertTriangle size={16} strokeWidth={1.75} />
          <div>
            <strong>Could not load webhook settings.</strong>
            <div>{loadError}</div>
            <Button size="xs" variant="default" mt={8} onClick={() => setLoadError(null)}>
              Try again
            </Button>
          </div>
        </div>
      )}

      {settings && (
        <>
          {configured && settings.maskedUrl && (
            <div>
              <span className="field-label">Current webhook</span>
              <div className="cred-row">
                <code className="cred-value" title={settings.maskedUrl}>
                  {settings.maskedUrl}
                </code>
              </div>
            </div>
          )}
          <TextInput
            size="sm"
            label={configured ? 'Replace webhook URL' : 'Webhook URL'}
            placeholder="https://hooks.slack.com/services/..., https://....webhook.office.com/... or https://chat.googleapis.com/v1/spaces/..."
            value={urlInput}
            onChange={(e) => setUrlInput(e.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
            classNames={{ label: 'field-label', input: 'webhook-input' }}
          />
          <div className="webhook-actions">
            <Switch
              size="sm"
              label="Send alerts"
              checked={enabled}
              onChange={(e) => setEnabled(e.currentTarget.checked)}
            />
            <div className="webhook-buttons">
              {configured && (
                <Button
                  size="compact-sm"
                  h={28}
                  variant={confirmRemove ? 'light' : 'default'}
                  color={confirmRemove ? 'red' : undefined}
                  loading={busy === 'remove'}
                  disabled={busy !== null && busy !== 'remove'}
                  leftSection={<Trash2 size={14} strokeWidth={1.75} />}
                  onClick={onRemove}
                >
                  {confirmRemove ? 'Confirm remove' : 'Remove'}
                </Button>
              )}
              <Button
                size="compact-sm"
                h={28}
                variant="default"
                loading={busy === 'test'}
                disabled={!configured || (busy !== null && busy !== 'test')}
                leftSection={<Send size={14} strokeWidth={1.75} />}
                onClick={onTest}
              >
                Send test alert
              </Button>
              <Button
                size="compact-sm"
                h={28}
                loading={busy === 'save'}
                disabled={!canSave || (busy !== null && busy !== 'save')}
                leftSection={<Save size={14} strokeWidth={1.75} />}
                onClick={onSave}
              >
                Save webhook
              </Button>
            </div>
          </div>
        </>
      )}

      {feedback && (
        <div className={`callout ${feedback.tone}`}>
          {feedback.tone === 'success' ? (
            <CheckCircle2 size={16} strokeWidth={1.75} />
          ) : (
            <AlertTriangle size={16} strokeWidth={1.75} />
          )}
          <div>{feedback.text}</div>
        </div>
      )}
    </section>
  );
}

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
  const [tab, setTab] = useState<string | null>('design');
  const [plugin, setPlugin] = useState<keyof typeof DESIGN_PLUGINS>('figma');
  const [config, setConfig] = useState<IngestConfigResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealToken, setRevealToken] = useState(false);
  // Rotating breaks every existing plugin / automation / CLI setup, so it needs a second click.
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [seedResult, setSeedResult] = useState<SeedConfluenceResponse | null>(null);

  // Calls the `getIngestConfig` resolver. `regenerate: true` issues a new per-issue token.
  const loadConfig = useCallback(
    async (regenerate = false) => {
      if (!regenerate) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = (await invoke('getIngestConfig', {
          issueKey,
          ...(regenerate ? { regenerate: true } : {})
        })) as IngestConfigResponse;
        if (res.ok === false) {
          const msg = res.error || (regenerate ? 'Could not rotate ingest token.' : 'Could not load connection details.');
          if (regenerate) {
            notify(msg, 'error');
          } else {
            setError(msg);
          }
          return false;
        }
        setConfig(res);
        return true;
      } catch (err: unknown) {
        const msg = formatError(err);
        if (regenerate) {
          notify(`Could not rotate ingest token: ${msg}`, 'error');
        } else {
          setError(msg);
        }
        return false;
      } finally {
        if (!regenerate) setLoading(false);
      }
    },
    [issueKey, notify]
  );

  useEffect(() => {
    if (!opened || config || loading || error) return;
    void loadConfig();
  }, [opened, config, loading, error, loadConfig]);

  const disarmRotate = useCallback(() => setConfirmRotate(false), []);
  useAutoDisarm(confirmRotate, disarmRotate);

  const onRotate = async () => {
    if (!confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    setConfirmRotate(false);
    setRotating(true);
    const ok = await loadConfig(true);
    setRotating(false);
    if (ok) notify('Ingest token rotated. Update the design plugins, automations, and scripts.', 'success');
  };

  // Calls the `seedConfluenceBrandGuide` resolver (no payload).
  const onSeedConfluence = async () => {
    setSeeding(true);
    try {
      const res = (await invoke('seedConfluenceBrandGuide')) as SeedConfluenceResponse;
      setSeedResult(res);
    } catch (err: unknown) {
      setSeedResult({ ok: false, error: formatError(err) });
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
      size={720}
      centered
      radius="lg"
      styles={{ content: { width: 720, maxWidth: '100%' } }}
      title={
        <span className="modal-title">
          <Plug size={16} strokeWidth={1.75} />
          Connect tools
          <span className="modal-title-meta">{issueKey}</span>
        </span>
      }
      classNames={{
        content: 'studio-modal',
        header: 'studio-modal-header',
        body: 'studio-modal-body'
      }}
    >
      <Tabs value={tab} onChange={setTab} classNames={{ list: 'connect-tabs', tab: 'connect-tab' }}>
        <Tabs.List>
          <Tabs.Tab value="design" leftSection={<Frame size={14} strokeWidth={1.75} />}>
            Design plugins
          </Tabs.Tab>
          <Tabs.Tab value="cloud" leftSection={<Cloud size={14} strokeWidth={1.75} />}>
            Cloud &amp; automation
          </Tabs.Tab>
          <Tabs.Tab value="alerts" leftSection={<MessageSquare size={14} strokeWidth={1.75} />}>
            Chat alerts
          </Tabs.Tab>
          <Tabs.Tab value="cli" leftSection={<Terminal size={14} strokeWidth={1.75} />}>
            Agency drop-in
          </Tabs.Tab>
          <Tabs.Tab value="confluence" leftSection={<BookOpen size={14} strokeWidth={1.75} />}>
            Brand guide
          </Tabs.Tab>
        </Tabs.List>

        {/* Tab 1: design plugins. Designers push frames / artboards in; the app makes no outbound calls. */}
        <Tabs.Panel value="design" className="connect-panel">
          <p className="panel-lead">
            <span className="tag-neutral">Inbound only</span>
            Designers push work from Figma or Photoshop into this work item. Both plugins post to the app's
            inbound web trigger, so no outbound connection is needed.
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
          <SegmentedControl
            fullWidth
            size="sm"
            value={plugin}
            onChange={(v) => setPlugin(v as keyof typeof DESIGN_PLUGINS)}
            data={[
              { value: 'figma', label: 'Figma Plugin' },
              { value: 'uxp', label: 'Adobe Photoshop UXP' }
            ]}
          />
          <p className="panel-note">
            Sends {DESIGN_PLUGINS[plugin].extracts}. Manifest:{' '}
            <code className="inline-code">{DESIGN_PLUGINS[plugin].manifest}</code>
          </p>
          <ol className="steps">
            {DESIGN_PLUGINS[plugin].steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </Tabs.Panel>

        {/* Tab 2: cloud storage and automation tools push raw file bytes, no OAuth needed. */}
        <Tabs.Panel value="cloud" className="connect-panel">
          <p className="panel-lead">
            <span className="tag-neutral">Zero OAuth</span>
            These tools push files straight into {issueKey} with one Raw Binary HTTP POST. Point any HTTP or
            webhook step at the request below.
          </p>
          <div className="connector-strip">
            {CLOUD_CONNECTORS.map((name) => (
              <Badge key={name} variant="default" radius="sm" tt="none" fw={500}>
                {name}
              </Badge>
            ))}
          </div>
          {credentialGate}
          {ready && (
            <>
              <Snippet
                title="HTTP request configuration"
                display={buildHttpConfig(url, tokenDisplay, issueKey)}
                value={buildHttpConfig(url, token, issueKey)}
                notify={notify}
              />
              <Snippet
                title="Binary curl"
                display={buildBinaryCurl(url, tokenDisplay, issueKey)}
                value={buildBinaryCurl(url, token, issueKey)}
                notify={notify}
              />
              <p className="panel-note">
                No base64 step. Set <code className="inline-code">Content-Type</code> to match the file. Copied
                values contain the real token. Treat it like a password.
              </p>
            </>
          )}
        </Tabs.Panel>

        {/* Tab 3: live webhook alerts, then the native Jira Automation recipe (no webhook needed). */}
        <Tabs.Panel value="alerts" className="connect-panel">
          <WebhookAlerts issueKey={issueKey} active={opened && tab === 'alerts'} />
          <div className="connect-divider">
            <span>Or use native Jira Automation, with no webhook</span>
          </div>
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
                  <span className="recipe-value">Send Slack message, Send Microsoft Teams message, or Send web request (Google Chat)</span>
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

        {/* Tab 4: curl snippet so external agencies can push files without a Jira seat. */}
        <Tabs.Panel value="cli" className="connect-panel">
          <p className="panel-lead">
            <span className="tag-neutral">Zero seats</span>
            External agencies and build scripts can push a PNG, JPG, WebP, or PDF into {issueKey} without a Jira
            seat. The file type comes from the file extension. Add copy text to{' '}
            <code className="inline-code">COPY_BLOCKS</code> to audit it with the file.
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
                Raw binary also works: send the file bytes with <code className="inline-code">--data-binary</code>,
                up to 3 MB, as shown in Cloud &amp; automation. The copied command contains the real token. Treat it
                like a password.
              </p>
            </>
          )}
        </Tabs.Panel>

        {/* Tab 5: Confluence brand guide that the Rovo auditor reads. */}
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
          <Snippet title="Confluence rule format" display={BRAND_RULES} value={BRAND_RULES} notify={notify} />
        </Tabs.Panel>
      </Tabs>
    </Modal>
  );
}
