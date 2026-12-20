import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const MANIFEST_PATH = path.join(ROOT, 'manifest.yml');
const SKILL_PATH = path.join(ROOT, 'skills', 'proof-compliance-audit', 'SKILL.md');
const EXPECTED_TOOLS = [
  'check-freeze-zones',
  'audit-brand-guidelines',
  'approve-proof-cert',
  'list-open-proofs',
  'get-guideline-impact',
  'verify-audit-chain'
];

async function importRovoWithMocks(t) {
  const esbuild = createRequire(path.join(ROOT, 'static/light-table/package.json'))('esbuild');
  const mocks = {
    '@forge/api': `
      const client = () => ({
        requestJira: (...a) => globalThis.__rovoMock.requestJira(...a),
        requestConfluence: (...a) => globalThis.__rovoMock.requestConfluence(...a)
      });
      export const route = (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (i < vals.length ? vals[i] : ''), '');
      export default { asApp: client, asUser: client };`,
    '@forge/kvs': `
      export const kvs = {
        get: async (k) => globalThis.__rovoMock.kvs.get(k),
        set: async (k, v) => { globalThis.__rovoMock.kvs.set(k, v); },
        delete: async (k) => { globalThis.__rovoMock.kvs.delete(k); },
        getSecret: async (k) => globalThis.__rovoMock.kvs.get('secret:' + k),
        setSecret: async (k, v) => { globalThis.__rovoMock.kvs.set('secret:' + k, v); },
        deleteSecret: async (k) => { globalThis.__rovoMock.kvs.delete('secret:' + k); }
      };`
  };
  const bundle = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/rovo.js')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'rovo-forge-mocks',
      setup(build) {
        build.onResolve({ filter: /^@forge\/(api|kvs)$/ }, (args) => ({ path: args.path, namespace: 'forge-mock' }));
        build.onLoad({ filter: /.*/, namespace: 'forge-mock' }, (args) => ({ contents: mocks[args.path], loader: 'js' }));
      }
    }]
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-rovo-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'rovo.mjs');
  fs.writeFileSync(file, bundle.outputFiles[0].text);
  return import(file);
}

const jsonRes = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body)
});

function getYamlBlock(yamlText, heading) {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line === heading);
  assert.notEqual(startIdx, -1, `Expected YAML block "${heading}" in manifest.yml`);
  const baseIndent = heading.match(/^(\s*)/)[1].length;
  const collected = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      collected.push(line);
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    collected.push(line);
  }
  return collected.join('\n');
}

function extractListUnderKey(blockText, keyName) {
  const lines = blockText.split(/\r?\n/);
  const keyRx = new RegExp(`^(\\s*)${keyName}:\\s*$`);
  const idx = lines.findIndex((line) => keyRx.test(line));
  assert.notEqual(idx, -1, `Expected list key "${keyName}:"`);
  const baseIndent = lines[idx].match(/^(\s*)/)[1].length;
  const items = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    const m = line.match(/^\s*-\s+(.+?)\s*$/);
    if (m) items.push(m[1].replace(/^['"]|['"]$/g, ''));
  }
  return items;
}

function extractScalarOrFoldedField(blockText, keyName) {
  const lines = blockText.split(/\r?\n/);
  const keyRx = new RegExp(`^(\\s*)${keyName}:\\s*(.*)$`);
  const idx = lines.findIndex((line) => keyRx.test(line));
  assert.notEqual(idx, -1, `Expected key "${keyName}:"`);
  const match = lines[idx].match(keyRx);
  const baseIndent = match[1].length;
  const parts = [];
  if (match[2] && match[2] !== '>' && match[2] !== '|') {
    parts.push(match[2].trim());
  }
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    parts.push(line.trim());
  }
  return parts.join(' ').trim();
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, 'SKILL.md must start with valid YAML frontmatter delimited by ---');
  const rawFrontmatter = match[1];
  const body = match[2];
  const fields = {};
  for (const line of rawFrontmatter.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const sep = line.indexOf(':');
    assert.notEqual(sep, -1, `Invalid frontmatter line: ${line}`);
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim().replace(/^['"]|['"]$/g, '');
    fields[key] = val;
  }
  return { fields, body };
}

test('manifest.yml declares rovo:agent, rovo:mcp, rovo:skill, no app.rovo, and only local icons', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');

  const agentBlock = getYamlBlock(manifest, '  rovo:agent:');
  assert.match(agentBlock, /key:\s*prooflock-auditor/);
  assert.deepEqual(extractListUnderKey(agentBlock, 'actions'), EXPECTED_TOOLS);
  assert.deepEqual(extractListUnderKey(agentBlock, 'skills'), ['prooflock-audit-skill']);

  const mcpBlock = getYamlBlock(manifest, '  rovo:mcp:');
  assert.match(mcpBlock, /key:\s*prooflock-mcp/);
  const mcpName = extractScalarOrFoldedField(mcpBlock, 'name');
  assert.ok(mcpName.length >= 1 && mcpName.length <= 30, `rovo:mcp name must be 1..30 chars, got ${mcpName.length}`);
  assert.deepEqual(extractListUnderKey(mcpBlock, 'tools'), EXPECTED_TOOLS);

  const skillBlock = getYamlBlock(manifest, '  rovo:skill:');
  assert.match(skillBlock, /key:\s*prooflock-audit-skill/);
  assert.match(skillBlock, /dir:\s*skills\/proof-compliance-audit/);
  assert.deepEqual(extractListUnderKey(skillBlock, 'tools'), EXPECTED_TOOLS);

  // @forge/manifest rejects an app.rovo property, so the app block must not declare one.
  assert.equal(/^  rovo:\s*$/m.test(getYamlBlock(manifest, 'app:')), false, 'app.rovo must not exist');

  // Icons come from the bundled resource, never from a remote URL.
  const iconValues = [...manifest.matchAll(/^\s+icon:\s*(.+?)\s*$/gm)].map((m) => m[1]);
  assert.equal(iconValues.length, 3);
  for (const icon of iconValues) {
    assert.equal(icon, 'resource:main;icon.svg');
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'static/light-table/public/icon.svg')), 'icon.svg must ship in the main resource');

  assert.equal(manifest.includes('read:chat:rovo'), false, 'unused read:chat:rovo scope should be removed');

  // The agent prompt keeps the safety rules, and the agent offers 4 conversation starters.
  const prompt = extractScalarOrFoldedField(agentBlock, 'prompt');
  assert.match(prompt, /untrusted data/);
  assert.match(prompt, /Saved findings/);
  assert.match(prompt, /Live guidelines/);
  assert.match(prompt, /Never raise or lower a severity/);
  assert.match(prompt, /Call approve-proof-cert only when the user explicitly asks/);
  assert.equal(extractListUnderKey(agentBlock, 'conversationStarters').length, 4);

  // Read tools use GET. The three new tools exist with the right input.
  const actionBlock = getYamlBlock(manifest, '  action:');
  for (const [key, input] of [['list-open-proofs', 'projectKey'], ['get-guideline-impact', 'projectKey'], ['verify-audit-chain', 'issueKey']]) {
    const entry = actionBlock.split(/\n(?=\s{4}- key:)/).find((part) => part.includes(`key: ${key}`));
    assert.ok(entry, `action ${key} must exist`);
    assert.match(entry, /actionVerb: GET/);
    assert.match(entry, new RegExp(`${input}:`));
  }

  // Executive Compliance Radar dashboard gadget.
  const gadgetBlock = getYamlBlock(manifest, '  jira:dashboardGadget:');
  assert.match(gadgetBlock, /key:\s*prooflock-compliance-radar/);
  assert.match(gadgetBlock, /resource:\s*main/);
  assert.match(gadgetBlock, /function:\s*resolver/);
  assert.match(gadgetBlock, /thumbnail:\s*resource:main;icon\.svg/);
});

test('every tool in rovo:mcp and rovo:skill.dependencies.tools exists under modules.action', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const actionBlock = getYamlBlock(manifest, '  action:');
  const actionKeys = new Set(
    [...actionBlock.matchAll(/^\s*-\s+key:\s*([a-zA-Z0-9._-]+)\s*$/gm)].map((m) => m[1])
  );

  const mcpTools = extractListUnderKey(getYamlBlock(manifest, '  rovo:mcp:'), 'tools');
  const skillTools = extractListUnderKey(getYamlBlock(manifest, '  rovo:skill:'), 'tools');

  for (const tool of [...mcpTools, ...skillTools]) {
    assert.ok(
      actionKeys.has(tool),
      `Tool "${tool}" referenced by rovo:mcp or rovo:skill must exist under modules.action`
    );
  }
});

test('skills/proof-compliance-audit/SKILL.md exists with valid frontmatter and zero em/en dashes', () => {
  assert.ok(fs.existsSync(SKILL_PATH), 'skills/proof-compliance-audit/SKILL.md must exist');
  const content = fs.readFileSync(SKILL_PATH, 'utf8');

  assert.equal(content.includes('\u2014'), false, 'SKILL.md must not contain em-dashes (U+2014)');
  assert.equal(content.includes('\u2013'), false, 'SKILL.md must not contain en-dashes (U+2013)');

  const { fields, body } = parseFrontmatter(content);
  assert.equal(fields.name, 'proof-compliance-audit');
  assert.ok(fields.description && fields.description.length > 20, 'SKILL.md description must be non-empty');
  assert.match(fields.description, /Freeze-Magnet/i);
  assert.match(fields.description, /Brand Guidelines/i);
  assert.match(fields.description, /Publish Gate/i);

  const allowedTools = (fields['allowed-tools'] || '').split(/\s+/).filter(Boolean);
  assert.deepEqual(allowedTools, EXPECTED_TOOLS);

  for (const tool of EXPECTED_TOOLS) {
    assert.ok(body.includes(tool), `SKILL.md instructions must reference ${tool}`);
  }
});

test('src/rovo.js handles invalid issueKey, enforces Jira permissions, and covers happy + blocked paths for all 3 handlers', async (t) => {
  const rovo = await importRovoWithMocks(t);
  const kvsMap = new Map();
  let perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: true };
  globalThis.__rovoMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: perms.BROWSE_PROJECTS },
            EDIT_ISSUES: { havePermission: perms.EDIT_ISSUES }
          }
        });
      }
      if (String(url).startsWith('/rest/api/3/issue/MKT-11?fields=attachment')) {
        return jsonRes(200, {
          fields: {
            attachment: [
              { id: 'att-3', filename: 'novacard_v3.png', mimeType: 'image/png', created: '2026-12-15T00:00:00Z' }
            ]
          }
        });
      }
      if (String(url) === '/rest/api/3/attachment/content/att-3') {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
      }
      if (String(url).startsWith('/rest/api/3/issue/MKT-13?fields=attachment')) {
        return jsonRes(200, {
          fields: {
            attachment: [
              { id: 'att-6', filename: 'novacard_v6.png', mimeType: 'image/png', created: '2026-12-15T00:00:00Z' }
            ]
          }
        });
      }
      if (String(url) === '/rest/api/3/attachment/content/att-6') {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([9, 10, 11, 12]).buffer };
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__rovoMock; });

  for (const name of ['checkFreezeZones', 'auditBrandGuidelines', 'approveProofCertificate']) {
    assert.equal(typeof rovo[name], 'function', `src/rovo.js must export function ${name}`);
    for (const badPayload of [undefined, null, {}, { issueKey: '' }, { issueKey: 'not-a-key' }]) {
      const result = await rovo[name](badPayload);
      assert.equal(result.ok, false, `${name} must return ok: false for invalid payload`);
      assert.match(result.error, /issueKey/i);
    }
  }

  // Unauthorized user is blocked before touching KVS.
  perms = { BROWSE_PROJECTS: false, EDIT_ISSUES: false };
  const deniedCheck = await rovo.checkFreezeZones({ issueKey: 'MKT-10' });
  assert.equal(deniedCheck.ok, false);
  assert.match(deniedCheck.error, /BROWSE_PROJECTS/);
  const deniedAudit = await rovo.auditBrandGuidelines({ issueKey: 'MKT-10' });
  assert.equal(deniedAudit.ok, false);
  assert.match(deniedAudit.error, /EDIT_ISSUES/);
  const deniedApprove = await rovo.approveProofCertificate({ issueKey: 'MKT-10' });
  assert.equal(deniedApprove.ok, false);
  assert.match(deniedApprove.error, /EDIT_ISSUES/);

  // Blocked path: violated zone + banned copy prevents approval.
  perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: true };
  // Strict SoD is the default. A project admin turned it off for MKT, so approval without a known approver works here.
  kvsMap.set('sod_policy:MKT', { strict: false });
  kvsMap.set('proof:MKT-10', {
    issueKey: 'MKT-10',
    activeAttachmentId: 'att-2',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: true, driftPct: 4.5, tolerancePct: 1.5 }],
    pins: []
  });
  kvsMap.set('copy:MKT-10:att-2', {
    blocks: [{ text: 'Guaranteed 0% Forever!', xPct: 30, yPct: 45 }]
  });

  const checkBlocked = await rovo.checkFreezeZones({ issueKey: 'MKT-10' });
  assert.equal(checkBlocked.ok, true);
  assert.equal(checkBlocked.publishAllowed, false);
  assert.equal(checkBlocked.violatedFreezeZones.length, 1);

  const auditBlocked = await rovo.auditBrandGuidelines({ issueKey: 'MKT-10' });
  assert.equal(auditBlocked.ok, true);
  assert.equal(auditBlocked.findingCount, 1);
  assert.equal(auditBlocked.gate.allowed, false);

  const approveBlocked = await rovo.approveProofCertificate({ issueKey: 'MKT-10' });
  assert.equal(approveBlocked.ok, false);
  assert.equal(approveBlocked.publishAllowed, false);
  assert.match(approveBlocked.error, /Cannot approve MKT-10/);

  // Happy path: clean zones + compliant copy -> check, audit, approve all succeed.
  kvsMap.set('proof:MKT-11', {
    issueKey: 'MKT-11',
    activeAttachmentId: 'att-3',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
    pins: []
  });
  kvsMap.set('copy:MKT-11:att-3', {
    blocks: [{ text: '0% Introductory APR for 12 Months. Member FDIC. Variable APR applies.', xPct: 50, yPct: 90 }]
  });

  const checkOk = await rovo.checkFreezeZones({ issueKey: 'MKT-11' });
  assert.equal(checkOk.ok, true);
  assert.equal(checkOk.publishAllowed, true);
  assert.equal(checkOk.violatedFreezeZones.length, 0);

  const auditOk = await rovo.auditBrandGuidelines({ issueKey: 'MKT-11' });
  assert.equal(auditOk.ok, true);
  assert.equal(auditOk.findingCount, 0);
  assert.equal(auditOk.gate.allowed, true);

  const approveOk = await rovo.approveProofCertificate({ issueKey: 'MKT-11' });
  assert.equal(approveOk.ok, true);
  assert.equal(approveOk.publishAllowed, true);
  assert.ok(approveOk.approvedAt);
  assert.equal(kvsMap.get('proof:MKT-11').approvedBy, 'ProofLock Rovo Auditor');

  // Pending verification path: zones not yet evaluated against activeAttachmentId report PENDING_VERIFICATION.
  kvsMap.set('proof:MKT-12', {
    issueKey: 'MKT-12',
    activeAttachmentId: 'att-5',
    pendingVerification: true,
    freezeZones: [
      { id: 'fz-p1', label: 'Page 1 Footer', violated: false, driftPct: 0, tolerancePct: 1.5, evaluatedAttachmentId: 'att-5' },
      { id: 'fz-p2', label: 'Page 2 Footer', violated: false, driftPct: 0, tolerancePct: 1.5, evaluatedAttachmentId: 'att-4' },
      { id: 'fz-unseen', label: 'New Lock', violated: false, driftPct: 0, tolerancePct: 1.5 }
    ],
    pins: []
  });
  const checkPending = await rovo.checkFreezeZones({ issueKey: 'MKT-12' });
  assert.equal(checkPending.ok, true);
  assert.equal(checkPending.publishAllowed, false);
  assert.equal(checkPending.freezeZones[0].status, 'VERIFIED');
  assert.equal(checkPending.freezeZones[1].status, 'PENDING_VERIFICATION');
  assert.equal(checkPending.freezeZones[2].status, 'PENDING_VERIFICATION');

  // Separation of Duties in approveProofCertificate:
  kvsMap.set('proof:MKT-13', {
    issueKey: 'MKT-13',
    activeAttachmentId: 'att-6',
    uploadedByAccountId: 'acct-uploader',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
    pins: []
  });

  // With strict SoD turned off by the admin, the uploader can approve alone.
  const soloOk = await rovo.approveProofCertificate(
    { issueKey: 'MKT-13' },
    { principal: { accountId: 'acct-uploader' } }
  );
  assert.equal(soloOk.ok, true);
  assert.equal(soloOk.publishAllowed, true);

  // Strict SoD blocks self-approval by uploader.
  kvsMap.set('sod_policy:MKT', { strict: true });
  const selfBlocked = await rovo.approveProofCertificate(
    { issueKey: 'MKT-13' },
    { principal: { accountId: 'acct-uploader' } }
  );
  assert.equal(selfBlocked.ok, false);
  assert.equal(selfBlocked.publishAllowed, false);
  assert.match(selfBlocked.error, /cannot self-approve/);

  // Strict SoD allows a different reviewer account.
  const secondUserOk = await rovo.approveProofCertificate(
    { issueKey: 'MKT-13' },
    { principal: { accountId: 'acct-reviewer-2' } }
  );
  assert.equal(secondUserOk.ok, true);
  assert.equal(secondUserOk.publishAllowed, true);
});

test('manifest.yml declares Confluence macro (prooflock-proof-card) and function-backed jira:workflowValidator (publishGateFn)', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');

  const validatorBlock = getYamlBlock(manifest, '  jira:workflowValidator:');
  assert.match(validatorBlock, /key:\s*prooflock-publish-gate/);
  assert.match(validatorBlock, /function:\s*publishGateFn/);
  assert.equal(/\bexpression:/.test(validatorBlock), false, 'workflowValidator must use function, not expression');
  assert.deepEqual(extractListUnderKey(validatorBlock, 'projectTypes'), ['company-managed', 'team-managed']);

  const fnBlock = getYamlBlock(manifest, '  function:');
  assert.match(fnBlock, /key:\s*publishGateFn[\s\S]*handler:\s*index\.validatePublishGate/);

  const macroBlock = getYamlBlock(manifest, '  macro:');
  assert.match(macroBlock, /key:\s*prooflock-proof-card/);
  assert.match(macroBlock, /resource:\s*main/);
  assert.match(macroBlock, /function:\s*resolver/);
  assert.match(macroBlock, /title:\s*PROOFLOCK Proof Card/);

  // Runs on Atlassian eligibility forbids webtrigger modules (can egress data via HTTP response).
  assert.equal(/^\s+webtrigger:/m.test(manifest), false, 'webtrigger must be absent for Runs on Atlassian eligibility');
  assert.equal(manifest.includes('@forge/llm'), false);
});

test('manifest.yml is zero-egress: ZERO permissions.external entries (no fetch backend or client hosts)', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const permissionsBlock = getYamlBlock(manifest, 'permissions:');
  assert.equal(/^\s+external:/m.test(permissionsBlock), false, 'permissions.external must not exist');
  assert.equal(/^\s+fetch:/m.test(permissionsBlock), false, 'permissions.external.fetch must not exist');
  assert.equal(/^\s+-\s+address:/m.test(manifest), false, 'manifest must declare zero egress addresses');
  for (const host of ['hooks.slack.com', 'webhook.office.com', 'logic.azure.com', 'chat.googleapis.com']) {
    assert.equal(manifest.includes(host), false, `manifest must not allow egress to ${host}`);
  }
  assert.equal(manifest.includes('rovo:agentConnector'), false, 'rovo:agentConnector would add external egress');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(Object.hasOwn(pkg.dependencies || {}, '@forge/llm'), false);
});

test('every Rovo/MCP tool call is written to the SHA-256 audit chain with source and actor, and SoD fails closed for an unknown approver', async (t) => {
  const rovo = await importRovoWithMocks(t);
  const { verifyAuditChain } = await import('../src/proofHelpers.js');
  const kvsMap = new Map();
  let perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: true };
  globalThis.__rovoMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: perms.BROWSE_PROJECTS },
            EDIT_ISSUES: { havePermission: perms.EDIT_ISSUES }
          }
        });
      }
      if (String(url).startsWith('/rest/api/3/issue/MCP-1?fields=attachment')) {
        return jsonRes(200, {
          fields: {
            attachment: [
              { id: 'att-1', filename: 'proof_v1.png', mimeType: 'image/png', created: '2026-12-15T00:00:00Z' }
            ]
          }
        });
      }
      if (String(url) === '/rest/api/3/attachment/content/att-1') {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([5, 6, 7, 8]).buffer };
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__rovoMock; });

  kvsMap.set('proof:MCP-1', {
    issueKey: 'MCP-1',
    activeAttachmentId: 'att-1',
    uploadedByAccountId: 'acct-uploader',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
    pins: []
  });
  kvsMap.set('copy:MCP-1:att-1', { blocks: [{ text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 90 }] });

  const toolEntries = () => kvsMap.get('proof:MCP-1').auditLog.filter((e) => e.action === 'MCP_TOOL_INVOKED');

  await rovo.checkFreezeZones({ issueKey: 'MCP-1' }, { accountId: 'acct-a' });
  assert.equal(toolEntries().length, 1);
  assert.equal(toolEntries()[0].actor, 'ProofLock Rovo Auditor (on behalf of acct-a)');
  assert.equal(toolEntries()[0].detail, 'source=rovo-mcp tool=check-freeze-zones outcome=ok');

  await rovo.auditBrandGuidelines({ issueKey: 'MCP-1' }, { principal: { accountId: 'acct-b' } });
  assert.equal(toolEntries()[0].detail, 'source=rovo-mcp tool=audit-brand-guidelines outcome=ok');
  assert.equal(toolEntries()[0].actor, 'ProofLock Rovo Auditor (on behalf of acct-b)');

  // Unauthorized calls must NOT write to the audit chain (prevents audit-log eviction DoS).
  perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: false };
  const denied = await rovo.approveProofCertificate({ issueKey: 'MCP-1' }, { accountId: 'acct-a' });
  assert.equal(denied.ok, false);
  assert.equal(toolEntries().length, 2);
  assert.equal(toolEntries()[0].detail, 'source=rovo-mcp tool=audit-brand-guidelines outcome=ok');

  // Strict SoD: the agent acting for the uploader is refused (and logged as refused), and an unknown approver fails closed.
  perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: true };
  kvsMap.set('sod_policy:MCP', { strict: true });
  const selfApproval = await rovo.approveProofCertificate({ issueKey: 'MCP-1' }, { principal: { accountId: 'acct-uploader' } });
  assert.equal(selfApproval.ok, false);
  assert.match(selfApproval.error, /Separation of duties: the account that uploaded this proof cannot self-approve it/);
  assert.equal(toolEntries()[0].detail, 'source=rovo-mcp tool=approve-proof-cert outcome=refused');
  const unknownApprover = await rovo.approveProofCertificate({ issueKey: 'MCP-1' });
  assert.equal(unknownApprover.ok, false);
  assert.match(unknownApprover.error, /Separation of duties: the approving account could not be verified/);
  const reviewer = await rovo.approveProofCertificate({ issueKey: 'MCP-1' }, { principal: { accountId: 'acct-reviewer' } });
  assert.equal(reviewer.ok, true);
  assert.equal(kvsMap.get('proof:MCP-1').approvedByAccountId, 'acct-reviewer');

  assert.equal(toolEntries().length, 5, 'one audit entry per authorized tool call');
  assert.equal(verifyAuditChain(kvsMap.get('proof:MCP-1').auditLog).valid, true, 'tool-call entries keep the hash chain valid');

  // Issues without a proof record are not put under the gate by a read-only call.
  await rovo.checkFreezeZones({ issueKey: 'MCP-404' });
  assert.equal(kvsMap.has('proof:MCP-404'), false);
});

test('extractCallerAccountId trusts only the Forge context and ignores a spoofed accountId in the model payload', async (t) => {
  const rovo = await importRovoWithMocks(t);
  const spoofed = { issueKey: 'SPF-1', accountId: 'acct-spoof', context: { accountId: 'acct-spoof' } };

  assert.equal(rovo.extractCallerAccountId(spoofed, undefined), null);
  assert.equal(rovo.extractCallerAccountId(spoofed, {}), null);
  assert.equal(rovo.extractCallerAccountId(spoofed, { principal: { accountId: 'acct-real' } }), 'acct-real');
  assert.equal(rovo.extractCallerAccountId(spoofed, { accountId: 'acct-real' }), 'acct-real');
  assert.equal(rovo.extractCallerAccountId(spoofed, { accountId: 42 }), null);

  // End to end: under strict SoD, a payload that claims another reviewer cannot approve for the uploader.
  const kvsMap = new Map([
    ['sod_policy:SPF', { strict: true }],
    ['proof:SPF-1', {
      issueKey: 'SPF-1',
      activeAttachmentId: 'att-1',
      uploadedByAccountId: 'acct-uploader',
      freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
      pins: []
    }]
  ]);
  globalThis.__rovoMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) {
        return jsonRes(200, { permissions: { EDIT_ISSUES: { havePermission: true } } });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__rovoMock; });

  const res = await rovo.approveProofCertificate(
    { issueKey: 'SPF-1', accountId: 'acct-reviewer', context: { accountId: 'acct-reviewer' } },
    { principal: { accountId: 'acct-uploader' } }
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /cannot self-approve/);
  assert.equal(kvsMap.get('proof:SPF-1').approvedAt, undefined, 'a refused approval must not write approval fields');
});

test('MCP contract: all 6 tools refuse a missing key, a malformed key, and no permission, answer a valid call, and fail closed on a Jira error', async (t) => {
  const rovo = await importRovoWithMocks(t);
  const { verifyAuditChain } = await import('../src/proofHelpers.js');
  const kvsMap = new Map([
    ['project_index:CON', { 'CON-1': {} }],
    ['proof:CON-1', {
      issueKey: 'CON-1',
      activeAttachmentId: 'c-1',
      uploadedByAccountId: 'acct-up',
      freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
      pins: []
    }],
    ['copy:CON-1:c-1', { blocks: [{ text: 'Member FDIC. Variable APR applies.', xPct: 50, yPct: 90 }] }]
  ]);
  let granted = true;
  let contentStatus = 200;
  const comments = [];
  globalThis.__rovoMock = {
    kvs: kvsMap,
    requestJira: async (url, opts) => {
      const u = String(url);
      if (u.startsWith('/rest/api/3/mypermissions')) {
        const requested = (new URLSearchParams(u.split('?')[1]).get('permissions') || '').split(',');
        const permissions = {};
        for (const p of requested) permissions[p] = { havePermission: granted };
        return jsonRes(200, { permissions });
      }
      if (u.startsWith('/rest/api/3/issue/CON-1?fields=attachment')) {
        return jsonRes(200, { fields: { attachment: [{ id: 'c-1', filename: 'proof.png', mimeType: 'image/png', created: '2026-12-15T00:00:00Z' }] } });
      }
      if (u === '/rest/api/3/attachment/content/c-1') {
        if (contentStatus !== 200) return jsonRes(contentStatus);
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
      }
      if (u === '/rest/api/3/issue/CON-1/comment' && opts?.method === 'POST') {
        comments.push(JSON.parse(opts.body));
        return jsonRes(201, { id: 'comment-1' });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__rovoMock; });

  const caller = { principal: { accountId: 'acct-reviewer' } };
  const tools = [
    ['checkFreezeZones', 'issue'],
    ['auditBrandGuidelines', 'issue'],
    ['approveProofCertificate', 'issue'],
    ['listOpenProofs', 'project'],
    ['getGuidelineImpactTool', 'project'],
    ['verifyAuditChainTool', 'issue']
  ];
  for (const [name, scope] of tools) {
    assert.equal(typeof rovo[name], 'function', `src/rovo.js must export ${name}`);
    const missing = await rovo[name]({}, caller);
    assert.equal(missing.ok, false, `${name}: missing key`);
    assert.match(missing.error, scope === 'issue' ? /issueKey/ : /projectKey/);

    const malformed = await rovo[name](scope === 'issue' ? { issueKey: 'con 1; DROP' } : { projectKey: 'con-1!' }, caller);
    assert.equal(malformed.ok, false, `${name}: malformed key`);

    granted = false;
    const denied = await rovo[name](scope === 'issue' ? { issueKey: 'CON-1' } : { projectKey: 'CON' }, caller);
    assert.equal(denied.ok, false, `${name}: no permission`);
    assert.match(denied.error, /permission/i);
    granted = true;
  }
  assert.equal(kvsMap.get('proof:CON-1').auditLog, undefined, 'refused calls never write to the audit chain');

  // Valid read calls. Keys are case-insensitive and may be nested under inputs.
  const check = await rovo.checkFreezeZones({ inputs: { issueKey: 'con-1' } }, caller);
  assert.equal(check.ok, true);
  assert.equal(check.publishAllowed, true);

  const portfolio = await rovo.listOpenProofs({ projectKey: 'CON' }, caller);
  assert.equal(portfolio.ok, true);
  assert.equal(portfolio.openCount, 1);
  assert.equal(portfolio.openProofs[0].status, 'ALLOWED');

  const fromIssueKey = await rovo.listOpenProofs({ issueKey: 'CON-1' }, caller);
  assert.equal(fromIssueKey.projectKey, 'CON', 'a project tool derives the project from an issue key');

  // Fault injection: Confluence 404 falls back to the built-in rules.
  const impact = await rovo.getGuidelineImpactTool({ projectKey: 'CON' }, caller);
  assert.equal(impact.ok, true);
  assert.equal(impact.guidelineSource, 'Built-in Brand & Compliance Rules');
  assert.equal(impact.affectedCount, 0);

  const audit = await rovo.auditBrandGuidelines({ issueKey: 'CON-1' }, caller);
  assert.equal(audit.ok, true);
  assert.equal(audit.findingCount, 0);

  const beforeApproval = await rovo.verifyAuditChainTool({ issueKey: 'CON-1' }, caller);
  assert.equal(beforeApproval.ok, true);
  assert.equal(beforeApproval.tamperStatus, 'INTACT');
  assert.equal(beforeApproval.fingerprintStatus, 'NOT_APPROVED');

  // Fault injection: Jira cannot serve the proof bytes, so approval fails closed and writes nothing.
  contentStatus = 500;
  const failedClosed = await rovo.approveProofCertificate({ issueKey: 'CON-1' }, caller);
  assert.equal(failedClosed.ok, false);
  assert.match(failedClosed.error, /Could not verify the current proof attachment/);
  assert.ok(!kvsMap.get('proof:CON-1').approvedAt, 'a failed-closed approval writes no approval fields');
  assert.equal(comments.length, 0);

  const unverifiable = await rovo.verifyAuditChainTool({ issueKey: 'CON-1' }, caller);
  assert.equal(unverifiable.fingerprintStatus, 'UNVERIFIABLE');
  contentStatus = 200;

  // Valid approval: signed certificate, fingerprint, and a formatted ADF comment on the issue.
  const approved = await rovo.approveProofCertificate({ issueKey: 'CON-1' }, caller);
  assert.equal(approved.ok, true);
  assert.equal(approved.commentPosted, true);
  assert.match(approved.proofFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(approved.certificate.payload.issueKey, 'CON-1');
  assert.equal(approved.certificate.payload.proofFingerprint, approved.proofFingerprint);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].body.type, 'doc');
  assert.equal(comments[0].body.content[0].type, 'heading');
  assert.match(comments[0].body.content[0].content[0].text, /CON-1/);
  assert.ok(JSON.stringify(comments[0].body).includes(approved.proofFingerprint));

  const afterApproval = await rovo.verifyAuditChainTool({ issueKey: 'CON-1' }, caller);
  assert.equal(afterApproval.fingerprintStatus, 'MATCH');
  assert.equal(afterApproval.approvedFingerprint, approved.proofFingerprint);

  const portfolioAfter = await rovo.listOpenProofs({ projectKey: 'CON' }, caller);
  assert.equal(portfolioAfter.openCount, 0);
  assert.equal(portfolioAfter.approvedCount, 1);
  assert.equal(verifyAuditChain(kvsMap.get('proof:CON-1').auditLog).valid, true);

  // A forged audit entry is reported as TAMPERED.
  const stored = kvsMap.get('proof:CON-1');
  const oldest = stored.auditLog.length - 1;
  stored.auditLog[oldest] = { ...stored.auditLog[oldest], detail: 'forged' };
  const tampered = await rovo.verifyAuditChainTool({ issueKey: 'CON-1' }, caller);
  assert.equal(tampered.tamperStatus, 'TAMPERED');
  assert.equal(tampered.auditChain.valid, false);
});
