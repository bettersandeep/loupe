// Outbound Slack / Microsoft Teams / Google Chat webhook alerts.
//
// Storage layout (per Jira project):
//   - kvs secret  `webhook_url:<PROJECT>`  -> the raw webhook URL. Secrets are encrypted at rest
//                                             and this value is NEVER sent back to the browser.
//   - kvs value   `webhook_meta:<PROJECT>` -> { enabled, provider, maskedUrl } (safe to display).
//
// Outbound calls go through Forge's `fetch`, which only reaches hosts allowlisted under
// permissions.external.fetch.backend in manifest.yml (Slack, Teams, and Google Chat hosts only).
import { fetch } from '@forge/api';
import { kvs } from '@forge/kvs';
import { validateWebhookUrl, maskWebhookUrl, buildAlertPayload } from './proofHelpers';

const SECRET_KEY = (projectKey) => `webhook_url:${projectKey}`;
const META_KEY = (projectKey) => `webhook_meta:${projectKey}`;
const PROVIDER_NAMES = { slack: 'Slack', teams: 'Teams', gchat: 'Google Chat' };

/** Display-safe webhook settings for a project. Never includes the raw URL. */
export async function getWebhookSettings(projectKey) {
  const meta = await kvs.get(META_KEY(projectKey));
  return {
    configured: Boolean(meta),
    enabled: Boolean(meta?.enabled),
    provider: meta?.provider || null,
    maskedUrl: meta?.maskedUrl || null
  };
}

/**
 * Saves webhook settings for a project.
 *   - url: '' -> removes the webhook completely.
 *   - url: '<https url>' -> validates and stores a new webhook (enabled defaults to true).
 *   - url omitted -> only toggles `enabled` on the existing webhook.
 * Returns { ok: true, ...settings } or { ok: false, error } for invalid input.
 */
export async function saveWebhookSettings(projectKey, { url, enabled } = {}) {
  if (url === '') {
    await kvs.deleteSecret(SECRET_KEY(projectKey));
    await kvs.delete(META_KEY(projectKey));
    return { ok: true, ...(await getWebhookSettings(projectKey)) };
  }

  if (url !== undefined) {
    const check = validateWebhookUrl(url);
    if (!check.ok) return { ok: false, error: check.error };
    await kvs.setSecret(SECRET_KEY(projectKey), check.url);
    await kvs.set(META_KEY(projectKey), {
      enabled: enabled === undefined ? true : Boolean(enabled),
      provider: check.provider,
      maskedUrl: maskWebhookUrl(check.url)
    });
    return { ok: true, ...(await getWebhookSettings(projectKey)) };
  }

  const meta = await kvs.get(META_KEY(projectKey));
  if (!meta) return { ok: false, error: 'No webhook URL is configured for this project.' };
  await kvs.set(META_KEY(projectKey), { ...meta, enabled: Boolean(enabled) });
  return { ok: true, ...(await getWebhookSettings(projectKey)) };
}

/**
 * Sends one gate alert to the project's webhook.
 * Real alerts only go out when the webhook is enabled; test alerts (isTest) go out either way
 * so admins can verify a URL before they switch it on.
 * Always resolves to { ok, status, provider, error? } and never throws.
 */
export async function dispatchAlert(
  projectKey,
  { issueKey, summary, gate, violatedZones, siteUrl, isTest = false } = {}
) {
  let provider = null;
  try {
    const meta = await kvs.get(META_KEY(projectKey));
    const url = await kvs.getSecret(SECRET_KEY(projectKey));
    if (!meta || !url) {
      return { ok: false, status: 0, provider, error: 'No webhook URL is configured for this project.' };
    }
    if (!meta.enabled && !isTest) {
      return { ok: false, status: 0, provider: meta.provider, error: 'Webhook alerts are disabled.' };
    }

    // Validate again before every call (defense in depth against tampered storage).
    const check = validateWebhookUrl(url);
    if (!check.ok) return { ok: false, status: 0, provider, error: check.error };
    provider = check.provider;

    const payload = buildAlertPayload({ provider, issueKey, summary, gate, violatedZones, siteUrl, isTest });
    const res = await fetch(check.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      return {
        ok: false,
        status: res.status,
        provider,
        error: `${PROVIDER_NAMES[provider] || provider} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`
      };
    }
    return { ok: true, status: res.status, provider };
  } catch (err) {
    return { ok: false, status: 0, provider, error: err?.message || String(err) };
  }
}
