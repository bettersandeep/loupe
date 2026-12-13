// Outbound Slack / Microsoft Teams / Google Chat webhook alerts.
//
// Storage layout (per Jira project):
//   - kvs secret  `webhook_url:<PROJECT>`  -> the raw webhook URL (encrypted at rest, never sent to browser).
//   - kvs value   `webhook_meta:<PROJECT>` -> { enabled, provider, maskedUrl } (safe to display).
import { fetch } from '@forge/api';
import { kvs } from '@forge/kvs';
import { validateWebhookUrl, maskWebhookUrl, buildAlertPayload } from './proofHelpers';

const SECRET_KEY = (projectKey) => `webhook_url:${projectKey}`;
const META_KEY = (projectKey) => `webhook_meta:${projectKey}`;
const PROVIDER_NAMES = { slack: 'Slack', teams: 'Teams', gchat: 'Google Chat' };

export async function getWebhookSettings(projectKey) {
  const meta = await kvs.get(META_KEY(projectKey));
  return {
    configured: Boolean(meta),
    enabled: Boolean(meta?.enabled),
    provider: meta?.provider || null,
    maskedUrl: meta?.maskedUrl || null
  };
}

export async function saveWebhookSettings(projectKey, { url, enabled } = {}) {
  if (url === '') {
    // Delete metadata first so a partial failure never leaves metadata pointing at a missing secret.
    await kvs.delete(META_KEY(projectKey));
    await kvs.deleteSecret(SECRET_KEY(projectKey));
    return {
      ok: true,
      configured: false,
      enabled: false,
      provider: null,
      maskedUrl: null
    };
  }

  if (url !== undefined) {
    const check = validateWebhookUrl(url);
    if (!check.ok) return { ok: false, error: check.error };
    const nextMeta = {
      enabled: enabled === undefined ? true : Boolean(enabled),
      provider: check.provider,
      maskedUrl: maskWebhookUrl(check.url)
    };
    await kvs.setSecret(SECRET_KEY(projectKey), check.url);
    await kvs.set(META_KEY(projectKey), nextMeta);
    return { ok: true, configured: true, ...nextMeta };
  }

  const meta = await kvs.get(META_KEY(projectKey));
  if (!meta) return { ok: false, error: 'No webhook URL is configured for this project.' };
  const nextMeta = { ...meta, enabled: Boolean(enabled) };
  await kvs.set(META_KEY(projectKey), nextMeta);
  return {
    ok: true,
    configured: true,
    enabled: nextMeta.enabled,
    provider: nextMeta.provider || null,
    maskedUrl: nextMeta.maskedUrl || null
  };
}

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
